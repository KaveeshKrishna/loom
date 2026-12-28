/**
 * GET /api/backups/snapshots/:id/files?parentPath=&changeKind= — browse snapshot tree
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const parentPath = (req.nextUrl.searchParams.get("parentPath") ?? "").replace(/^\/+|\/+$/g, "");
  const changeKind = req.nextUrl.searchParams.get("changeKind") || "";

  const entries = await prisma.backupSnapshotEntry.findMany({
    where: {
      snapshotId: id,
      ...(changeKind ? { changeKind } : { parentPath }),
    },
    orderBy: [{ type: "desc" }, { name: "asc" }],
    take: 500,
  });
  return NextResponse.json(toJson({ entries, parentPath }));
});
