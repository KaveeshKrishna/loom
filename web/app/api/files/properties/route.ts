/**
 * GET /api/files/properties?path=... — details for the Properties/Details panel:
 * size (recursive for folders), dates, type, health, media metadata (EXIF,
 * video codec/duration) and recent activity on this path.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, forbidden, notFound, toJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { folderStats } from "@/lib/file-ops";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const realPath = scope.toReal(req.nextUrl.searchParams.get("path"));
  if (!scope.canBrowse(realPath)) throw forbidden();

  const node = await prisma.fileNode.findFirst({
    where: { relativePath: realPath, inTrash: false },
    include: { contentIdentity: { include: { videoCaches: true, thumbnail: true, preview: true } } },
  });
  if (!node) throw notFound();

  const canReadNode = scope.canRead(node.relativePath);
  let size = canReadNode ? (node.size ?? BigInt(0)) : BigInt(0);
  let childCount: number | undefined;
  let fileCount: number | undefined;
  let dirCount: number | undefined;
  let restricted = !canReadNode;
  if (node.type === "DIRECTORY") {
    const stats = await folderStats(node.relativePath, scope.acl);
    restricted = stats.restricted;
    if (!stats.restricted) {
      size = stats.size;
      fileCount = stats.files;
      dirCount = stats.dirs;
      childCount = stats.files + stats.dirs;
    }
  }

  const favorite = await prisma.favorite.findUnique({
    where: { userId_fileNodeId: { userId: user.id, fileNodeId: node.id } },
    select: { id: true },
  });

  // Only show activity when the user actually has read access to this node (never on traversed-only ancestors).
  const activity = canReadNode
    ? await prisma.$queryRaw<{ action: string; timestamp: Date; userName: string | null }[]>`
        SELECT a.action, a.timestamp, u.name AS "userName"
        FROM "audit_logs" a LEFT JOIN "users" u ON u.id = a."userId"
        WHERE a.details->>'path' = ${node.relativePath}
           OR a.details->>'dest' = ${node.relativePath}
           OR a.details->>'finalPath' = ${node.relativePath}
        ORDER BY a.timestamp DESC LIMIT 10`
    : [];

  const video = canReadNode ? node.contentIdentity?.videoCaches?.[0] : undefined;
  return NextResponse.json(
    toJson({
      id: node.id,
      name: scope.isScoped && !scope.toVirtual(node.relativePath) ? "Home" : node.name,
      type: node.type,
      mimeType: node.mimeType,
      relativePath: scope.toVirtual(node.relativePath) ?? "",
      size: size.toString(),
      childCount,
      fileCount,
      dirCount,
      restricted,
      modifiedAt: node.modifiedAt,
      indexedAt: node.indexedAt,
      healthStatus: canReadNode ? node.healthStatus : "HEALTHY",
      healthError: canReadNode ? node.healthError : null,
      fastHash: canReadNode ? node.contentIdentity?.fastHash : undefined,
      mediaInfo: canReadNode ? (node.contentIdentity?.mediaInfo ?? null) : null,
      browserCompatible: canReadNode ? node.browserCompatible : null,
      favorite: !!favorite,
      canWrite: scope.canWrite && canReadNode,
      videoDetails: video ? { duration: video.durationSeconds ?? 0 } : null,
      activity,
    })
  );
});
