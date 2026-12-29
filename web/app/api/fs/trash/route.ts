/**
 * GET    /api/fs/trash           — list trash (Owner: everything; others: items inside accessible folders)
 * POST   /api/fs/trash {paths}   — move items to Trash (requires canDelete)
 * DELETE /api/fs/trash           — empty trash (Owner: all; others: items inside accessible scope)
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson, badRequest, forbidden, toJson } from "@/lib/http";
import { assertMediaWriteAllowed } from "@/lib/storage-health";
import { getUserScope } from "@/lib/scope";
import { prisma } from "@/lib/prisma";
import { trashItem, emptyTrash } from "@/lib/file-ops";
import { baseName } from "@/lib/fs-guard";

export const GET = route(async () => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const candidates = await prisma.trashItem.findMany({
    where:
      !scope.isOwner && scope.homeRootPath
        ? { originalPath: { startsWith: scope.homeRootPath + "/" } }
        : undefined,
    include: { fileNode: true, user: { select: { name: true } } },
    orderBy: { deletedAt: "desc" },
    take: 5000,
  });

  const trashItems = scope.isOwner
    ? candidates
    : candidates.filter((item) => scope.canViewTrash(item.originalPath));

  // Folder sizes in one grouped query instead of one query per folder.
  const dirRoots = trashItems.filter((t) => t.fileNode.type === "DIRECTORY").map((t) => `.LoomTrash/${t.trashPath}`);
  if (dirRoots.length > 0) {
    const sizes = await prisma.$queryRaw<{ root: string; size: bigint }[]>`
      SELECT split_part("relativePath", '/', 1) || '/' || split_part("relativePath", '/', 2) AS root,
             COALESCE(SUM("size"), 0)::bigint AS size
      FROM "file_nodes"
      WHERE "inTrash" = true AND "type" = 'FILE' AND "relativePath" LIKE '.LoomTrash/%/%'
      GROUP BY 1`;
    const byRoot = new Map(sizes.map((s) => [s.root, s.size]));
    for (const item of trashItems) {
      if (item.fileNode.type === "DIRECTORY") {
        item.fileNode.size = byRoot.get(`.LoomTrash/${item.trashPath}`) ?? BigInt(0);
      }
    }
  }

  const sanitized = trashItems.map((item) => ({
    ...item,
    originalPath: scope.toVirtualChild(item.originalPath) ?? baseName(item.originalPath),
  }));

  return NextResponse.json(
    toJson({
      trashItems: sanitized,
      capabilities: scope.capabilities(),
    })
  );
});

export const POST = route(async (req) => {
  const user = await requireUser();
  await assertMediaWriteAllowed();
  const { paths } = await readJson<{ paths?: unknown }>(req);
  if (!Array.isArray(paths) || paths.length === 0) throw badRequest("No paths provided");
  const scope = await getUserScope(user);
  if (!scope.canDelete) throw forbidden("Delete permission is disabled for your account");
  const list = paths.slice(0, 5000);
  const results = [];
  for (const p of list) {
    const real = scope.toRealNonRoot(p, "delete");
    if (list.length === 1 && !scope.canDeleteTree(real)) {
      throw forbidden("You don't have permission to delete this item");
    }
    const r = await trashItem(user, scope.acl, real);
    r.path = scope.rewriteOpPath(r.path);
    results.push(r);
  }
  return NextResponse.json({ results });
});

export const DELETE = route(async () => {
  const user = await requireUser();
  await assertMediaWriteAllowed();
  const scope = await getUserScope(user);
  const result = await emptyTrash(user, scope.acl);
  return NextResponse.json({ success: true, ...result });
});
