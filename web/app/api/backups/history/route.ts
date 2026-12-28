/**
 * GET /api/backups/history?repoId=&path= — version timeline of a specific file across snapshots
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, badRequest, toJson } from "@/lib/http";

export const GET = route(async (req) => {
  await requireOwner();
  const repoId = req.nextUrl.searchParams.get("repoId");
  const relPath = (req.nextUrl.searchParams.get("path") ?? "").replace(/^\/+|\/+$/g, "");
  if (!repoId || !relPath) throw badRequest("repoId and path are required");

  const entries = await prisma.backupSnapshotEntry.findMany({
    where: { relativePath: relPath, snapshot: { repositoryId: repoId } },
    select: {
      id: true,
      relativePath: true,
      name: true,
      type: true,
      size: true,
      modifiedAt: true,
      sha256: true,
      changeKind: true,
      snapshot: { select: { id: true, createdAt: true, status: true, note: true, policy: { select: { id: true, name: true } } } },
    },
    orderBy: { snapshot: { createdAt: "desc" } },
    take: 100,
  });
  return NextResponse.json(toJson({ path: relPath, versions: entries }));
});
