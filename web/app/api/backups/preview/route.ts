/**
 * POST /api/backups/preview — Owner-only dry-run walk returning exact file count,
 * total bytes, missing include paths, and unmounted-media status before saving/running
 * a backup policy. Metadata only (never reads file contents, gentle on external SSD).
 */
import fs from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { MEDIA_ROOT } from "@/lib/path-security";
import { matchesExclude } from "@/lib/backup/policy";
import { getStorageMountStatus } from "@/lib/storage-health";

export const dynamic = "force-dynamic";

/** Zero-SSD-I/O Postgres estimate for an existing policy (instant dry-run summary). */
export const GET = route(async (req) => {
  await requireOwner();
  const policyId = req.nextUrl.searchParams.get("policyId") ?? "";
  if (!policyId) throw badRequest("policyId is required");
  const policy = await prisma.backupPolicy.findUnique({ where: { id: policyId } });
  if (!policy) throw notFound("Backup policy not found");
  const includePaths = Array.isArray(policy.includePaths)
    ? policy.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean)
    : [];
  const fileWhere =
    policy.scopeMode === "SELECTED_FOLDERS" && includePaths.length > 0
      ? {
          inTrash: false,
          type: "FILE" as const,
          OR: includePaths.flatMap((p) => [{ relativePath: p }, { relativePath: { startsWith: p + "/" } }]),
        }
      : { inTrash: false, type: "FILE" as const };
  const [agg, prevSnap] = await Promise.all([
    prisma.fileNode.aggregate({ where: fileWhere, _count: { _all: true }, _sum: { size: true } }),
    prisma.backupSnapshot.findFirst({
      where: { policyId: policy.id, status: { in: ["COMPLETE", "DEGRADED"] } },
      orderBy: { createdAt: "desc" },
      select: { rawBytes: true, fileCount: true },
    }),
  ]);
  const estimatedRawBytes = agg._sum.size ?? BigInt(0);
  const deltaHintBytes = prevSnap && estimatedRawBytes > prevSnap.rawBytes ? estimatedRawBytes - prevSnap.rawBytes : BigInt(0);
  return NextResponse.json(
    toJson({
      source: "postgres",
      fileCount: agg._count._all,
      estimatedRawBytes: estimatedRawBytes.toString(),
      previousSnapshotBytes: (prevSnap?.rawBytes ?? BigInt(0)).toString(),
      estimatedDeltaBytes: deltaHintBytes.toString(),
    })
  );
});

const MAX_PREVIEW_ENTRIES = 100_000;

async function walkCount(
  relDir: string,
  excludePatterns: string[],
  acc: { files: number; dirs: number; bytes: bigint; truncated: boolean }
) {
  if (acc.files + acc.dirs >= MAX_PREVIEW_ENTRIES) {
    acc.truncated = true;
    return;
  }
  const absDir = path.join(MEDIA_ROOT, relDir);
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (acc.files + acc.dirs >= MAX_PREVIEW_ENTRIES) {
      acc.truncated = true;
      return;
    }
    if (e.name === ".LoomTrash" || e.name === ".tmp-upload" || e.name.startsWith(".loom-tmp-")) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (matchesExclude(rel, excludePatterns)) continue;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      acc.dirs++;
      await walkCount(rel, excludePatterns, acc);
    } else if (e.isFile()) {
      const st = await fs.lstat(path.join(MEDIA_ROOT, rel)).catch(() => null);
      if (st && st.isFile()) {
        acc.files++;
        acc.bytes += BigInt(st.size);
      }
    }
  }
}

export const POST = route(async (req) => {
  await requireOwner();
  const body = await readJson<{
    scopeMode?: unknown;
    includePaths?: unknown;
    excludePatterns?: unknown;
  }>(req);

  const scopeMode = body.scopeMode === "SELECTED_FOLDERS" ? "SELECTED_FOLDERS" : "FULL_LIBRARY";
  const includePaths = Array.isArray(body.includePaths)
    ? body.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean)
    : [];
  const excludePatterns = Array.isArray(body.excludePatterns)
    ? body.excludePatterns.filter((x): x is string => typeof x === "string")
    : [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];

  const mountStatus = await getStorageMountStatus({ includeWriters: false });
  if (mountStatus.mediaMountWarning) {
    return NextResponse.json(
      toJson({
        mediaMountWarning: true,
        warningReason: mountStatus.warningReason,
        fileCount: 0,
        dirCount: 0,
        totalRawBytes: "0",
        missingPaths: includePaths,
        truncated: false,
      })
    );
  }

  const acc = { files: 0, dirs: 0, bytes: BigInt(0), truncated: false };
  const missingPaths: string[] = [];

  if (scopeMode === "SELECTED_FOLDERS") {
    for (const clean of includePaths) {
      const resolved = path.resolve(MEDIA_ROOT, clean);
      if (!resolved.startsWith(path.resolve(MEDIA_ROOT) + path.sep)) {
        missingPaths.push(clean);
        continue;
      }
      const st = await fs.lstat(resolved).catch(() => null);
      if (!st || st.isSymbolicLink()) {
        missingPaths.push(clean);
        continue;
      }
      if (st.isDirectory()) {
        acc.dirs++;
        await walkCount(clean, excludePatterns, acc);
      } else if (st.isFile()) {
        acc.files++;
        acc.bytes += BigInt(st.size);
      }
    }
  } else {
    await walkCount("", excludePatterns, acc);
  }

  return NextResponse.json(
    toJson({
      mediaMountWarning: false,
      warningReason: null,
      fileCount: acc.files,
      dirCount: acc.dirs,
      totalRawBytes: acc.bytes.toString(),
      missingPaths,
      truncated: acc.truncated,
    })
  );
});
