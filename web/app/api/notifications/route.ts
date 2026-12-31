/**
 * GET    /api/notifications?unread=true — caller's notifications (newest 50);
 *        opportunistically deletes read notifications older than 24 hours.
 * DELETE /api/notifications?scope=read|all&id=<id> — clear read, all, or one notification.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, badRequest } from "@/lib/http";

const READ_TTL_MS = 24 * 3_600_000;

async function pruneExpiredReadNotifications(userId: string) {
  const cutoff = new Date(Date.now() - READ_TTL_MS);
  await prisma.notification
    .deleteMany({
      where: {
        userId,
        read: true,
        OR: [{ readAt: { lt: cutoff } }, { readAt: null, createdAt: { lt: cutoff } }],
      },
    })
    .catch(() => {});
}

export const GET = route(async (req) => {
  const user = await requireUser();
  await pruneExpiredReadNotifications(user.id);
  const unreadOnly = req.nextUrl.searchParams.get("unread") === "true";
  const notifications = await prisma.notification.findMany({
    where: { userId: user.id, ...(unreadOnly ? { read: false } : {}) },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return NextResponse.json(notifications, { headers: { "Cache-Control": "no-store" } });
});

export const DELETE = route(async (req) => {
  const user = await requireUser();
  const id = req.nextUrl.searchParams.get("id");
  if (id) {
    const res = await prisma.notification.deleteMany({ where: { id, userId: user.id } });
    return NextResponse.json({ deleted: res.count });
  }
  const scope = req.nextUrl.searchParams.get("scope") ?? "read";
  if (scope !== "read" && scope !== "all") throw badRequest("scope must be 'read' or 'all'");
  const res = await prisma.notification.deleteMany({
    where: { userId: user.id, ...(scope === "read" ? { read: true } : {}) },
  });
  return NextResponse.json({ deleted: res.count });
});
