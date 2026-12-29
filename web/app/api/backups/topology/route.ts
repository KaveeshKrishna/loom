/**
 * GET /api/backups/topology — Owner-only Postgres-only (zero SSD I/O!) data
 * powering the interactive Backup Map (`Folders → Policies → Vaults → Drives`).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const [topDirs, policies, repos, accounts, activeRuns, latestSnaps] = await Promise.all([
    prisma.fileNode.findMany({
      where: { inTrash: false, parentPath: "", type: "DIRECTORY" },
      select: { relativePath: true, name: true },
      orderBy: { name: "asc" },
      take: 60,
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
      where: { status: { in: ["PENDING", "RUNNING"] } },
      select: { id: true, kind: true, status: true, repositoryId: true, policyId: true, progress: true, payload: true },
    }),
    prisma.backupSnapshot.findMany({
      where: { status: { in: ["COMPLETE", "DEGRADED", "FAILED"] } },
      select: { id: true, policyId: true, repositoryId: true, status: true, rawBytes: true, uploadedBytes: true, fileCount: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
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

  const folders = await Promise.all(
    [...folderSet].sort().slice(0, 80).map(async (relPath) => {
      const agg = await prisma.fileNode.aggregate({
        where: { inTrash: false, type: "FILE", OR: [{ relativePath: relPath }, { relativePath: { startsWith: relPath + "/" } }] },
        _sum: { size: true },
        _count: { _all: true },
      });
      const matchingPolicies = policies.filter((p) => {
        if (!p.enabled) return false;
        if (p.scopeMode === "FULL_LIBRARY") return true;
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
        fileCount: agg._count._all,
        rawBytes: (agg._sum.size ?? BigInt(0)).toString(),
        coverage,
        policyIds: [...new Set([...matchingPolicies, ...partialPolicies].map((p) => p.id))],
      };
    })
  );

  // If library has root-level files or a full-library policy with zero subdirectories, expose virtual "Library Root".
  if (fullLibPolicies.length > 0 && folders.length === 0) {
    const agg = await prisma.fileNode.aggregate({
      where: { inTrash: false, type: "FILE" },
      _sum: { size: true },
      _count: { _all: true },
    });
    folders.push({
      path: "",
      name: "Entire Library",
      fileCount: agg._count._all,
      rawBytes: (agg._sum.size ?? BigInt(0)).toString(),
      coverage: "COVERED",
      policyIds: fullLibPolicies.map((p) => p.id),
    });
  }

  const mappedPolicies = policies.map((p) => {
    const latest = latestByPolicy.get(p.id);
    const active = activeRuns.some((r) => r.policyId === p.id);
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

  const mappedRepos = repos.map((r) => ({
    id: r.id,
    name: r.name,
    redundancyMode: r.redundancyMode,
    dataShards: r.dataShards,
    parityShards: r.parityShards,
    encryptionEnabled: r.encryptionEnabled,
    encryptionKeyMode: r.encryptionKeyMode,
    compressionCodec: r.compressionCodec,
    snapshotCount: r._count.snapshots,
    packCount: r._count.packs,
    degradedStripes: degradedMap.get(r.id) ?? 0,
    active: activeRuns.some((run) => run.repositoryId === r.id),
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
        const p = (run.payload ?? {}) as Record<string, unknown>;
        return p.driveAccountId === a.id || p.targetDriveAccountId === a.id || repos.find((r) => r.id === run.repositoryId)?.poolMembers.some((m) => m.driveAccountId === a.id);
      }),
    }));

  return NextResponse.json(
    toJson({
      folders,
      policies: mappedPolicies,
      repos: mappedRepos,
      drives: mappedDrives,
      activeRuns: activeRuns.map((r) => ({ id: r.id, kind: r.kind, status: r.status, progress: r.progress, repositoryId: r.repositoryId, policyId: r.policyId })),
    })
  );
});
