/**
 * GET  /api/favorites?cursor=&limit=&all=1  — starred items (personal by default;
 *                                             Owner may pass ?all=1 to inspect all users' stars)
 * GET  /api/favorites?ids=1                 — caller's starred node ids
 * POST /api/favorites { fileNodeId, favorite? } — toggle or set explicitly
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, intParam, badRequest, notFound, forbidden, toJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { nodeInclude, serializeListed } from "@/lib/listing";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const sp = req.nextUrl.searchParams;

  if (sp.get("ids") === "1") {
    const rows = await prisma.favorite.findMany({
      where: { userId: user.id, fileNode: { inTrash: false, ...scope.prismaChildWhere() } },
      select: { fileNodeId: true, fileNode: { select: { relativePath: true } } },
    });
    return NextResponse.json({
      ids: rows.filter((r) => scope.canRead(r.fileNode.relativePath)).map((r) => r.fileNodeId),
    });
  }

  const all = scope.isOwner && sp.get("all") === "1";
  const filterUserId = scope.isOwner && sp.get("userId") ? sp.get("userId")! : null;
  if (!scope.isOwner && (sp.get("all") === "1" || sp.get("userId"))) {
    throw forbidden("Owner only");
  }

  const limit = intParam(sp.get("limit"), 100, 1, 500);
  const cursor = sp.get("cursor");
  const favorites = await prisma.favorite.findMany({
    where: {
      ...(all ? (filterUserId ? { userId: filterUserId } : {}) : { userId: user.id }),
      fileNode: { inTrash: false, ...scope.prismaChildWhere() },
    },
    include: {
      fileNode: { include: nodeInclude },
      ...(all ? { user: { select: { id: true, name: true, email: true } } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: limit + 1,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
  });
  const hasMore = favorites.length > limit;
  const page = (hasMore ? favorites.slice(0, limit) : favorites).filter((f) => scope.canRead(f.fileNode.relativePath));
  const nodes = await serializeListed(page.map((f) => f.fileNode), scope);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return NextResponse.json({
    canViewAll: scope.isOwner,
    favorites: toJson(
      page
        .filter((f) => byId.has(f.fileNodeId))
        .map((f) => ({
          id: f.id,
          fileNodeId: f.fileNodeId,
          createdAt: f.createdAt,
          ...(all && "user" in f && f.user ? { user: f.user } : {}),
          fileNode: byId.get(f.fileNodeId),
        }))
    ),
    nextCursor: hasMore ? favorites[limit - 1].id : null,
  });
});

export const POST = route(async (req) => {
  const user = await requireUser();
  const { fileNodeId, favorite } = await readJson<{ fileNodeId?: string; favorite?: boolean }>(req);
  if (typeof fileNodeId !== "string") throw badRequest("fileNodeId is required");
  const node = await prisma.fileNode.findUnique({ where: { id: fileNodeId }, select: { relativePath: true, inTrash: true } });
  if (!node || node.inTrash) throw notFound();
  const scope = await getUserScope(user);
  if (!scope.canRead(node.relativePath)) throw forbidden();

  const key = { userId_fileNodeId: { userId: user.id, fileNodeId } };
  const existing = await prisma.favorite.findUnique({ where: key });
  const want = typeof favorite === "boolean" ? favorite : !existing;
  if (want && !existing) {
    try {
      await prisma.favorite.create({ data: { userId: user.id, fileNodeId } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    }
  } else if (!want && existing) {
    await prisma.favorite.deleteMany({ where: { userId: user.id, fileNodeId } });
  }
  return NextResponse.json({ favorited: want });
});
