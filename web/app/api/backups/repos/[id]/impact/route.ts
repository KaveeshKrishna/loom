/**
 * GET /api/backups/repos/:id/impact?accountId=...
 * Loss Impact Analyzer: shows exactly which packs, stripes, and files would be
 * degraded vs permanently lost if a given Google Drive account vanished today.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, badRequest, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const accountId = req.nextUrl.searchParams.get("accountId");
  if (!accountId) throw badRequest("accountId is required");

  const packs = await prisma.backupPack.findMany({
    where: { repositoryId: id, driveAccountId: accountId },
    include: {
      stripe: { include: { packs: { select: { id: true, driveAccountId: true, status: true } } } },
      chunks: { select: { sha256: true } },
    },
  });

  let degradedOnlyPacks = 0;
  let unrecoverablePacks = 0;
  const endangeredHashes = new Set<string>();

  for (const p of packs) {
    if (!p.stripe) {
      unrecoverablePacks++;
      p.chunks.forEach((c) => endangeredHashes.add(c.sha256));
      continue;
    }
    const surviving = p.stripe.packs.filter((sp) => sp.driveAccountId !== accountId && sp.status === "HEALTHY").length;
    const needed = p.stripe.redundancyMode === "MIRROR_2X" ? 1 : p.stripe.dataShards;
    if (surviving >= needed) degradedOnlyPacks++;
    else {
      unrecoverablePacks++;
      p.chunks.forEach((c) => endangeredHashes.add(c.sha256));
    }
  }

  const affectedFiles: string[] = [];
  let affectedFileCount = 0;
  if (endangeredHashes.size > 0) {
    const latestSnap = await prisma.backupSnapshot.findFirst({
      where: { repositoryId: id, status: { in: ["COMPLETE", "DEGRADED"] } },
      orderBy: { createdAt: "desc" },
    });
    if (latestSnap) {
      let cursor: string | undefined;
      while (true) {
        const entries = await prisma.backupSnapshotEntry.findMany({
          where: { snapshotId: latestSnap.id, type: "FILE" },
          select: { id: true, relativePath: true, chunkHashes: true },
          orderBy: { id: "asc" },
          take: 500,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (entries.length === 0) break;
        for (const e of entries) {
          if (((e.chunkHashes as { h: string }[]) ?? []).some((ref) => endangeredHashes.has(ref.h))) {
            affectedFileCount++;
            if (affectedFiles.length < 200) affectedFiles.push(e.relativePath);
          }
        }
        cursor = entries[entries.length - 1].id;
      }
    }
  }

  return NextResponse.json(
    toJson({
      accountId,
      totalPacks: packs.length,
      totalBytes: packs.reduce((acc, p) => acc + p.storedSize, BigInt(0)).toString(),
      degradedOnlyPacks,
      unrecoverablePacks,
      affectedFileCount,
      affectedFiles,
    })
  );
});
