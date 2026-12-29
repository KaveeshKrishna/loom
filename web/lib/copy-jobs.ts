/**
 * copy-jobs.ts — copies run in the background.
 *
 * Copying a big folder can take far longer than a proxy lets a request live
 * (Cloudflare gives up after 100 s), so POST /api/fs/copy starts a job and
 * returns at once. Progress is published as live events (type "job") to the
 * user who started it, and can be polled at GET /api/fs/jobs/:id. A job can
 * be cancelled; files already copied stay, the one in progress is discarded.
 *
 * Jobs live in this process. If Loom restarts mid-copy, recovery.ts marks the
 * job as interrupted and fs-journal.ts removes the unfinished temp file.
 */
import { prisma } from "./prisma";
import { publish, publishTreeChange } from "./events";
import { runTransfer, measureSources, type FileAction, type TransferSummary } from "./transfer";
import { HttpError, forbidden, type SessionUser } from "./http";
import type { UserScope } from "./scope";
import { assertQuotaAvailable, quotaLockKey, releaseCopyQuota, reserveCopyQuota, withQuotaLock } from "./quota";

const MAX_COPY_JOBS_PER_USER = 2;
const MAX_COPY_FILES_NON_OWNER = 100_000;

const g = globalThis as unknown as { __loomCopyJobs?: Map<string, { userId: string; ctrl: AbortController }> };
const running = (g.__loomCopyJobs ??= new Map());

export async function startCopyJob(
  user: SessionUser,
  scope: UserScope,
  opts: { sources: string[]; destDir: string; decisions: Record<string, FileAction>; defaultAction: FileAction }
) {
  if (!scope.canWrite) throw forbidden("Write permission is disabled for your account");
  const hasReplace = opts.defaultAction === "replace" || Object.values(opts.decisions).includes("replace");
  if (hasReplace && !scope.canDelete) throw forbidden("Delete permission is required to replace existing items");

  let userRunning = 0;
  for (const j of running.values()) if (j.userId === user.id) userRunning++;
  if (userRunning >= MAX_COPY_JOBS_PER_USER) {
    throw new HttpError(429, "Too many copy jobs running at once — wait for one to finish", { retryAfter: 5 });
  }

  const totals = await measureSources(opts.sources);
  if (!scope.isOwner && totals.files > MAX_COPY_FILES_NON_OWNER) {
    throw forbidden(`Copy exceeds the per-operation file limit (${MAX_COPY_FILES_NON_OWNER.toLocaleString()} files)`);
  }
  const virtualSources = opts.sources.slice(0, 100).map((s) => scope.rewriteOpPath(s));
  const virtualDestDir = scope.rewriteOpPath(opts.destDir);

  const startedAtMs = Date.now();
  const lockKey = quotaLockKey(user);
  const job = await withQuotaLock(lockKey, async () => {
    await assertQuotaAvailable(user, totals.bytes);
    const created = await prisma.backgroundJob.create({
      data: {
        type: "COPY",
        status: "RUNNING",
        userId: user.id,
        startedAt: new Date(startedAtMs),
        payload: { sources: virtualSources, destDir: virtualDestDir, bytesTotal: totals.bytes, filesTotal: totals.files },
      },
    });
    reserveCopyQuota(lockKey, created.id, totals.bytes);
    return created;
  });
  const ctrl = new AbortController();
  running.set(job.id, { userId: user.id, ctrl });
  void run(job.id, user, scope, opts, totals, virtualSources, virtualDestDir, ctrl.signal, startedAtMs).finally(() => {
    releaseCopyQuota(job.id);
    running.delete(job.id);
  });
  return { jobId: job.id, bytesTotal: totals.bytes, filesTotal: totals.files };
}

export function cancelCopyJob(id: string): boolean {
  const entry = running.get(id);
  if (!entry) return false;
  entry.ctrl.abort();
  return true;
}

async function run(
  id: string,
  user: SessionUser,
  scope: UserScope,
  opts: { sources: string[]; destDir: string; decisions: Record<string, FileAction>; defaultAction: FileAction },
  totals: { bytes: number; files: number },
  virtualSources: string[],
  virtualDestDir: string,
  signal: AbortSignal,
  startedAtMs: number
) {
  let bytesDone = 0;
  let filesDone = 0;
  let lastEvent = 0;
  let lastSave = 0;
  const elapsedMs = () => Math.max(0, Date.now() - startedAtMs);
  const progress = () =>
    totals.bytes > 0 ? Math.min(99, Math.floor((bytesDone / totals.bytes) * 100)) : totals.files ? Math.min(99, Math.floor((filesDone / totals.files) * 100)) : 0;
  const event = (status: string, extra: { summary?: TransferSummary; error?: string } = {}) => {
    const activeMs = elapsedMs();
    return publish({
      type: "job",
      job: {
        id,
        kind: "COPY",
        status,
        userId: user.id,
        progress: status === "COMPLETED" ? 100 : progress(),
        bytesDone,
        bytesTotal: totals.bytes,
        filesDone,
        filesTotal: totals.files,
        activeMs,
        durationMs: activeMs,
        ...extra,
      },
    });
  };

  try {
    const { summary } = await runTransfer(user, scope, {
      op: "copy",
      sources: opts.sources,
      destDir: opts.destDir,
      decisions: opts.decisions,
      defaultAction: opts.defaultAction,
      signal,
      onProgress: (b, f) => {
        bytesDone += b;
        filesDone += f;
        const now = Date.now();
        if (now - lastEvent > 700) {
          lastEvent = now;
          void event("RUNNING");
        }
        if (now - lastSave > 5000) {
          lastSave = now;
          void prisma.backgroundJob.update({ where: { id }, data: { progress: progress() } }).catch(() => {});
        }
      },
    });
    const status = signal.aborted ? "CANCELLED" : summary.done === 0 && summary.failed > 0 ? "FAILED" : "COMPLETED";
    const activeMs = elapsedMs();
    await prisma.backgroundJob.update({
      where: { id },
      data: {
        status,
        progress: status === "COMPLETED" ? 100 : progress(),
        activeMs,
        completedAt: new Date(),
        error: status === "FAILED" ? summary.errors[0]?.error ?? "Copy failed" : null,
        payload: { sources: virtualSources, destDir: virtualDestDir, bytesTotal: totals.bytes, filesTotal: totals.files, durationMs: activeMs, summary: summary as object },
      },
    });
    await event(status, { summary });
  } catch (err) {
    const message = (err as Error).message || "Copy failed";
    const activeMs = elapsedMs();
    await prisma.backgroundJob.update({ where: { id }, data: { status: "FAILED", error: message, activeMs, completedAt: new Date() } }).catch(() => {});
    await event("FAILED", { error: message });
  }
  await publishTreeChange([opts.destDir]);
}
