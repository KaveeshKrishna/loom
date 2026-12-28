/**
 * GET /api/gdrive/accounts — list all Google Drive accounts accessible to caller.
 * Never returns OAuth tokens or secrets. Owners see all accounts across all users.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, toJson } from "@/lib/http";
import { listAccessibleDriveAccess, serializeDriveAccount } from "@/lib/gdrive/permissions";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const user = await requireUser();
  const list = await listAccessibleDriveAccess(user);
  const ids = list.map((a) => a.account.id);
  const adderIds = [...new Set(list.map((a) => a.account.addedByUserId).filter((v): v is string => Boolean(v)))];
  const clientIds = [...new Set(list.map((a) => a.account.oauthClientId).filter((v): v is string => Boolean(v)))];

  const [adders, clients, permCounts, poolCounts] = await Promise.all([
    adderIds.length ? prisma.user.findMany({ where: { id: { in: adderIds } }, select: { id: true, name: true } }) : [],
    clientIds.length ? prisma.gDriveOAuthClient.findMany({ where: { id: { in: clientIds } }, select: { id: true, name: true } }) : [],
    ids.length ? prisma.googleDrivePermission.groupBy({ by: ["driveAccountId"], where: { driveAccountId: { in: ids }, canView: true }, _count: true }) : [],
    user.role === "OWNER" && ids.length
      ? prisma.backupPoolMember.groupBy({ by: ["driveAccountId"], where: { driveAccountId: { in: ids } }, _count: true })
      : [],
  ]);

  const adderMap = new Map(adders.map((u) => [u.id, u.name]));
  const clientMap = new Map(clients.map((c) => [c.id, c.name]));
  const permMap = new Map(permCounts.map((p) => [p.driveAccountId, p._count]));
  const poolMap = new Map(poolCounts.map((p) => [p.driveAccountId, p._count]));

  return NextResponse.json(
    toJson({
      accounts: list.map((access) =>
        serializeDriveAccount(access, {
          addedByName: access.account.addedByUserId ? adderMap.get(access.account.addedByUserId) ?? null : null,
          oauthClientName: access.account.oauthClientId ? clientMap.get(access.account.oauthClientId) ?? "Custom" : "Environment (.env)",
          sharedCount: permMap.get(access.account.id) ?? 0,
          backupPoolCount: poolMap.get(access.account.id) ?? 0,
        })
      ),
    })
  );
});
