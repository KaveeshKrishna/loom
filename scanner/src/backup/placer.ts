/**
 * scanner/src/backup/placer.ts — reserve-respecting multi-account placement engine.
 *
 * For EVERY Google Drive account in a backup pool, calculates real usable
 * backup headroom using Google's live total usage (Gmail + Google Photos + Drive
 * + Trash), minus the account's `keepFreeBytes` reserve, capped by optional
 * `maxBackupBytes` and `maxBackupPercent`, minus safety margin, and respecting
 * Google's rolling 750 GB/day upload window.
 *
 * Enforces the strict anti-correlation invariant: no two shards/copies of the
 * same stripe or mirror group are ever placed on the same Google Drive account.
 */

export const GOOGLE_DAILY_UPLOAD_LIMIT = BigInt(750) * BigInt(1000) ** BigInt(3);
export const HEADROOM_SAFETY_MARGIN = BigInt(128) * BigInt(1024) ** BigInt(2); // 128 MiB

export interface PoolAccountCandidate {
  driveAccountId: string;
  label: string;
  state: "ACTIVE" | "DRAINING" | "OFFLINE";
  status: "CONNECTED" | "NEEDS_REAUTH" | "DISABLED" | "ERROR";
  quotaLimitBytes: bigint | null;
  quotaUsedBytes: bigint; // live total (Gmail + Photos + Drive + Trash)
  usedByBackupBytes: bigint;
  keepFreeBytes: bigint;
  maxBackupBytes: bigint | null;
  maxBackupPercent: number | null;
  uploadedBytes24h: bigint;
  uploadedWindowResetAt: Date | null;
  priority: number;
}

export interface HeadroomReport {
  driveAccountId: string;
  eligible: boolean;
  reason?: string;
  availableBytes: bigint;
  dailyRemainingBytes: bigint;
}

export function computeAccountHeadroom(c: PoolAccountCandidate, now = new Date()): HeadroomReport {
  if (c.state !== "ACTIVE") {
    return { driveAccountId: c.driveAccountId, eligible: false, reason: `Pool state: ${c.state}`, availableBytes: BigInt(0), dailyRemainingBytes: BigInt(0) };
  }
  if (c.status !== "CONNECTED") {
    return { driveAccountId: c.driveAccountId, eligible: false, reason: `Account status: ${c.status}`, availableBytes: BigInt(0), dailyRemainingBytes: BigInt(0) };
  }

  const windowActive = c.uploadedWindowResetAt && c.uploadedWindowResetAt.getTime() > now.getTime();
  const used24h = windowActive ? c.uploadedBytes24h : BigInt(0);
  const dailyRemaining = GOOGLE_DAILY_UPLOAD_LIMIT > used24h ? GOOGLE_DAILY_UPLOAD_LIMIT - used24h : BigInt(0);
  if (dailyRemaining <= BigInt(0)) {
    return { driveAccountId: c.driveAccountId, eligible: false, reason: "24h upload limit reached", availableBytes: BigInt(0), dailyRemainingBytes: BigInt(0) };
  }

  let available: bigint;
  if (c.quotaLimitBytes !== null && c.quotaLimitBytes > BigInt(0)) {
    const freeAfterReserve = c.quotaLimitBytes - c.quotaUsedBytes - c.keepFreeBytes - HEADROOM_SAFETY_MARGIN;
    available = freeAfterReserve > BigInt(0) ? freeAfterReserve : BigInt(0);
    if (c.maxBackupPercent !== null && c.maxBackupPercent >= 0 && c.maxBackupPercent <= 100) {
      const pctCap = (c.quotaLimitBytes * BigInt(c.maxBackupPercent)) / BigInt(100);
      const pctRem = pctCap - c.usedByBackupBytes;
      available = available < pctRem ? available : pctRem > BigInt(0) ? pctRem : BigInt(0);
    }
  } else {
    // Unlimited Workspace drive (still honor explicit maxBackupBytes if set).
    available = BigInt(10) * BigInt(1024) ** BigInt(4);
  }

  if (c.maxBackupBytes !== null) {
    const capRem = c.maxBackupBytes - c.usedByBackupBytes;
    const safeCapRem = capRem > BigInt(0) ? capRem : BigInt(0);
    if (safeCapRem < available) available = safeCapRem;
  }

  if (available < dailyRemaining) {
    // keep available
  } else {
    available = dailyRemaining;
  }

  return {
    driveAccountId: c.driveAccountId,
    eligible: available > BigInt(0),
    reason: available > BigInt(0) ? undefined : "Reserve or backup cap reached",
    availableBytes: available,
    dailyRemainingBytes: dailyRemaining,
  };
}

/**
 * Select `count` **distinct** eligible accounts each with at least `neededBytes`
 * headroom, following the configured placement strategy.
 */
export function selectDistinctAccounts(
  candidates: PoolAccountCandidate[],
  count: number,
  neededBytes: bigint,
  strategy: "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL",
  excludeIds = new Set<string>(),
  now = new Date()
): PoolAccountCandidate[] {
  const scored = candidates
    .filter((c) => !excludeIds.has(c.driveAccountId))
    .map((c) => ({ c, hr: computeAccountHeadroom(c, now) }))
    .filter((x) => x.hr.eligible && x.hr.availableBytes >= neededBytes);

  if (scored.length < count) {
    throw new Error(
      `Not enough eligible Google Drive accounts with ${neededBytes.toString()} bytes free above reserve (need ${count}, found ${scored.length}).`
    );
  }

  if (strategy === "SEQUENTIAL") {
    scored.sort((a, b) => b.c.priority - a.c.priority || a.c.label.localeCompare(b.c.label));
  } else if (strategy === "BALANCED") {
    scored.sort((a, b) => Number(a.c.usedByBackupBytes - b.c.usedByBackupBytes) || Number(b.hr.availableBytes - a.hr.availableBytes));
  } else {
    // WEIGHTED_HEADROOM: pick accounts with most remaining budget above reserve first.
    scored.sort((a, b) => Number(b.hr.availableBytes - a.hr.availableBytes) || b.c.priority - a.c.priority);
  }

  return scored.slice(0, count).map((x) => x.c);
}
