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
  const [accounts, members, stripes, snapshotGroups, runs, mountStatus] = await Promise.all([
    prisma.googleDriveAccount.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.backupPoolMember.findMany(),
    prisma.backupStripe.groupBy({ by: ["status"], _count: true }),
    prisma.backupSnapshot.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.backupRun.count({ where: { status: { in: ["PENDING", "RUNNING", "PAUSED"] } } }),
    getStorageMountStatus({ includeWriters: false }),
  ]);
  const snapCountOf = (st: string) => snapshotGroups.find((g) => g.status === st)?._count._all ?? 0;
  const snapshots = snapCountOf("COMPLETE") + snapCountOf("DEGRADED");
  const incompleteSnapshots = snapCountOf("INCOMPLETE") + snapCountOf("BUILDING");
  const failedSnapshots = snapCountOf("FAILED");
  const prunedSnapshots = snapCountOf("PRUNED");
  const totalSnapshots = snapshotGroups.reduce((s, g) => s + g._count._all, 0);

  let totalLimit = BigInt(0);
  let totalUsedOther = BigInt(0);
  let totalBackupUsed = BigInt(0);
  let totalReserved = BigInt(0);
  let totalAvailable = BigInt(0);
  const SAFETY_MARGIN = BigInt(128) * BigInt(1024) ** BigInt(2);
  const DAILY_LIMIT = BigInt(750) * BigInt(1000) ** BigInt(3);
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
    const accMembers = memberByAcc.get(acc.id) ?? [];
    if (accMembers.length === 0) continue;
    const refTime = acc.lastSuccessAt?.getTime() ?? acc.createdAt.getTime();
    if (now - refTime > 150 * 86_400_000) inactivityRiskCount++;

    const backupUsed = accMembers.reduce((s, m) => s + m.usedByBackupBytes, BigInt(0));
    const activeMembers = accMembers.filter((m) => m.state === "ACTIVE");
    const reserve = (activeMembers.length > 0 ? activeMembers : accMembers).reduce(
      (max, m) => (m.keepFreeBytes > max ? m.keepFreeBytes : max),
      BigInt(0)
    );
    const used = acc.quotaUsedBytes ?? BigInt(0);
    const otherUsed = used > backupUsed ? used - backupUsed : BigInt(0);

    totalBackupUsed += backupUsed;
    totalUsedOther += otherUsed;
    if (activeMembers.length > 0) totalReserved += reserve;
    if (acc.quotaLimitBytes && acc.quotaLimitBytes > BigInt(0)) {
      totalLimit += acc.quotaLimitBytes;
      // Match placer.ts headroom rules exactly (ACTIVE + CONNECTED + safety margin + maxBackupPercent/Bytes + 24h window).
      const hasActive = activeMembers.length > 0;
      if (hasActive && acc.status === "CONNECTED") {
        const winActive = acc.uploadedWindowResetAt && acc.uploadedWindowResetAt.getTime() > now;
        const dailyRem = DAILY_LIMIT > (winActive ? acc.uploadedBytes24h : BigInt(0)) ? DAILY_LIMIT - (winActive ? acc.uploadedBytes24h : BigInt(0)) : BigInt(0);
        let avail = acc.quotaLimitBytes - used - reserve - SAFETY_MARGIN;
        if (avail < BigInt(0)) avail = BigInt(0);
        for (const m of activeMembers) {
          if (m.maxBackupPercent !== null && m.maxBackupPercent >= 0 && m.maxBackupPercent <= 100) {
            const pctCap = (acc.quotaLimitBytes * BigInt(m.maxBackupPercent)) / BigInt(100);
            // Enforce cap globally across all Vaults sharing this Drive account.
            const pctRem = pctCap - backupUsed;
            const safe = pctRem > BigInt(0) ? pctRem : BigInt(0);
            if (safe < avail) avail = safe;
          }
          if (m.maxBackupBytes !== null) {
            const capRem = m.maxBackupBytes - backupUsed;
            const safe = capRem > BigInt(0) ? capRem : BigInt(0);
            if (safe < avail) avail = safe;
          }
        }
        if (dailyRem < avail) avail = dailyRem;
        totalAvailable += avail;
      }
    }
  }

  return NextResponse.json(
    toJson({
      summary: {
        connectedAccounts: accounts.length,
        pooledAccounts: new Set(members.map((m) => m.driveAccountId)).size,
        snapshotCount: snapshots,
        incompleteSnapshotCount: incompleteSnapshots,
        failedSnapshotCount: failedSnapshots,
        prunedSnapshotCount: prunedSnapshots,
        totalSnapshotCount: totalSnapshots,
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
        isIdleParked: mountStatus.isIdleParked,
      },
    })
  );
});
