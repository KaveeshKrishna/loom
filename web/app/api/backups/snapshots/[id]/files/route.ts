/**
 * GET /api/backups/snapshots/:id/files?parentPath=&changeKind=&q=&offset=&limit= — browse snapshot tree
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, notFound, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

const ALLOWED_CHANGE_KINDS = new Set(["ADDED", "MODIFIED", "UNCHANGED"]);

function minimalDisjointRoots(paths: string[]): string[] {
  const unique = [...new Set(paths.filter(Boolean))].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const roots: string[] = [];
  for (const p of unique) {
    if (roots.some((r) => p === r || p.startsWith(r + "/"))) continue;
    roots.push(p);
  }
  return roots.sort();
}

export const GET = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const snapExists = await prisma.backupSnapshot.findUnique({ where: { id }, select: { id: true } });
  if (!snapExists) throw notFound("Snapshot not found");

  const rawParent = (req.nextUrl.searchParams.get("parentPath") ?? "").replace(/^\/+|\/+$/g, "");
  const rawChangeKind = (req.nextUrl.searchParams.get("changeKind") ?? "").trim().toUpperCase();
  const changeKind = ALLOWED_CHANGE_KINDS.has(rawChangeKind) ? rawChangeKind : "";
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

  // When browsing "All changes" at root (`parentPath === ""`), compute minimal disjoint top-level
  // roots via SQL across ALL entries (no take cutoff!) and merge synthetic folders cleanly even
  // if root-level files exist alongside nested folders.
  if (!q && !changeKind && rawParent === "") {
    const parentRows = await prisma.$queryRaw<{ parentPath: string }[]>`
      SELECT DISTINCT "parentPath" FROM "backup_snapshot_entries"
      WHERE "snapshotId" = ${id} AND "parentPath" <> ''
      ORDER BY "parentPath" ASC
    `;
    const candidates = parentRows.map((r) => r.parentPath).filter(Boolean);
    rootPaths = minimalDisjointRoots(candidates);
    if (total === 0 && rootPaths.length === 1) {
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
    } else if (rootPaths.length > 0) {
      const existingPaths = new Set(entries.map((e) => e.relativePath));
      const syntheticRoots = rootPaths.filter((rp) => {
        if (existingPaths.has(rp)) return false;
        // Skip roots whose top-level ancestor already appears as a direct root entry.
        const firstSeg = rp.split("/")[0];
        return !existingPaths.has(firstSeg);
      });
      if (syntheticRoots.length > 0) {
        const escLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
        const rootParams = syntheticRoots.map((r) => ({ root: r, pat: `${escLike(r)}/%` }));
        const changeRows = await prisma.$queryRaw<{ root: string; hasChanged: boolean }[]>`
          SELECT r.root, EXISTS(
            SELECT 1 FROM "backup_snapshot_entries" e
            WHERE e."snapshotId" = ${id}
              AND (e."relativePath" = r.root OR e."relativePath" LIKE r.pat ESCAPE '\\')
              AND e."changeKind" IN ('ADDED', 'MODIFIED')
          ) AS "hasChanged"
          FROM unnest(${rootParams.map((p) => p.root)}::text[], ${rootParams.map((p) => p.pat)}::text[]) AS r(root, pat)
        `.catch(() => [] as { root: string; hasChanged: boolean }[]);
        const changedMap = new Map(changeRows.map((r) => [r.root, r.hasChanged]));
        const vEntries = syntheticRoots.map((rp) => ({
          id: `vroot:${rp}`,
          snapshotId: id,
          relativePath: rp,
          parentPath: "",
          name: rp,
          type: "DIRECTORY" as const,
          size: BigInt(0),
          modifiedAt: null,
          changeKind: changedMap.get(rp) ? "MODIFIED" : "UNCHANGED",
        }));
        if (total === 0) {
          total = vEntries.length;
          entries = vEntries.slice(offset, offset + limit);
        } else if (offset === 0) {
          entries = [...vEntries, ...entries].slice(0, limit);
          total += vEntries.length;
        } else {
          // Re-query real entries shifted by vEntries.length so page 2+ never drops or repeats items.
          const realOffset = Math.max(0, offset - vEntries.length);
          const vSlice = offset < vEntries.length ? vEntries.slice(offset, offset + limit) : [];
          const realTake = Math.max(0, limit - vSlice.length);
          const shiftedReal = realTake > 0
            ? await prisma.backupSnapshotEntry.findMany({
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
                skip: realOffset,
                take: realTake,
              })
            : [];
          entries = [...vSlice, ...shiftedReal];
          total += vEntries.length;
        }
      }
    }
  }

  return NextResponse.json(toJson({ entries, parentPath: effectiveParent, rootPaths, total, offset, limit }));
});
