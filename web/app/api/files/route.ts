/**
 * GET /api/files?path=... — the direct children of a folder.
 * One indexed lookup on parentPath; permissions are evaluated in memory.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, forbidden, notFound } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { nodeInclude, serializeListed } from "@/lib/listing";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  await scope.ensureHomeRootExists();

  const virtualPath = req.nextUrl.searchParams.get("path");
  const realPath = scope.toReal(virtualPath);
  if (!scope.canBrowse(realPath)) throw forbidden();

  if (realPath) {
    const dir = await prisma.fileNode.findFirst({
      where: { relativePath: realPath, inTrash: false },
      select: { type: true },
    });
    if (!dir) throw notFound("Folder not found");
    if (dir.type !== "DIRECTORY") throw notFound("Not a folder");
  }

  const children = await prisma.fileNode.findMany({
    where: { parentPath: realPath, inTrash: false, isVisible: true },
    include: nodeInclude,
    take: 50_000,
  });
  const visible = scope.isOwner ? children : children.filter((n) => scope.canBrowse(n.relativePath));
  return NextResponse.json(
    {
      path: scope.toVirtual(realPath) ?? "",
      children: await serializeListed(visible, scope),
      canWrite: scope.canWriteDir(realPath),
      canDelete: scope.canDelete && scope.canDeleteTree(realPath),
      canShare: scope.canShare,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});
