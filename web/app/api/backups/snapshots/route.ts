/**
 * GET /api/backups/snapshots?repoId= — list versioned snapshots (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireOwner();
  const repoId = req.nextUrl.searchParams.get("repoId") || undefined;
  const snapshots = await prisma.backupSnapshot.findMany({
    where: repoId ? { repositoryId: repoId } : undefined,
    include: { policy: { select: { id: true, name: true } }, repository: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return NextResponse.json(toJson({ snapshots }));
});
