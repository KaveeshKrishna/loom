/**
 * GET /api/backups/snapshots/:id/impact — read-only dry-run preview of deleting a snapshot.
 *
 * Computes exact file-level overlap, unique/shared FastCDC chunks, and stripe-aware
 * Google Drive pack reclamation matching `runGcSweep()` in the scanner. Never modifies state.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, notFound } from "@/lib/http";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const LIVE_STATUSES = new Set(["COMPLETE", "DEGRADED", "BUILDING", "INCOMPLETE"]);

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;

  const snap = await prisma.backupSnapshot.findUnique({ where: { id } });
  if (!snap) throw notFound("Snapshot not found");

  const repoId = snap.repositoryId;
  const manifestFiles = Array.isArray(snap.manifestFileIds)
    ? (snap.manifestFileIds as { accountId?: string; fileId?: string; size?: number }[])
    : [];
  const manifestCount = manifestFiles.filter((m) => m?.accountId && m?.fileId).length;
  const manifestBytes = manifestFiles.reduce(
    (sum, m) => sum + (typeof m?.size === "number" && m.size > 0 ? BigInt(m.size) : BigInt(0)),
    BigInt(0)
  );

  // Other snapshots in the same vault.
  const otherSnaps = await prisma.backupSnapshot.findMany({
    where: {
      repositoryId: repoId,
      id: { not: id },
      status: { in: ["COMPLETE", "DEGRADED", "BUILDING", "INCOMPLETE"] },
    },
    select: { id: true, status: true },
  });
  const otherLiveSnapshotsCount = otherSnaps.length;
  const otherBrowsableSnapshotsCount = otherSnaps.filter(
    (s) => s.status === "COMPLETE" || s.status === "DEGRADED"
  ).length;
  const isTargetCountedLive = LIVE_STATUSES.has(snap.status);

  // ── 1. File-level overlap vs other COMPLETE/DEGRADED snapshots ──
  const [fileSummary] = await prisma.$queryRaw<
    {
      total_files: bigint;
      shared_same_version: bigint;
      different_version: bigint;
      only_in_this_path: bigint;
      only_in_this_renamed_elsewhere: bigint;
      only_in_this_unique_content: bigint;
      only_in_this_raw_bytes: bigint;
      different_version_raw_bytes: bigint;
    }[]
  >`
    WITH target_files AS (
      SELECT
        "relativePath",
        size,
        md5("chunkHashes"::text) AS sig
      FROM "backup_snapshot_entries"
      WHERE "snapshotId" = ${id} AND type = 'FILE'
    ),
    other_browsable AS (
      SELECT
        e."relativePath",
        md5(e."chunkHashes"::text) AS sig
      FROM "backup_snapshot_entries" e
      JOIN "backup_snapshots" s ON s.id = e."snapshotId"
      WHERE s."repositoryId" = ${repoId}
        AND s.id <> ${id}
        AND s.status IN ('COMPLETE', 'DEGRADED')
        AND e.type = 'FILE'
    ),
    other_paths AS (
      SELECT "relativePath", array_agg(DISTINCT sig) AS sigs
      FROM other_browsable
      GROUP BY "relativePath"
    ),
    other_sigs AS (
      SELECT DISTINCT sig FROM other_browsable
    ),
    classified AS (
      SELECT
        t."relativePath",
        t.size,
        CASE
          WHEN op."relativePath" IS NOT NULL AND t.sig = ANY(op.sigs) THEN 'same'
          WHEN op."relativePath" IS NOT NULL THEN 'diff_ver'
          WHEN os.sig IS NOT NULL THEN 'renamed'
          ELSE 'unique'
        END AS cls
      FROM target_files t
      LEFT JOIN other_paths op ON op."relativePath" = t."relativePath"
      LEFT JOIN other_sigs os ON os.sig = t.sig
    )
    SELECT
      count(*)::bigint AS total_files,
      count(*) FILTER (WHERE cls = 'same')::bigint AS shared_same_version,
      count(*) FILTER (WHERE cls = 'diff_ver')::bigint AS different_version,
      count(*) FILTER (WHERE cls IN ('renamed', 'unique'))::bigint AS only_in_this_path,
      count(*) FILTER (WHERE cls = 'renamed')::bigint AS only_in_this_renamed_elsewhere,
      count(*) FILTER (WHERE cls = 'unique')::bigint AS only_in_this_unique_content,
      COALESCE(sum(size) FILTER (WHERE cls = 'unique'), 0)::bigint AS only_in_this_raw_bytes,
      COALESCE(sum(size) FILTER (WHERE cls = 'diff_ver'), 0)::bigint AS different_version_raw_bytes
    FROM classified
  `;

  // Sample up to 20 affected paths (lost unique files first, then different versions, then renamed-only).
  const sampleLost = await prisma.$queryRaw<
    { relative_path: string; size: bigint; kind: string }[]
  >`
    WITH target_files AS (
      SELECT "relativePath", size, md5("chunkHashes"::text) AS sig
      FROM "backup_snapshot_entries"
      WHERE "snapshotId" = ${id} AND type = 'FILE'
    ),
    other_browsable AS (
      SELECT e."relativePath", md5(e."chunkHashes"::text) AS sig
      FROM "backup_snapshot_entries" e
      JOIN "backup_snapshots" s ON s.id = e."snapshotId"
      WHERE s."repositoryId" = ${repoId}
        AND s.id <> ${id}
        AND s.status IN ('COMPLETE', 'DEGRADED')
        AND e.type = 'FILE'
    ),
    other_paths AS (
      SELECT "relativePath", array_agg(DISTINCT sig) AS sigs
      FROM other_browsable
      GROUP BY "relativePath"
    ),
    other_sigs AS (
      SELECT DISTINCT sig FROM other_browsable
    ),
    classified AS (
      SELECT
        t."relativePath" AS relative_path,
        t.size,
        CASE
          WHEN op."relativePath" IS NOT NULL AND t.sig = ANY(op.sigs) THEN 'same'
          WHEN op."relativePath" IS NOT NULL THEN 'different_version'
          WHEN os.sig IS NOT NULL THEN 'renamed_elsewhere'
          ELSE 'only_in_snapshot'
        END AS kind,
        CASE
          WHEN op."relativePath" IS NOT NULL AND t.sig = ANY(op.sigs) THEN 9
          WHEN op."relativePath" IS NOT NULL THEN 2
          WHEN os.sig IS NOT NULL THEN 3
          ELSE 1
        END AS prio
      FROM target_files t
      LEFT JOIN other_paths op ON op."relativePath" = t."relativePath"
      LEFT JOIN other_sigs os ON os.sig = t.sig
    )
    SELECT relative_path, size, kind
    FROM classified
    WHERE kind <> 'same'
    ORDER BY prio ASC, size DESC, relative_path ASC
    LIMIT 20
  `;

  // ── 2. Chunk-level & stripe-aware Drive reclamation (exact match to runGcSweep) ──
  const [chunkSummary] = await prisma.$queryRaw<
    {
      total_chunks: bigint;
      shared_chunks: bigint;
      exclusive_chunks: bigint;
      exclusive_raw_bytes: bigint;
      exclusive_compressed_bytes: bigint;
      deferred_compressed_bytes: bigint;
      reclaimable_packs: bigint;
      reclaimable_stripes: bigint;
      reclaimable_pack_bytes: bigint;
      already_orphan_chunks: bigint;
      already_orphan_packs: bigint;
      already_orphan_pack_bytes: bigint;
    }[]
  >`
    WITH
    target_hashes AS (
      SELECT DISTINCT elem->>'h' AS h
      FROM (
        SELECT jsonb_array_elements("chunkHashes") AS elem
        FROM "backup_snapshot_entries"
        WHERE "snapshotId" = ${id} AND type = 'FILE' AND jsonb_typeof("chunkHashes") = 'array'
        UNION ALL
        SELECT jsonb_array_elements("chunkRefs") AS elem
        FROM "backup_file_checkpoints"
        WHERE "snapshotId" = ${id} AND jsonb_typeof("chunkRefs") = 'array'
      ) t
      WHERE elem->>'h' IS NOT NULL
    ),
    other_live_hashes AS (
      SELECT DISTINCT elem->>'h' AS h
      FROM (
        SELECT jsonb_array_elements(e."chunkHashes") AS elem
        FROM "backup_snapshot_entries" e
        JOIN "backup_snapshots" s ON s.id = e."snapshotId"
        WHERE s."repositoryId" = ${repoId}
          AND s.id <> ${id}
          AND s.status IN ('COMPLETE', 'DEGRADED', 'BUILDING', 'INCOMPLETE')
          AND e.type = 'FILE'
          AND jsonb_typeof(e."chunkHashes") = 'array'
        UNION ALL
        SELECT jsonb_array_elements(f."chunkRefs") AS elem
        FROM "backup_file_checkpoints" f
        JOIN "backup_snapshots" s ON s.id = f."snapshotId"
        WHERE s."repositoryId" = ${repoId}
          AND s.id <> ${id}
          AND s.status IN ('COMPLETE', 'DEGRADED', 'BUILDING', 'INCOMPLETE')
          AND jsonb_typeof(f."chunkRefs") = 'array'
      ) o
      WHERE elem->>'h' IS NOT NULL
    ),
    exclusive_hashes AS (
      SELECT h FROM target_hashes
      EXCEPT
      SELECT h FROM other_live_hashes
    ),
    repo_chunks AS (
      SELECT
        id,
        sha256,
        "packId",
        "rawSize"::bigint AS raw_size,
        "storedSize"::bigint AS stored_size,
        EXISTS (SELECT 1 FROM other_live_hashes ol WHERE ol.h = bc.sha256) AS kept_after,
        EXISTS (SELECT 1 FROM target_hashes th WHERE th.h = bc.sha256) AS in_target
      FROM "backup_chunks" bc
      WHERE bc."repositoryId" = ${repoId}
    ),
    pack_stats AS (
      SELECT
        p.id,
        p."stripeId",
        p.role,
        p."storedSize"::bigint AS stored_size,
        count(rc.id) FILTER (WHERE rc.kept_after) AS kept_after_cnt,
        count(rc.id) FILTER (WHERE rc.kept_after OR (${isTargetCountedLive} AND rc.in_target)) AS kept_now_cnt
      FROM "backup_packs" p
      LEFT JOIN repo_chunks rc ON rc."packId" = p.id
      WHERE p."repositoryId" = ${repoId}
      GROUP BY p.id, p."stripeId", p.role, p."storedSize"
    ),
    stripe_flags AS (
      SELECT
        "stripeId",
        bool_and(kept_after_cnt = 0) FILTER (WHERE role = 'DATA') AS empty_after,
        bool_and(kept_now_cnt = 0) FILTER (WHERE role = 'DATA') AS empty_now
      FROM pack_stats
      WHERE "stripeId" IS NOT NULL
      GROUP BY "stripeId"
    ),
    pack_outcomes AS (
      SELECT
        ps.id,
        ps."stripeId",
        ps.stored_size,
        CASE
          WHEN ps."stripeId" IS NULL THEN (ps.kept_after_cnt = 0)
          ELSE COALESCE(sf.empty_after, true)
        END AS del_after,
        CASE
          WHEN ps."stripeId" IS NULL THEN (ps.kept_now_cnt = 0)
          ELSE COALESCE(sf.empty_now, true)
        END AS del_now
      FROM pack_stats ps
      LEFT JOIN stripe_flags sf ON sf."stripeId" = ps."stripeId"
    )
    SELECT
      (SELECT count(*)::bigint FROM target_hashes) AS total_chunks,
      (SELECT count(*)::bigint FROM target_hashes th WHERE EXISTS (SELECT 1 FROM other_live_hashes ol WHERE ol.h = th.h)) AS shared_chunks,
      (SELECT count(*)::bigint FROM exclusive_hashes) AS exclusive_chunks,
      (SELECT COALESCE(sum(rc.raw_size), 0)::bigint FROM repo_chunks rc WHERE rc.in_target AND NOT rc.kept_after) AS exclusive_raw_bytes,
      (SELECT COALESCE(sum(rc.stored_size), 0)::bigint FROM repo_chunks rc WHERE rc.in_target AND NOT rc.kept_after) AS exclusive_compressed_bytes,
      (SELECT COALESCE(sum(rc.stored_size), 0)::bigint FROM repo_chunks rc LEFT JOIN pack_outcomes po ON po.id = rc."packId" WHERE rc.in_target AND NOT rc.kept_after AND NOT COALESCE(po.del_after, false)) AS deferred_compressed_bytes,
      (SELECT count(*)::bigint FROM pack_outcomes WHERE del_after AND NOT del_now) AS reclaimable_packs,
      (SELECT count(DISTINCT "stripeId")::bigint FROM pack_outcomes WHERE "stripeId" IS NOT NULL AND del_after AND NOT del_now) AS reclaimable_stripes,
      (SELECT COALESCE(sum(stored_size), 0)::bigint FROM pack_outcomes WHERE del_after AND NOT del_now) AS reclaimable_pack_bytes,
      (SELECT count(*)::bigint FROM repo_chunks rc WHERE NOT rc.kept_after AND NOT (${isTargetCountedLive} AND rc.in_target)) AS already_orphan_chunks,
      (SELECT count(*)::bigint FROM pack_outcomes WHERE del_now) AS already_orphan_packs,
      (SELECT COALESCE(sum(stored_size), 0)::bigint FROM pack_outcomes WHERE del_now) AS already_orphan_pack_bytes
  `;

  const exclCompressed = chunkSummary.exclusive_compressed_bytes;
  const reclaimPackBytes = chunkSummary.reclaimable_pack_bytes;
  // Exact compressed bytes of exclusive chunks sitting inside mixed stripes/packs still shared by other snapshots.
  const deferredBytes = chunkSummary.deferred_compressed_bytes;
  const totalReclaimableNowBytes = reclaimPackBytes + manifestBytes;

  return NextResponse.json(
    {
      snapshot: {
        id: snap.id,
        status: snap.status,
        fileCount: snap.fileCount,
        rawBytes: snap.rawBytes.toString(),
        uploadedBytes: snap.uploadedBytes.toString(),
      },
      otherLiveSnapshotsCount,
      otherBrowsableSnapshotsCount,
      files: {
        total: Number(fileSummary.total_files),
        sharedSameVersion: Number(fileSummary.shared_same_version),
        differentVersion: Number(fileSummary.different_version),
        differentVersionRawBytes: fileSummary.different_version_raw_bytes.toString(),
        onlyInThisPath: Number(fileSummary.only_in_this_path),
        onlyInThisRenamedElsewhere: Number(fileSummary.only_in_this_renamed_elsewhere),
        onlyInThisUniqueContent: Number(fileSummary.only_in_this_unique_content),
        onlyInThisRawBytes: fileSummary.only_in_this_raw_bytes.toString(),
        sampleAffected: sampleLost.map((r) => ({
          relativePath: r.relative_path,
          size: r.size.toString(),
          kind: r.kind,
        })),
      },
      chunks: {
        total: Number(chunkSummary.total_chunks),
        shared: Number(chunkSummary.shared_chunks),
        exclusive: Number(chunkSummary.exclusive_chunks),
        exclusiveRawBytes: chunkSummary.exclusive_raw_bytes.toString(),
        exclusiveCompressedBytes: exclCompressed.toString(),
      },
      drive: {
        manifestCount,
        manifestBytes: manifestBytes.toString(),
        reclaimablePacks: Number(chunkSummary.reclaimable_packs),
        reclaimableStripes: Number(chunkSummary.reclaimable_stripes),
        reclaimablePackBytes: reclaimPackBytes.toString(),
        totalReclaimableNowBytes: totalReclaimableNowBytes.toString(),
        deferredBytes: deferredBytes.toString(),
        alreadyOrphanChunks: Number(chunkSummary.already_orphan_chunks),
        alreadyOrphanPacks: Number(chunkSummary.already_orphan_packs),
        alreadyOrphanPackBytes: chunkSummary.already_orphan_pack_bytes.toString(),
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});
