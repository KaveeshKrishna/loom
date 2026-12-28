/**
 * GET /api/backups/snapshots/:id/files?parentPath=&changeKind=&q=&offset=&limit= — browse snapshot tree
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
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  const offset = Math.max(0, parseInt(req.nextUrl.searchParams.get("offset") ?? "0", 10) || 0);
  const limit = Math.min(500, Math.max(1, parseInt(req.nextUrl.searchParams.get("limit") ?? "200", 10) || 200));

  const where = {
    snapshotId: id,
    ...(q ? { relativePath: { contains: q, mode: "insensitive" as const } } : changeKind ? { changeKind } : { parentPath }),
    ...(q && changeKind ? { changeKind } : {}),
  };

  const [entries, total] = await Promise.all([
    prisma.backupSnapshotEntry.findMany({
      where,
      select: {
        id: true,
        snapshotId: true,
        relativePath: true,
        parentPath: true,
        name: true,
        type: true,
        size: true,
        modifiedAt: true,
        changeKind: true,
      },
      orderBy: [{ type: "desc" }, { name: "asc" }],
      skip: offset,
      take: limit,
    }),
    prisma.backupSnapshotEntry.count({ where }),
  ]);
  return NextResponse.json(toJson({ entries, parentPath, total, offset, limit }));
});
