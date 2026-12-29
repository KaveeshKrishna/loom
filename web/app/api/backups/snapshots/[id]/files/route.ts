/**
 * GET /api/backups/snapshots/:id/files?parentPath=&changeKind=&q=&offset=&limit= — browse snapshot tree
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

function pathDepth(p: string): number {
  if (!p) return 0;
  return p.split("/").filter(Boolean).length;
}

export const GET = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const rawParent = (req.nextUrl.searchParams.get("parentPath") ?? "").replace(/^\/+|\/+$/g, "");
  const changeKind = req.nextUrl.searchParams.get("changeKind") || "";
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  const offset = Math.max(0, parseInt(req.nextUrl.searchParams.get("offset") ?? "0", 10) || 0);
  const limit = Math.min(500, Math.max(1, parseInt(req.nextUrl.searchParams.get("limit") ?? "200", 10) || 200));

  const where = {
    snapshotId: id,
    ...(q
      ? { relativePath: { contains: q, mode: "insensitive" as const } }
      : changeKind
        ? { changeKind }
        : { parentPath: rawParent }),
    ...(q && changeKind ? { changeKind } : {}),
  };

  let [entries, total] = await Promise.all([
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

  let effectiveParent = rawParent;
  let rootPaths: string[] = [];

  // When browsing "All changes" at root (`parentPath === ""`), nested-folder snapshots
  // (e.g. `Parent/SubFolder`) have 0 rows with `parentPath === ""`. Auto-resolve to the
  // shallowest existing folder level so the snapshot is immediately browsable!
  if (!q && !changeKind && rawParent === "" && total === 0) {
    const distinctParents = await prisma.backupSnapshotEntry.findMany({
      where: { snapshotId: id },
      distinct: ["parentPath"],
      select: { parentPath: true },
      orderBy: { parentPath: "asc" },
      take: 2000,
    });
    const parents = distinctParents.map((r) => r.parentPath).filter((p) => p !== "");
    if (parents.length > 0) {
      const minDepth = Math.min(...parents.map(pathDepth));
      rootPaths = parents.filter((p) => pathDepth(p) === minDepth).sort();
      if (rootPaths.length === 1) {
        effectiveParent = rootPaths[0];
        const nestedWhere = { snapshotId: id, parentPath: effectiveParent };
        [entries, total] = await Promise.all([
          prisma.backupSnapshotEntry.findMany({
            where: nestedWhere,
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
          prisma.backupSnapshotEntry.count({ where: nestedWhere }),
        ]);
      } else {
        // Multiple disjoint top-level roots: expose them as virtual clickable directories.
        total = rootPaths.length;
        entries = rootPaths.slice(offset, offset + limit).map((rp) => ({
          id: `vroot:${rp}`,
          snapshotId: id,
          relativePath: rp,
          parentPath: "",
          name: rp,
          type: "DIRECTORY",
          size: BigInt(0),
          modifiedAt: null,
          changeKind: "UNCHANGED",
        }));
      }
    }
  }

  return NextResponse.json(toJson({ entries, parentPath: effectiveParent, rootPaths, total, offset, limit }));
});
