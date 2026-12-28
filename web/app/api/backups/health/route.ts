/**
 * GET /api/backups/health — aggregate pool capacity, Gmail reserves, degraded
 * stripes, inactivity risks & 24h upload counters (Owner only).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";
import { getStorageMountStatus } from "@/lib/storage-health";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const [accounts, members, stripes, snapshots, runs, mountStatus] = await Promise.all([
    prisma.googleDriveAccount.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.backupPoolMember.findMany(),
    prisma.backupStripe.groupBy({ by: ["status"], _count: true }),
    prisma.backupSnapshot.count({ where: { status: { in: ["COMPLETE", "DEGRADED"] } } }),
    prisma.backupRun.count({ where: { status: { in: ["PENDING", "RUNNING"] } } }),
    getStorageMountStatus({ includeWriters: false }),
  ]);

  let totalLimit = BigInt(0);
  let totalUsedOther = BigInt(0);
  let totalBackupUsed = BigInt(0);
  let totalReserved = BigInt(0);
  let totalAvailable = BigInt(0);
  const memberByAcc = new Map<string, typeof members>();
  for (const m of members) {
    const arr = memberByAcc.get(m.driveAccountId) ?? [];
    arr.push(m);
    memberByAcc.set(m.driveAccountId, arr);
  }

  let needsReauthCount = 0;
  let inactivityRiskCount = 0;
  const now = Date.now();

  for (const acc of accounts) {
    if (acc.status === "NEEDS_REAUTH") needsReauthCount++;
    if (acc.lastSuccessAt && now - acc.lastSuccessAt.getTime() > 150 * 86_400_000) inactivityRiskCount++;

    const accMembers = memberByAcc.get(acc.id) ?? [];
    if (accMembers.length === 0) continue;

    const backupUsed = accMembers.reduce((s, m) => s + m.usedByBackupBytes, BigInt(0));
    const reserve = accMembers.reduce((max, m) => (m.keepFreeBytes > max ? m.keepFreeBytes : max), BigInt(0));
    const used = acc.quotaUsedBytes ?? BigInt(0);
    const otherUsed = used > backupUsed ? used - backupUsed : BigInt(0);

    totalBackupUsed += backupUsed;
    totalUsedOther += otherUsed;
    totalReserved += reserve;
    if (acc.quotaLimitBytes && acc.quotaLimitBytes > BigInt(0)) {
      totalLimit += acc.quotaLimitBytes;
      const free = acc.quotaLimitBytes - used - reserve;
      if (free > BigInt(0)) totalAvailable += free;
    }
  }

  return NextResponse.json(
    toJson({
      summary: {
        connectedAccounts: accounts.length,
        pooledAccounts: new Set(members.map((m) => m.driveAccountId)).size,
        snapshotCount: snapshots,
        activeRuns: runs,
        needsReauthCount,
        inactivityRiskCount,
        healthyStripes: stripes.find((s) => s.status === "HEALTHY")?._count ?? 0,
        degradedStripes: stripes.find((s) => s.status === "DEGRADED")?._count ?? 0,
        unrecoverableStripes: stripes.find((s) => s.status === "UNRECOVERABLE")?._count ?? 0,
        totalLimitBytes: totalLimit.toString(),
        totalUsedOtherBytes: totalUsedOther.toString(),
        totalBackupUsedBytes: totalBackupUsed.toString(),
        totalReservedBytes: totalReserved.toString(),
        totalAvailableBackupBytes: totalAvailable.toString(),
        mediaMountWarning: mountStatus.mediaMountWarning,
        warningReason: mountStatus.warningReason,
        maintenanceMode: mountStatus.maintenanceMode,
      },
    })
  );
});
