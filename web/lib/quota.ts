/**
 * quota.ts — per-user storage accounting and atomic quota enforcement.
 *
 * For Scoped accounts (`homeRootPath` assigned), usage reflects the exact
 * physical footprint of that workspace:
 *   live files under `homeRootPath`
 *   + trashed files / folders whose `originalPath` lies under `homeRootPath`
 *   + unfinished UploadSessions owned by this user
 *
 * Quota reservations serialize on a per-user mutex (Loom runs a single web
 * process) so parallel upload/copy/edit requests cannot race past the limit.
 */

import { Prisma, type Role } from "@prisma/client";
import { prisma } from "./prisma";
import { likeEscape } from "./fs-guard";
import { HttpError } from "./http-errors";
import { getAcl, normalizeAclPath } from "./acl";

export interface QuotaUsage {
  quotaBytes: bigint | null;
  liveBytes: bigint;
  trashBytes: bigint;
  pendingUploadBytes: bigint;
  /** Committed bytes (live + trash) — what `/api/storage` displays. */
  committedBytes: bigint;
  /** Total reserved footprint including in-progress uploads and active copy jobs. */
  reservedBytes: bigint;
}

const g = globalThis as unknown as {
  __loomQuotaQueues?: Map<string, Promise<unknown>>;
  __loomCopyReservations?: Map<string, { lockKey: string; bytes: bigint }>;
};
const queues = (g.__loomQuotaQueues ??= new Map());
const copyReservations = (g.__loomCopyReservations ??= new Map());

/** Lock key shared by users sharing a workspace Home Root, else per-user. */
export function quotaLockKey(user: { id: string; homeRootPath: string | null }): string {
  const root = user.homeRootPath ? normalizeAclPath(user.homeRootPath) : null;
  return root ? `root:${root}` : `user:${user.id}`;
}

export function reserveCopyQuota(lockKey: string, jobId: string, bytes: number | bigint) {
  const b = typeof bytes === "bigint" ? bytes : BigInt(Math.max(0, Math.floor(bytes)));
  copyReservations.set(jobId, { lockKey, bytes: b });
}

export function releaseCopyQuota(jobId: string) {
  copyReservations.delete(jobId);
}

function pendingCopyBytesForKey(lockKey: string): bigint {
  let sum = BigInt(0);
  for (const entry of copyReservations.values()) {
    if (entry.lockKey === lockKey) sum += entry.bytes;
  }
  return sum;
}

/** Run `fn` exclusively per `lockKey` so quota checks and reservations are atomic. */
export async function withQuotaLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  const tail = prev.then(
    () => next,
    () => next
  );
  queues.set(lockKey, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(lockKey) === tail) queues.delete(lockKey);
  }
}

export async function getUserQuotaUsage(
  user: {
    id: string;
    role: string;
    homeRootPath: string | null;
    storageQuotaBytes: bigint | null;
  },
  excludeSessionId?: string
): Promise<QuotaUsage> {
  if (user.role === "OWNER") {
    return {
      quotaBytes: null,
      liveBytes: BigInt(0),
      trashBytes: BigInt(0),
      pendingUploadBytes: BigInt(0),
      committedBytes: BigInt(0),
      reservedBytes: BigInt(0),
    };
  }

  const root = user.homeRootPath ? normalizeAclPath(user.homeRootPath) : null;
  const lockKey = quotaLockKey(user);
  const copyReserved = pendingCopyBytesForKey(lockKey);

  if (root) {
    const prefix = likeEscape(root) + "/%";
    const [pendingRow, liveRow, trashRow] = await Promise.all([
      excludeSessionId
        ? prisma.$queryRaw<{ bytes: bigint }[]>`
            SELECT COALESCE(SUM("size"), 0)::bigint AS bytes
            FROM "upload_sessions"
            WHERE "result" IS NULL AND "expiresAt" > now() AND id <> ${excludeSessionId}
              AND ("destDir" = ${root} OR "destDir" LIKE ${prefix} ESCAPE '\\')`
        : prisma.$queryRaw<{ bytes: bigint }[]>`
            SELECT COALESCE(SUM("size"), 0)::bigint AS bytes
            FROM "upload_sessions"
            WHERE "result" IS NULL AND "expiresAt" > now()
              AND ("destDir" = ${root} OR "destDir" LIKE ${prefix} ESCAPE '\\')`,
      prisma.$queryRaw<{ bytes: bigint }[]>`
        SELECT COALESCE(SUM("size"), 0)::bigint AS bytes
        FROM "file_nodes"
        WHERE "inTrash" = false AND "type" = 'FILE'
          AND "relativePath" LIKE ${prefix} ESCAPE '\\'`,
      prisma.$queryRaw<{ bytes: bigint }[]>`
        SELECT COALESCE(SUM(fn."size"), 0)::bigint AS bytes
        FROM "trash_items" ti
        JOIN "file_nodes" fn
          ON fn."inTrash" = true
         AND fn."type" = 'FILE'
         AND (fn.id = ti."fileNodeId" OR split_part(fn."relativePath", '/', 2) = ti."trashPath")
        WHERE ti."originalPath" LIKE ${prefix} ESCAPE '\\'`,
    ]);
    const pendingUploadBytes = (pendingRow[0]?.bytes ?? BigInt(0)) + copyReserved;
    const liveBytes = liveRow[0]?.bytes ?? BigInt(0);
    const trashBytes = trashRow[0]?.bytes ?? BigInt(0);
    const committedBytes = liveBytes + trashBytes;
    return {
      quotaBytes: user.storageQuotaBytes,
      liveBytes,
      trashBytes,
      pendingUploadBytes,
      committedBytes,
      reservedBytes: committedBytes + pendingUploadBytes,
    };
  }

  // Unscoped Family member with an optional quota: sum accessible folder footprints + their accessible Trash + pending uploads/copies.
  const [acl, pendingRow, folderRows, trashRows] = await Promise.all([
    getAcl({ id: user.id, role: user.role as Role, homeRootPath: user.homeRootPath }),
    excludeSessionId
      ? prisma.$queryRaw<{ bytes: bigint }[]>`
          SELECT COALESCE(SUM("size"), 0)::bigint AS bytes
          FROM "upload_sessions"
          WHERE "userId" = ${user.id} AND "result" IS NULL AND "expiresAt" > now() AND id <> ${excludeSessionId}`
      : prisma.$queryRaw<{ bytes: bigint }[]>`
          SELECT COALESCE(SUM("size"), 0)::bigint AS bytes
          FROM "upload_sessions"
          WHERE "userId" = ${user.id} AND "result" IS NULL AND "expiresAt" > now()`,
    prisma.$queryRaw<{ parentPath: string; bytes: bigint }[]>`
      SELECT "parentPath", COALESCE(SUM("size"), 0)::bigint AS bytes
      FROM "file_nodes"
      WHERE "inTrash" = false AND "type" = 'FILE'
      GROUP BY "parentPath"`,
    prisma.$queryRaw<{ originalPath: string; bytes: bigint }[]>`
      SELECT ti."originalPath", COALESCE(SUM(fn."size"), 0)::bigint AS bytes
      FROM "trash_items" ti
      JOIN "file_nodes" fn
        ON fn."inTrash" = true
       AND fn."type" = 'FILE'
       AND (fn.id = ti."fileNodeId" OR split_part(fn."relativePath", '/', 2) = ti."trashPath")
      GROUP BY ti.id, ti."originalPath"`,
  ]);
  let liveBytes = BigInt(0);
  for (const r of folderRows) {
    if (acl.canAccess(r.parentPath)) liveBytes += r.bytes;
  }
  let trashBytes = BigInt(0);
  for (const t of trashRows) {
    if (acl.canAccessTree(t.originalPath)) trashBytes += t.bytes;
  }
  const pendingUploadBytes = (pendingRow[0]?.bytes ?? BigInt(0)) + copyReserved;
  const committedBytes = liveBytes + trashBytes;
  return {
    quotaBytes: user.storageQuotaBytes,
    liveBytes,
    trashBytes,
    pendingUploadBytes,
    committedBytes,
    reservedBytes: committedBytes + pendingUploadBytes,
  };
}

function fmtGb(bytes: bigint): string {
  const n = Number(bytes);
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.ceil(n / 1024)} KB`;
}

/**
 * Throw HTTP 507 if adding `additionalBytes` would exceed the user's quota.
 * Call inside `withQuotaLock(user.id, ...)` when also creating the reservation/row.
 */
export async function assertQuotaAvailable(
  user: { id: string; role: string; homeRootPath: string | null; storageQuotaBytes: bigint | null },
  additionalBytes: number | bigint,
  excludeSessionId?: string
): Promise<void> {
  if (user.role === "OWNER" || user.storageQuotaBytes == null) return;
  const add = typeof additionalBytes === "bigint" ? additionalBytes : BigInt(Math.max(0, Math.floor(additionalBytes)));
  const usage = await getUserQuotaUsage(user, excludeSessionId);
  if (usage.reservedBytes + add > user.storageQuotaBytes) {
    const trashHint = usage.trashBytes > BigInt(0) ? " Empty Trash or delete files to free space." : "";
    throw new HttpError(
      507,
      `Storage quota exceeded (${fmtGb(usage.reservedBytes)} of ${fmtGb(user.storageQuotaBytes)} used).${trashHint}`,
      { quotaExceeded: true, quotaBytes: user.storageQuotaBytes.toString(), usedBytes: usage.reservedBytes.toString() }
    );
  }
}

/** Batch query committed live + trash footprint for multiple scoped users (Settings → Users display). */
export async function getScopedUsageMap(
  users: { id: string; role: string; homeRootPath: string | null }[]
): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  for (const u of users) {
    if (u.role === "OWNER" || !u.homeRootPath) continue;
    const norm = normalizeAclPath(u.homeRootPath);
    if (!norm) continue;
    const prefix = likeEscape(norm) + "/%";
    const [row] = await prisma.$queryRaw<{ bytes: bigint }[]>(Prisma.sql`
      SELECT (
        COALESCE((
          SELECT SUM("size") FROM "file_nodes"
          WHERE "inTrash" = false AND "type" = 'FILE' AND "relativePath" LIKE ${prefix} ESCAPE '\\'
        ), 0)
        + COALESCE((
          SELECT SUM(fn."size") FROM "trash_items" ti
          JOIN "file_nodes" fn
            ON fn."inTrash" = true AND fn."type" = 'FILE'
           AND (fn.id = ti."fileNodeId" OR split_part(fn."relativePath", '/', 2) = ti."trashPath")
          WHERE ti."originalPath" LIKE ${prefix} ESCAPE '\\'
        ), 0)
      )::bigint AS bytes`);
    out.set(u.id, row?.bytes ?? BigInt(0));
  }
  return out;
}
