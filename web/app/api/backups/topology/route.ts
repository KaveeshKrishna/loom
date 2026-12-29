/**
 * GET /api/backups/topology — Owner-only Postgres-only (zero SSD I/O!) data
 * powering the interactive Backup Map (`Folders → Policies → Vaults → Drives`).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";
import { matchesExclude } from "@/lib/backup/policy";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const [topDirs, policies, repos, accounts, activeRuns, latestSnaps, dirRollups] = await Promise.all([
    prisma.fileNode.findMany({
      where: { inTrash: false, parentPath: "", type: "DIRECTORY" },
      select: { relativePath: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.backupPolicy.findMany({
      include: { repository: { select: { id: true, name: true } } },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    }),
    prisma.backupRepository.findMany({
      include: {
        poolMembers: true,
        _count: { select: { snapshots: true, packs: true, stripes: true } },
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.googleDriveAccount.findMany({
      select: {
        id: true,
        label: true,
        email: true,
        avatarUrl: true,
        color: true,
        status: true,
        quotaLimitBytes: true,
        quotaUsedBytes: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.backupRun.findMany({
      where: { status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
      select: { id: true, kind: true, status: true, repositoryId: true, policyId: true, progress: true, payload: true },
    }),
    prisma.$queryRaw<
      { id: string; policyId: string | null; repositoryId: string; status: string; rawBytes: bigint; uploadedBytes: bigint; fileCount: number; createdAt: Date }[]
    >`
      SELECT DISTINCT ON ("policyId")
        id, "policyId", "repositoryId", status, "rawBytes", "uploadedBytes", "fileCount", "createdAt"
      FROM "backup_snapshots"
      WHERE "policyId" IS NOT NULL AND status IN ('COMPLETE', 'DEGRADED', 'FAILED')
      ORDER BY "policyId", "createdAt" DESC
    `,
    prisma.$queryRaw<{ parentPath: string; fileCount: bigint; rawBytes: bigint }[]>`
      SELECT "parentPath", COUNT(*)::bigint AS "fileCount", COALESCE(SUM(size), 0)::bigint AS "rawBytes"
      FROM "file_nodes"
      WHERE "inTrash" = false AND type = 'FILE'
      GROUP BY "parentPath"
    `,
  ]);

  const latestByPolicy = new Map<string, (typeof latestSnaps)[number]>();
  for (const s of latestSnaps) {
    if (s.policyId && !latestByPolicy.has(s.policyId)) latestByPolicy.set(s.policyId, s);
  }

  // Compute global backup bytes per Drive account across ALL Vaults.
  const globalDriveBackup = new Map<string, bigint>();
  const packCountsByMember = await prisma.backupPack.groupBy({
    by: ["repositoryId", "driveAccountId"],
    _count: { _all: true },
  });
  const packCountMap = new Map<string, number>();
  for (const g of packCountsByMember) {
    packCountMap.set(`${g.repositoryId}:${g.driveAccountId}`, g._count._all);
  }
  const degradedByRepo = await prisma.backupStripe.groupBy({
    by: ["repositoryId"],
    where: { status: { in: ["DEGRADED", "UNRECOVERABLE"] } },
    _count: { _all: true },
  });
  const degradedMap = new Map<string, number>();
  for (const g of degradedByRepo) degradedMap.set(g.repositoryId, g._count._all);

  for (const r of repos) {
    for (const m of r.poolMembers) {
      globalDriveBackup.set(m.driveAccountId, (globalDriveBackup.get(m.driveAccountId) ?? BigInt(0)) + m.usedByBackupBytes);
    }
  }

  // Roll up counts & byte sizes in JS from a single GROUP BY query (avoids N*parallel aggregates!).
  const sumFolder = (relPath: string): { fileCount: number; rawBytes: bigint } => {
    let fileCount = 0;
    let rawBytes = BigInt(0);
    for (const row of dirRollups) {
      const match =
        relPath === ""
          ? row.parentPath === ""
          : row.parentPath === relPath || row.parentPath.startsWith(relPath + "/");
      if (match) {
        fileCount += Number(row.fileCount);
        rawBytes += row.rawBytes;
      }
    }
    return { fileCount, rawBytes };
  };

  // Gather all folder paths to show in Column 1 (top-level media folders + any nested policy targets).
  const folderSet = new Set<string>(topDirs.map((d) => d.relativePath));
  const fullLibPolicies = policies.filter((p) => p.enabled && p.scopeMode === "FULL_LIBRARY");
  for (const p of policies) {
    if (p.scopeMode === "SELECTED_FOLDERS" && Array.isArray(p.includePaths)) {
      for (const fp of p.includePaths) {
        if (typeof fp === "string" && fp.trim()) folderSet.add(fp.trim().replace(/^\/+|\/+$/g, ""));
      }
    }
  }

  const allFolderPaths = [...folderSet].sort();
  const truncatedFolders = allFolderPaths.length > 200;
  const folders = allFolderPaths.slice(0, 200).map((relPath) => {
    const agg = sumFolder(relPath);
    const matchingPolicies = policies.filter((p) => {
      if (!p.enabled) return false;
      if (p.scopeMode === "FULL_LIBRARY") {
        const exc = Array.isArray(p.excludePatterns) ? (p.excludePatterns as string[]) : [];
        if (exc.length > 0 && (matchesExclude(relPath, exc) || matchesExclude(`${relPath}/`, exc))) return false;
        return true;
      }
      const inc = Array.isArray(p.includePaths) ? (p.includePaths as string[]) : [];
      return inc.some((fp) => {
        const clean = fp.trim().replace(/^\/+|\/+$/g, "");
        return relPath === clean || relPath.startsWith(clean + "/");
      });
    });
    const partialPolicies = policies.filter((p) => {
      if (!p.enabled || p.scopeMode !== "SELECTED_FOLDERS") return false;
      const inc = Array.isArray(p.includePaths) ? (p.includePaths as string[]) : [];
      return inc.some((fp) => fp.trim().replace(/^\/+|\/+$/g, "").startsWith(relPath + "/"));
    });
    const coverage =
      matchingPolicies.length > 0 ? "COVERED" : partialPolicies.length > 0 ? "PARTIAL" : "UNPROTECTED";
    return {
      path: relPath,
      name: relPath.includes("/") ? relPath.split("/").pop()! : relPath,
      fileCount: agg.fileCount,
      rawBytes: agg.rawBytes.toString(),
      coverage,
      policyIds: [...new Set([...matchingPolicies, ...partialPolicies].map((p) => p.id))],
    };
  });

  // Expose root-level loose files whenever present (even alongside subdirectories).
  const rootFilesAgg = sumFolder("");
  if (rootFilesAgg.fileCount > 0 || (fullLibPolicies.length > 0 && folders.length === 0)) {
    folders.unshift({
      path: "",
      name: "Library Root Files",
      fileCount: rootFilesAgg.fileCount,
      rawBytes: rootFilesAgg.rawBytes.toString(),
      coverage: fullLibPolicies.length > 0 ? "COVERED" : "UNPROTECTED",
      policyIds: fullLibPolicies.map((p) => p.id),
    });
  }

  const mappedPolicies = policies.map((p) => {
    const latest = latestByPolicy.get(p.id);
    const active = activeRuns.some((r) => r.policyId === p.id && r.status !== "PAUSED");
    return {
      id: p.id,
      name: p.name,
      repositoryId: p.repositoryId,
      scopeMode: p.scopeMode,
      scheduleMode: p.scheduleMode,
      priority: p.priority,
      enabled: p.enabled,
      autoPruneAfterBackup: p.autoPruneAfterBackup,
      active,
      lastSnapshotStatus: latest?.status ?? null,
      lastSnapshotBytes: (latest?.rawBytes ?? BigInt(0)).toString(),
      lastSnapshotAt: latest?.createdAt?.toISOString() ?? null,
    };
  });

  const healthySnapCounts = await prisma.backupSnapshot.groupBy({
    by: ["repositoryId"],
    where: { status: { in: ["COMPLETE", "DEGRADED"] } },
    _count: { _all: true },
  });
  const healthySnapMap = new Map<string, number>();
  for (const g of healthySnapCounts) healthySnapMap.set(g.repositoryId, g._count._all);

  const mappedRepos = repos.map((r) => ({
    id: r.id,
    name: r.name,
    redundancyMode: r.redundancyMode,
    dataShards: r.dataShards,
    parityShards: r.parityShards,
    encryptionEnabled: r.encryptionEnabled,
    encryptionKeyMode: r.encryptionKeyMode,
    compressionCodec: r.compressionCodec,
    snapshotCount: healthySnapMap.get(r.id) ?? 0,
    totalSnapshotCount: r._count.snapshots,
    packCount: r._count.packs,
    degradedStripes: degradedMap.get(r.id) ?? 0,
    active: activeRuns.some((run) => run.repositoryId === r.id && run.status !== "PAUSED"),
    pool: r.poolMembers.map((m) => ({
      driveAccountId: m.driveAccountId,
      state: m.state,
      usedByBackupBytes: m.usedByBackupBytes.toString(),
      keepFreeBytes: m.keepFreeBytes.toString(),
      maxBackupPercent: m.maxBackupPercent,
      packCount: packCountMap.get(`${r.id}:${m.driveAccountId}`) ?? 0,
    })),
  }));

  const pooledAccountIds = new Set(repos.flatMap((r) => r.poolMembers.map((m) => m.driveAccountId)));
  const mappedDrives = accounts
    .filter((a) => pooledAccountIds.has(a.id))
    .map((a) => ({
      ...a,
      quotaLimitBytes: a.quotaLimitBytes?.toString() ?? null,
      quotaUsedBytes: (a.quotaUsedBytes ?? BigInt(0)).toString(),
      globalBackupUsedBytes: (globalDriveBackup.get(a.id) ?? BigInt(0)).toString(),
      active: activeRuns.some((run) => {
        if (run.status === "PAUSED") return false;
        const p = (run.payload ?? {}) as Record<string, unknown>;
        if (run.kind === "DRAIN") return p.driveAccountId === a.id;
        if (run.kind === "RESTORE_TO_DRIVE") return p.targetDriveAccountId === a.id;
        return repos.find((r) => r.id === run.repositoryId)?.poolMembers.some((m) => m.driveAccountId === a.id) ?? false;
      }),
    }));

  return NextResponse.json(
    toJson({
      folders,
      truncatedFolders,
      policies: mappedPolicies,
      repos: mappedRepos,
      drives: mappedDrives,
      activeRuns: activeRuns.map((r) => ({ id: r.id, kind: r.kind, status: r.status, progress: r.progress, repositoryId: r.repositoryId, policyId: r.policyId })),
    })
  );
});
