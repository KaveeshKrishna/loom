/**
 * events.ts — live change notifications.
 *
 * Anything that changes the index (web API routes and the scanner alike)
 * publishes a small JSON payload on the Postgres channel `loom_events`. The
 * web process keeps ONE listening connection and fans events out to every
 * open browser tab through /api/events (Server-Sent Events). Browsers use it
 * to refresh just the folder that changed — e.g. a thumbnail appearing a few
 * seconds after an upload — instead of polling.
 *
 * Payload: { type: "changed", dirs: string[], nodeIds?: string[], reason?: string }
 * `dirs` are relative directory paths ("" = root) whose listing changed.
 */

import { Client } from "pg";
import { prisma } from "./prisma";
import type { UserScope } from "./scope";

export interface LoomEvent {
  type: "changed" | "job" | "scope_updated";
  dirs?: string[];
  nodeIds?: string[];
  userId?: string;
  /** "processed" when the scanner finished generating thumbnails/previews */
  reason?: string;
  job?: {
    id: string;
    kind: string;
    status: string;
    progress?: number;
    userId?: string;
    bytesDone?: number;
    bytesTotal?: number;
    filesDone?: number;
    filesTotal?: number;
    activeMs?: number;
    durationMs?: number;
    summary?: { done: number; skipped: number; failed: number; errors: { path: string; error: string }[] };
    error?: string;
  };
}

type Listener = (ev: LoomEvent) => void;

/** Return `dirs` plus every ancestor directory up to "" (root). */
export function withAncestorDirs(dirs: string[]): string[] {
  const out = new Set<string>();
  for (const raw of dirs) {
    if (raw === "*") {
      out.add("*");
      continue;
    }
    let cur = raw;
    while (true) {
      out.add(cur);
      if (!cur) break;
      const idx = cur.lastIndexOf("/");
      cur = idx === -1 ? "" : cur.slice(0, idx);
    }
  }
  return [...out];
}

/** Publish a change. Never throws — live updates are best-effort. */
export async function publishChange(dirs: string[], nodeIds?: string[], reason?: string): Promise<void> {
  const unique = [...new Set(dirs)];
  const payload: LoomEvent = { type: "changed", dirs: unique.length > 40 ? ["*"] : unique };
  if (nodeIds?.length) payload.nodeIds = nodeIds.slice(0, 50);
  if (reason) payload.reason = reason;
  await publish(payload);
}

/** Publish a change for `dirs` and all ancestor folders so counts/sizes update live. */
export async function publishTreeChange(dirs: string[], nodeIds?: string[], reason?: string): Promise<void> {
  await publishChange(withAncestorDirs(dirs), nodeIds, reason);
}

export async function publish(ev: LoomEvent): Promise<void> {
  let json = JSON.stringify(ev);
  // NOTIFY payloads must stay under 8000 bytes; fall back to wildcard so no root/parent gets dropped.
  if (json.length > 7500) json = JSON.stringify({ type: ev.type, dirs: ["*"], ...(ev.reason ? { reason: ev.reason } : {}) });
  await prisma.$executeRaw`SELECT pg_notify('loom_events', ${json})`.catch(() => {});
}

// ─── Single shared LISTEN connection, fanned out in-process ────────────────

const g = globalThis as unknown as {
  __loomEventHub?: { listeners: Set<Listener>; client: Client | null; connecting: Promise<void> | null };
};
const hub = (g.__loomEventHub ??= { listeners: new Set(), client: null, connecting: null });

async function ensureListening(): Promise<void> {
  if (hub.client || hub.connecting) return hub.connecting ?? undefined;
  hub.connecting = (async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    client.on("notification", (msg) => {
      if (msg.channel !== "loom_events" || !msg.payload) return;
      let ev: LoomEvent;
      try {
        ev = JSON.parse(msg.payload);
      } catch {
        return;
      }
      for (const l of hub.listeners) {
        try {
          l(ev);
        } catch {
          /* a broken listener must not affect others */
        }
      }
    });
    const reset = () => {
      hub.client = null;
      client.removeAllListeners();
      client.end().catch(() => {});
      // Reconnect lazily if anyone is still listening.
      if (hub.listeners.size > 0) setTimeout(() => ensureListening().catch(() => {}), 2000);
    };
    client.on("error", reset);
    client.on("end", () => {
      if (hub.client === client) reset();
    });
    await client.connect();
    await client.query("LISTEN loom_events");
    hub.client = client;
  })().finally(() => {
    hub.connecting = null;
  });
  return hub.connecting;
}

export async function subscribe(listener: Listener): Promise<() => void> {
  hub.listeners.add(listener);
  await ensureListening().catch((err) => console.warn("[events] LISTEN failed:", err?.message));
  return () => {
    hub.listeners.delete(listener);
  };
}

/** Notify open SSE streams that a user's scope, ACL, or disabled flag changed. */
export async function publishScopeChange(userId: string): Promise<void> {
  await publish({ type: "scope_updated", userId });
}

/**
 * Filter and rewrite an SSE event for a connected user's scope:
 *  - Owner receives all events untouched (except internal scope_updated control events).
 *  - Job events are delivered only to their owner (or Owner).
 *  - Folder change events strip directories outside ACL/homeRootPath,
 *    rewrite paths via `scope.toVirtual`, never leak `nodeIds` from traversed-only
 *    or wildcard events, and isolate `__devices__` pings per user when `userId` is set.
 */
export function filterEventForScope(ev: LoomEvent, scope: UserScope): LoomEvent | null {
  if (ev.type === "scope_updated") return null;
  if (scope.disabled) return null;
  if (scope.isOwner) return ev;

  if (ev.type === "job") {
    return ev.job?.userId === scope.userId ? ev : null;
  }

  if (!ev.dirs || ev.dirs.length === 0) return null;

  const special = new Set<string>();
  const nonSpecial: string[] = [];
  let hasTrash = false;

  for (const d of ev.dirs) {
    if (d === "__devices__") {
      if (!ev.userId || ev.userId === scope.userId) special.add(d);
    } else if (d === "__gdrive__") {
      // Never broadcast Drive events globally to non-owners without an explicit matching userId.
      if (ev.userId && ev.userId === scope.userId) special.add(d);
    } else if (d === "*") {
      special.add(d);
    } else if (d === ".LoomTrash") {
      hasTrash = true;
    } else {
      nonSpecial.push(d);
    }
  }

  const visibleDirs: string[] = [];
  let hasReadableDir = false;
  for (const d of nonSpecial) {
    if (!scope.acl.canTraverse(d)) continue;
    const v = scope.toVirtual(d);
    if (v !== null) {
      visibleDirs.push(v);
      if (scope.canRead(d)) hasReadableDir = true;
    }
  }

  if (visibleDirs.length === 0 && special.size === 0) {
    // Only refresh Trash when the event itself was solely about Trash
    // (e.g., Trash purge/expiry) — never leak non-Trash deletions in other folders.
    if (hasTrash && nonSpecial.length === 0) {
      return { type: "changed", dirs: [".LoomTrash"], ...(ev.reason ? { reason: ev.reason } : {}) };
    }
    return null;
  }

  const outDirs = [...special, ...visibleDirs];
  if (hasTrash && (visibleDirs.length > 0 || special.has("*"))) {
    outDirs.push(".LoomTrash");
  }

  const allNonSpecialReadable = nonSpecial.length > 0 && nonSpecial.every((d) => scope.acl.canTraverse(d) && scope.canRead(d));
  return {
    type: "changed",
    dirs: [...new Set(outDirs)],
    ...(ev.nodeIds?.length && hasReadableDir && allNonSpecialReadable && !special.has("*") ? { nodeIds: ev.nodeIds } : {}),
    ...(ev.reason ? { reason: ev.reason } : {}),
  };
}
