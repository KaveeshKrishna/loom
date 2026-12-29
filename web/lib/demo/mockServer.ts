/**
 * web/lib/demo/mockServer.ts
 *
 * The demo's fake backend. Replaces `window.fetch`: every JSON `/api/*`
 * request is served from the localStorage-backed world in state.ts;
 * everything else (JS chunks, fonts, `/demo-assets/*`) falls through to the
 * real fetch. There is no network backend in the demo build.
 *
 * NOT handled here: `/api/cache/*` and `/api/files/serve*`. Those are
 * requested via native <img>/<video>/<a> resource loads (not `fetch()`),
 * which this monkeypatch can never see — they're served by the Service
 * Worker at web/public/demo-sw.js instead. See that file's header comment.
 */
import { getState, mutate, nextId } from "./state";
import { demoUploadSessions, DEMO_CHUNK_SIZE } from "./mockUpload";

/** Text edited in the demo's editor lives only in this tab's memory. */
const demoTextContent = new Map<string, string>();
import { DemoFileNode, DemoAclRule, DemoUser, DemoAuditLog, DemoNotification, DEMO_OWNER_ID } from "./types";

const realFetch = typeof window !== "undefined" ? window.fetch.bind(window) : (undefined as unknown as typeof fetch);

export function installFetch(): void {
  window.fetch = demoFetch as typeof fetch;
}

async function demoFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init.method || (typeof input !== "string" && !(input instanceof URL) ? input.method : undefined) || "GET").toUpperCase();

  let parsed: URL;
  try {
    parsed = new URL(url, window.location.origin);
  } catch {
    return realFetch(input, init);
  }

  const path = parsed.pathname;
  if (!path.startsWith("/api/") || path.startsWith("/api/cache/") || path.startsWith("/api/files/serve")) {
    return realFetch(input, init);
  }

  let body: Record<string, unknown> = {};
  try {
    if (init.body) body = JSON.parse(init.body as string);
  } catch {
    /* not JSON — fine, most GET/DELETE calls have no body */
  }

  await tick();

  try {
    const result = route(method, path, { body, search: parsed.searchParams });
    if (result instanceof Response) return result;
    return json(result ?? { ok: true });
  } catch (err) {
    const status = (err as { __status?: number }).__status ?? 500;
    return json({ error: (err as Error).message || "Demo error" }, status);
  }
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}
function fail(status: number, message: string): Error {
  const e = new Error(message) as Error & { __status: number };
  e.__status = status;
  return e;
}
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 80 + Math.random() * 140));
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function visible(nodes: DemoFileNode[]): DemoFileNode[] {
  return nodes.filter((n) => n.isVisible && !n.inTrash);
}

function findNode(relativePath: string): DemoFileNode | undefined {
  return getState().nodes.find((n) => n.relativePath === relativePath && !n.inTrash);
}

function childrenOneLevel(prefix: string): DemoFileNode[] {
  const p = prefix ? `${prefix}/` : "";
  return visible(getState().nodes).filter((n) => {
    if (!n.relativePath.startsWith(p)) return false;
    const rest = n.relativePath.slice(p.length);
    return rest.length > 0 && !rest.includes("/");
  });
}

function paginate<T extends { id: string }>(list: T[], limit: number, cursor: string | null) {
  let startIdx = 0;
  if (cursor) {
    const idx = list.findIndex((x) => x.id === cursor);
    startIdx = idx >= 0 ? idx + 1 : 0;
  }
  const page = list.slice(startIdx, startIdx + limit);
  const hasMore = startIdx + limit < list.length;
  return { page, nextCursor: hasMore ? page[page.length - 1]?.id ?? null : null };
}

function auditWithUser(log: DemoAuditLog) {
  const user = getState().users.find((u) => u.id === log.userId);
  return { ...log, user: user ? { name: user.name, email: user.email } : null };
}

function renameDescendants(oldPrefix: string, newPrefix: string) {
  const s = getState();
  for (const n of s.nodes) {
    if (n.relativePath.startsWith(oldPrefix + "/")) {
      n.relativePath = newPrefix + n.relativePath.slice(oldPrefix.length);
    }
  }
}

function uniqueName(dir: string, name: string): string {
  const existing = new Set(childrenOneLevel(dir).map((n) => n.name));
  if (!existing.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let i = 1;
  let candidate = `${base} (${i})${ext}`;
  while (existing.has(candidate)) {
    i += 1;
    candidate = `${base} (${i})${ext}`;
  }
  return candidate;
}

// ─── devices (fabricated; the Devices page lists, renames and removes them) ──

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const demoDevices = [
  { id: "dev-desktop", name: "Study PC", platform: "windows", appVersion: "1.6.0", createdAt: daysAgo(40), lastSeenAt: new Date(Date.now() - 4 * 60_000).toISOString(), lastIp: "192.168.1.20", current: false, mine: true, user: { id: "demo-owner", name: "Demo Owner", email: "demo@example.com" } },
  { id: "dev-tablet", name: "Tablet", platform: "android", appVersion: "1.5.0", createdAt: daysAgo(12), lastSeenAt: daysAgo(2), lastIp: "192.168.1.31", current: false, mine: true, user: { id: "demo-owner", name: "Demo Owner", email: "demo@example.com" } },
];
const demoSessions = [
  { id: "sess-browser-1", name: "Chrome · This browser", platform: "web", browser: "Chrome", os: "Windows", lastIp: "192.168.1.20", createdAt: daysAgo(3), lastSeenAt: new Date().toISOString(), expiresAt: daysAgo(-27), current: true, mine: true, user: { id: "demo-owner", name: "Demo Owner", email: "demo@example.com" } },
];
let demoHardwareProfile: "auto" | "eco" | "balanced" | "fast" = "auto";
let demoScannerPaused = false;
const demoBatchArtifacts = new Map<string, { files: string[]; dirs: string[] }>();

// ─── router ──────────────────────────────────────────────────────────────────

interface Ctx {
  body: Record<string, unknown>;
  search: URLSearchParams;
}

function route(method: string, path: string, ctx: Ctx): unknown {
  const p = path.replace(/^\/api/, "");
  const seg = p.split("/").filter(Boolean);
  const M = (m: string) => method === m;
  const s = getState();

  // ── files ──
  if (p === "/files" && M("GET")) {
    const pathParam = ctx.search.get("path") ?? "";
    return { path: pathParam, children: childrenOneLevel(pathParam) };
  }

  if (p === "/files/type" && M("GET")) {
    const type = ctx.search.get("type") ?? "";
    const limit = Math.min(parseInt(ctx.search.get("limit") ?? "100", 10), 500);
    const cursor = ctx.search.get("cursor");
    const match = (m: string | null) =>
      !m ? false : type === "image" ? m.startsWith("image/") : type === "video" ? m.startsWith("video/") : type === "audio" ? m.startsWith("audio/") : type === "document" ? /^text\/|pdf|document|sheet|presentation|msword|rtf/.test(m) : false;
    if (!["image", "video", "audio", "document"].includes(type)) return { nodes: [], nextCursor: null };
    const list = visible(s.nodes)
      .filter((n) => n.type === "FILE" && match(n.mimeType))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const { page, nextCursor } = paginate(list, limit, cursor);
    return { nodes: page, nextCursor };
  }

  if (p === "/files/recent" && M("GET")) {
    const list = visible(s.nodes)
      .filter((n) => n.type === "FILE")
      .sort((a, b) => (String(a.modifiedAt) < String(b.modifiedAt) ? 1 : -1))
      .slice(0, 100);
    return { nodes: list };
  }

  if (p === "/files/size" && M("GET")) {
    const pathParam = ctx.search.get("path") ?? "";
    const prefix = pathParam ? `${pathParam}/` : "";
    const total = visible(s.nodes)
      .filter((n) => n.type === "FILE" && (pathParam ? n.relativePath.startsWith(prefix) : true))
      .reduce((sum, n) => sum + Number(n.size ?? 0), 0);
    return { path: pathParam, size: String(total) };
  }

  if (p === "/files/properties" && M("GET")) {
    const pathParam = ctx.search.get("path");
    if (!pathParam) throw fail(400, "Path is required");
    const node = findNode(pathParam);
    if (!node) throw fail(404, "Not found");
    let size = node.size ?? "0";
    let fileCount: number | undefined;
    let dirCount: number | undefined;
    if (node.type === "DIRECTORY") {
      const prefix = `${node.relativePath}/`;
      const descendants = visible(s.nodes).filter((n) => n.relativePath.startsWith(prefix));
      fileCount = descendants.filter((n) => n.type === "FILE").length;
      dirCount = descendants.length - fileCount;
      size = String(descendants.filter((n) => n.type === "FILE").reduce((sum, n) => sum + Number(n.size ?? 0), 0));
    }
    const ci = node.contentIdentity as { preview?: { width?: number; height?: number } | null; videoCaches?: { durationSeconds?: number }[] } | null;
    const isVideo = node.mimeType?.startsWith("video/");
    const mediaInfo = node.mimeType?.startsWith("image/") || isVideo
      ? { kind: isVideo ? "video" : "image", width: ci?.preview?.width ?? 1920, height: ci?.preview?.height ?? 1080, durationSeconds: ci?.videoCaches?.[0]?.durationSeconds, camera: isVideo ? undefined : "Demo Camera" }
      : null;
    return {
      id: node.id,
      name: node.name,
      type: node.type,
      mimeType: node.mimeType,
      relativePath: node.relativePath,
      size,
      childCount: fileCount !== undefined ? fileCount + (dirCount ?? 0) : undefined,
      fileCount,
      dirCount,
      modifiedAt: node.modifiedAt,
      indexedAt: node.indexedAt,
      healthStatus: node.healthStatus,
      healthError: node.healthError,
      mediaInfo,
      browserCompatible: node.browserCompatible,
      favorite: s.favorites.some((f) => f.fileNodeId === node.id),
      canWrite: true,
      activity: s.auditLogs
        .filter((a) => (a.details as Record<string, unknown>)?.path === node.relativePath || (a.details as Record<string, unknown>)?.dest === node.relativePath)
        .slice(0, 10)
        .map((a) => ({ action: a.action, timestamp: a.timestamp, userName: "Demo Owner" })),
    };
  }

  if (p === "/files/health" && M("GET")) {
    const statusFilter = ctx.search.get("status");
    const all = s.nodes.filter((n) => !n.inTrash && (n.healthStatus === "CORRUPT" || n.healthStatus === "UNSUPPORTED"));
    const filtered = statusFilter ? all.filter((n) => n.healthStatus === statusFilter) : all;
    const corrupt = all.filter((n) => n.healthStatus === "CORRUPT").length;
    const unsupported = all.filter((n) => n.healthStatus === "UNSUPPORTED").length;
    return {
      nodes: filtered.map((n) => ({
        id: n.id, name: n.name, relativePath: n.relativePath, type: n.type, mimeType: n.mimeType,
        size: n.size, modifiedAt: n.modifiedAt, healthStatus: n.healthStatus, healthError: n.healthError,
        sourceVersion: n.sourceVersion,
      })),
      summary: { total: all.length, corrupt, unsupported },
    };
  }
  if (p === "/files/health" && M("POST")) {
    // The demo has no scanner, so "checking again" can't change anything.
    const ids = ((ctx.body as { fileNodeIds?: string[] })?.fileNodeIds ?? []).filter((id) => s.nodes.some((n) => n.id === id));
    return { queued: ids.length };
  }

  if (seg[0] === "files" && seg[1] === "hls" && seg.length === 3 && M("GET")) {
    // Probe — always report native-compatible so MediaViewer plays the
    // Service Worker-served bundled clip directly; real HLS is never
    // exercised in the demo (see web/public/demo-sw.js).
    const id = seg[2];
    const node = s.nodes.find((n) => n.id === id);
    const duration = node?.contentIdentity?.videoCaches?.[0]?.durationSeconds ?? 30;
    return { compatible: true, fileNodeId: id, sourceVersion: node?.sourceVersion ?? null, durationSeconds: duration, hlsReady: false };
  }

  // ── fs ──
  if (p === "/fs/conflicts" && M("POST")) {
    // Simplified for the demo: only direct children of the destination are compared.
    const body = ctx.body as { op: string; sourcePaths?: string[]; destDir: string; files?: { path: string; size?: number; lastModified?: number }[] };
    const info = (n: DemoFileNode) => ({ type: n.type, size: n.type === "FILE" ? Number(n.size ?? 0) : null, modifiedAt: n.modifiedAt });
    const conflicts: unknown[] = [];
    if (body.op === "upload") {
      for (const f of body.files ?? []) {
        const existing = findNode(body.destDir ? `${body.destDir}/${f.path}` : f.path);
        if (!existing) continue;
        const incoming = { type: "FILE", size: f.size ?? null, modifiedAt: f.lastModified ? new Date(f.lastModified).toISOString() : null };
        conflicts.push({ key: f.path, name: existing.name, existing: info(existing), incoming, kind: existing.type === "FILE" ? "file" : "mismatch", same: false });
      }
    } else {
      for (const srcRel of body.sourcePaths ?? []) {
        const src = findNode(srcRel);
        const dir = srcRel.includes("/") ? srcRel.slice(0, srcRel.lastIndexOf("/")) : "";
        if (!src || dir === body.destDir) continue;
        const existing = childrenOneLevel(body.destDir).find((n) => n.name === src.name);
        if (!existing) continue;
        conflicts.push({ key: src.name, name: src.name, existing: info(existing), incoming: info(src), kind: existing.type === src.type ? "file" : "mismatch", same: false });
      }
    }
    return { conflicts, truncated: false };
  }

  if ((p === "/fs/copy" || p === "/fs/move") && M("POST")) {
    const { sourcePaths, destDir, decisions = {}, defaultAction = "skip" } = ctx.body as {
      sourcePaths: string[];
      destDir: string;
      decisions?: Record<string, string>;
      defaultAction?: string;
    };
    if (!Array.isArray(sourcePaths) || sourcePaths.length === 0 || destDir == null) throw fail(400, "Invalid parameters");
    const isCopy = p === "/fs/copy";
    const results: { path: string; status: string; error?: string; targetRel?: string; name?: string; success?: boolean; skipped?: boolean }[] = [];
    mutate((st) => {
      for (const srcRel of sourcePaths) {
        const src = st.nodes.find((n) => n.relativePath === srcRel && !n.inTrash);
        if (!src) { results.push({ path: srcRel, status: "error", error: "Source not found" }); continue; }
        if (destDir === srcRel || destDir.startsWith(srcRel + "/")) { results.push({ path: srcRel, status: "error", error: "Can't put a folder inside itself" }); continue; }
        const fileName = src.name;
        let targetName = fileName;
        const sameDir = (srcRel.includes("/") ? srcRel.slice(0, srcRel.lastIndexOf("/")) : "") === destDir;
        if (sameDir && !isCopy) continue;
        const collision = childrenOneLevel(destDir).find((n) => n.name === fileName && (isCopy || n.id !== src.id));
        if (collision) {
          const action = sameDir ? "keep_both" : decisions[fileName] ?? defaultAction;
          if (action === "skip") { results.push({ path: srcRel, status: "skipped", skipped: true }); continue; }
          if (action === "replace") st.nodes = st.nodes.filter((n) => n.id !== collision.id);
          if (action === "keep_both") targetName = uniqueName(destDir, fileName);
        }
        const targetRel = destDir ? `${destDir}/${targetName}` : targetName;
        if (isCopy) {
          const clone: DemoFileNode = { ...src, id: nextId("file"), relativePath: targetRel, name: targetName };
          st.nodes.push(clone);
        } else {
          src.relativePath = targetRel;
          src.name = targetName;
          renameDescendants(srcRel, targetRel);
        }
        results.push({ path: srcRel, status: "ok", success: true, targetRel, name: targetName });
      }
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: isCopy ? "COPY" : "MOVE", details: { count: sourcePaths.length }, timestamp: new Date().toISOString() });
    });
    const summary = {
      done: results.filter((r) => r.status === "ok").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      failed: results.filter((r) => r.status === "error").length,
      errors: results.filter((r) => r.status === "error").map((r) => ({ path: r.path, error: r.error ?? "" })),
    };
    // Copies run as background jobs on a real server; the demo finishes them at once.
    if (isCopy) return { jobId: nextId("job"), bytesTotal: 0, filesTotal: sourcePaths.length, status: "COMPLETED", summary };
    return { results, summary };
  }

  if (seg[0] === "fs" && seg[1] === "jobs" && seg[2]) {
    if (M("DELETE")) return { cancelled: false };
    return { id: seg[2], kind: "COPY", status: "COMPLETED", progress: 100, error: null, payload: {} };
  }

  if (p === "/fs/rename" && M("POST")) {
    const { sourcePath, newName, action = "ask" } = ctx.body as { sourcePath: string; newName: string; action?: string };
    if (!sourcePath || !newName) throw fail(400, "Invalid parameters");
    const dir = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")) : "";
    let targetName = newName;
    const collision = childrenOneLevel(dir).find((n) => n.name === newName && n.relativePath !== sourcePath);
    if (collision) {
      if (action === "ask") throw fail(409, "An item with that name already exists");
      if (action === "skip") return { path: sourcePath, status: "skipped", skipped: true };
      if (action === "keep_both") targetName = uniqueName(dir, newName);
      if (action === "replace") mutate((st) => { st.nodes = st.nodes.filter((n) => n.id !== collision.id); });
    }
    const targetRel = dir ? `${dir}/${targetName}` : targetName;
    mutate((st) => {
      const node = st.nodes.find((n) => n.relativePath === sourcePath && !n.inTrash);
      if (!node) throw fail(404, "Source not found");
      node.relativePath = targetRel;
      node.name = targetName;
      renameDescendants(sourcePath, targetRel);
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "RENAME", details: { source: sourcePath, dest: targetRel }, timestamp: new Date().toISOString() });
    });
    return { path: sourcePath, status: "ok", success: true, targetRel, name: targetName };
  }

  if (p === "/fs/mkdir" && M("POST")) {
    const { parentPath, name, ifExists = "rename", batchId } = ctx.body as {
      parentPath: string;
      name: string;
      ifExists?: "rename" | "reuse" | "conflict";
      batchId?: string;
    };
    if (!name || typeof parentPath !== "string") throw fail(400, "Invalid parameters");
    const wantedRel = parentPath ? `${parentPath}/${name}` : name;
    const existing = findNode(wantedRel);
    if (ifExists === "reuse" && existing) {
      if (existing.type !== "DIRECTORY") throw fail(409, `"${name}" already exists as a file`);
      return { success: true, path: wantedRel, name, created: false };
    }
    if (ifExists === "conflict" && existing) throw fail(409, `"${name}" already exists`);
    const finalName = ifExists === "reuse" ? name : uniqueName(parentPath, name);
    const targetRel = parentPath ? `${parentPath}/${finalName}` : finalName;
    mutate((st) => {
      st.nodes.push({
        id: nextId("dir"), relativePath: targetRel, name: finalName, type: "DIRECTORY",
        mimeType: null, size: null, modifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        indexedAt: new Date().toISOString(), isVisible: true, sourceVersion: null, browserCompatible: null,
        healthStatus: "HEALTHY", healthError: null, inTrash: false, contentIdentityId: null, contentIdentity: null,
      });
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "MKDIR", details: { path: targetRel }, timestamp: new Date().toISOString() });
    });
    if (batchId) {
      const b = demoBatchArtifacts.get(batchId) ?? { files: [], dirs: [] };
      b.dirs.push(targetRel);
      demoBatchArtifacts.set(batchId, b);
    }
    return { success: true, path: targetRel, name: finalName, created: true };
  }

  if (p === "/fs/trash" && M("GET")) {
    const items = s.trashItems.map((t) => {
      const fileNode = s.nodes.find((n) => n.id === t.fileNodeId);
      let size = fileNode?.size ?? "0";
      if (fileNode?.type === "DIRECTORY") {
        const prefix = `.LoomTrash/${t.trashPath}/`;
        size = String(s.nodes.filter((n) => n.relativePath.startsWith(prefix)).reduce((sum, n) => sum + Number(n.size ?? 0), 0));
      }
      return { ...t, fileNode: fileNode ? { ...fileNode, size } : null };
    });
    return { trashItems: items };
  }

  if (p === "/fs/trash" && M("POST")) {
    const { paths } = ctx.body as { paths: string[] };
    if (!Array.isArray(paths) || paths.length === 0) throw fail(400, "No paths provided");
    const results: unknown[] = [];
    mutate((st) => {
      for (const relativePath of paths) {
        const node = st.nodes.find((n) => n.relativePath === relativePath && !n.inTrash);
        if (!node) { results.push({ path: relativePath, status: "error", error: "Not found" }); continue; }
        const trashFileName = `${nextId("t")}_${node.name}`;
        const newRootRel = `.LoomTrash/${trashFileName}`;
        renameDescendants(relativePath, newRootRel);
        for (const n of st.nodes) {
          if (n.relativePath.startsWith(newRootRel + "/") || n.id === node.id) n.inTrash = true;
        }
        node.relativePath = newRootRel;
        node.inTrash = true;
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 15);
        st.trashItems.push({
          id: nextId("trashitem"), fileNodeId: node.id, originalPath: relativePath,
          trashPath: trashFileName, deletedAt: new Date().toISOString(), expiresAt: expiresAt.toISOString(),
          deletedByUserId: DEMO_OWNER_ID,
        });
        st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "TRASH", details: { path: relativePath }, timestamp: new Date().toISOString() });
        results.push({ path: relativePath, status: "ok", success: true });
      }
    });
    return { results };
  }

  if (p === "/fs/trash" && M("DELETE")) {
    let deletedCount = 0;
    mutate((st) => {
      deletedCount = st.trashItems.length;
      const trashPrefixes = st.trashItems.map((t) => `.LoomTrash/${t.trashPath}`);
      st.nodes = st.nodes.filter((n) => !trashPrefixes.some((pre) => n.relativePath === pre || n.relativePath.startsWith(pre + "/")));
      st.trashItems = [];
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "EMPTY_TRASH", details: { count: deletedCount }, timestamp: new Date().toISOString() });
    });
    return { success: true, deletedCount };
  }

  if (seg[0] === "fs" && seg[1] === "trash" && seg[2] && M("DELETE")) {
    const id = seg[2];
    mutate((st) => {
      const item = st.trashItems.find((t) => t.id === id);
      if (!item) throw fail(404, "Trash item not found");
      const rootRel = `.LoomTrash/${item.trashPath}`;
      st.nodes = st.nodes.filter((n) => n.relativePath !== rootRel && !n.relativePath.startsWith(rootRel + "/"));
      st.trashItems = st.trashItems.filter((t) => t.id !== id);
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "PERMANENT_DELETE", details: { originalPath: item.originalPath }, timestamp: new Date().toISOString() });
    });
    return { success: true };
  }

  if (p === "/fs/restore" && M("POST")) {
    const { fileNodeIds, action = "ask", destDir } = ctx.body as { fileNodeIds: string[]; action?: string; destDir?: string | null };
    if (!Array.isArray(fileNodeIds) || fileNodeIds.length === 0) throw fail(400, "No fileNodeIds provided");
    const results: unknown[] = [];
    mutate((st) => {
      for (const fileNodeId of fileNodeIds) {
        const item = st.trashItems.find((t) => t.fileNodeId === fileNodeId);
        if (!item) { results.push({ id: fileNodeId, path: fileNodeId, status: "error", error: "Trash item not found" }); continue; }
        const name = item.originalPath.split("/").pop()!;
        const dir = destDir != null ? destDir : item.originalPath.split("/").slice(0, -1).join("/");
        let finalName = name;
        const collision = st.nodes.find((n) => n.relativePath === (dir ? `${dir}/${name}` : name) && !n.inTrash);
        if (collision) {
          if (action === "ask") { results.push({ id: fileNodeId, path: item.originalPath, status: "conflict", existing: { name, type: collision.type }, code: 409 }); continue; }
          if (action === "skip") { results.push({ id: fileNodeId, path: item.originalPath, status: "skipped" }); continue; }
          if (action === "replace") st.nodes = st.nodes.filter((n) => n.id !== collision.id);
          if (action === "keep_both") finalName = uniqueName(dir, name);
        }
        const target = dir ? `${dir}/${finalName}` : finalName;
        const rootRel = `.LoomTrash/${item.trashPath}`;
        const node = st.nodes.find((n) => n.id === fileNodeId)!;
        renameDescendants(rootRel, target);
        for (const n of st.nodes) {
          if (n.relativePath === target || n.relativePath.startsWith(target + "/")) n.inTrash = false;
        }
        node.relativePath = target;
        node.name = finalName;
        node.inTrash = false;
        st.trashItems = st.trashItems.filter((t) => t.id !== item.id);
        st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "RESTORE", details: { path: item.originalPath }, timestamp: new Date().toISOString() });
        results.push({ id: fileNodeId, path: item.originalPath, status: "ok", success: true, targetRel: target, name: finalName });
      }
    });
    return { results };
  }

  // ── favorites ──
  if (p === "/favorites" && M("GET") && ctx.search.get("ids") === "1") {
    return { ids: s.favorites.map((f) => f.fileNodeId).filter((id) => s.nodes.some((n) => n.id === id && !n.inTrash)) };
  }
  if (p === "/favorites" && M("GET")) {
    const limit = Math.min(parseInt(ctx.search.get("limit") ?? "100", 10), 500);
    const cursor = ctx.search.get("cursor");
    const favList = s.favorites
      .map((f) => ({ id: f.fileNodeId, createdAt: f.createdAt, fileNode: s.nodes.find((n) => n.id === f.fileNodeId) }))
      .filter((f) => f.fileNode && !f.fileNode.inTrash)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const { page, nextCursor } = paginate(favList as unknown as { id: string }[], limit, cursor);
    return { favorites: page, nextCursor };
  }
  if (p === "/favorites" && M("POST")) {
    const { fileNodeId, favorite } = ctx.body as { fileNodeId: string; favorite?: boolean };
    let favorited = false;
    mutate((st) => {
      const existing = st.favorites.find((f) => f.fileNodeId === fileNodeId);
      if (typeof favorite === "boolean" && favorite === !!existing) {
        favorited = favorite;
      } else if (existing) {
        st.favorites = st.favorites.filter((f) => f.fileNodeId !== fileNodeId);
        favorited = false;
      } else {
        st.favorites.push({ userId: DEMO_OWNER_ID, fileNodeId, createdAt: new Date().toISOString() });
        favorited = true;
      }
    });
    return { favorited };
  }

  // ── search ──
  if (p === "/search" && M("GET")) {
    const q = (ctx.search.get("q") ?? "").trim().toLowerCase();
    if (!q) return { results: [] };
    const folder = ctx.search.get("folder")?.trim();
    const prefix = folder ? `${folder}/` : "";
    const results = visible(s.nodes)
      .filter((n) => n.name.toLowerCase().includes(q) && (!prefix || n.relativePath.startsWith(prefix)))
      .slice(0, Math.min(parseInt(ctx.search.get("limit") ?? "50", 10) || 50, 200));
    return { results };
  }

  // ── scan ──
  if (p === "/scan" && M("GET")) {
    const effective = demoHardwareProfile === "auto" ? "balanced" : demoHardwareProfile;
    return {
      jobs: s.scanJobs.slice(0, 10),
      scannerStatus: demoScannerPaused ? "paused" : s.scannerStatus,
      scannerOnline: true,
      processing: { pending: 0, running: 0, failedLast24h: 0 },
      hardware: {
        cpuCount: 4,
        ramMb: 8192,
        detectedTier: "medium",
        selectedProfile: demoHardwareProfile,
        effectiveProfile: effective,
        envPinned: false,
        limits: {
          workerConcurrency: effective === "eco" ? 1 : effective === "balanced" ? 2 : 3,
          sharpThreads: effective === "eco" ? 1 : 2,
          ffmpegThreads: effective === "eco" ? 1 : 2,
          maxTranscodes: effective === "eco" ? 1 : 2,
          uploadSettleMs: 5000,
        },
      },
      uploadActivity: { activeUploads: 0, pausedByUser: demoScannerPaused, forced: false, waitingForUploads: false },
    };
  }
  if (p === "/scan" && M("POST")) {
    const action = typeof ctx.body.action === "string" ? ctx.body.action : "rescan";
    if (action === "set_profile") {
      const next = ctx.body.profile;
      if (next === "auto" || next === "eco" || next === "balanced" || next === "fast") demoHardwareProfile = next;
      return route("GET", "/api/scan", { body: {}, search: new URLSearchParams() });
    }
    if (action === "pause_processing") { demoScannerPaused = true; return { success: true, paused: true }; }
    if (action === "resume_processing" || action === "process_now") { demoScannerPaused = false; return { success: true, paused: false }; }
    const totalFiles = visible(s.nodes).filter((n) => n.type === "FILE").length;
    const job = { id: nextId("scan"), type: "FULL_RESCAN" as const, status: "RUNNING" as const, requestedAt: new Date().toISOString(), startedAt: new Date().toISOString(), completedAt: null, error: null, processedFiles: 0, totalFiles };
    mutate((st) => { st.scanJobs.unshift(job); st.scannerStatus = "scanning"; });
    // Fabricate a realistic-looking scan: ScanPanel polls every 3s while a
    // job is RUNNING and renders processedFiles/totalFiles as a progress
    // bar, so climb in irregular steps over ~3.5s rather than jumping
    // straight from 0 to done — then complete reporting "0 new files",
    // since this is a static fabricated library and nothing is ever
    // actually found.
    const ticks = 8 + Math.floor(Math.random() * 4);
    let tick = 0;
    const stepMs = 300 + Math.random() * 150;
    const step = () => {
      tick += 1;
      mutate((st) => {
        const j = st.scanJobs.find((x) => x.id === job.id);
        if (!j || j.status !== "RUNNING") return; // cancelled/deleted — stop advancing
        if (tick >= ticks) {
          j.status = "COMPLETED";
          j.completedAt = new Date().toISOString();
          j.processedFiles = totalFiles;
          st.scannerStatus = "idle";
        } else {
          j.processedFiles = Math.min(totalFiles, Math.round((totalFiles * tick) / ticks));
        }
      });
      if (tick < ticks) {
        const j = getState().scanJobs.find((x) => x.id === job.id);
        if (j && j.status === "RUNNING") setTimeout(step, stepMs);
      }
    };
    setTimeout(step, stepMs);
    return { job };
  }
  if (p === "/scan" && M("DELETE")) {
    const id = ctx.search.get("id");
    mutate((st) => {
      if (!id) { st.scanJobs = st.scanJobs.filter((j) => !["COMPLETED", "FAILED", "CANCELLED"].includes(j.status)); return; }
      const job = st.scanJobs.find((j) => j.id === id);
      if (!job) return;
      if (job.status === "RUNNING" || job.status === "PENDING") job.status = "CANCELLED";
      else st.scanJobs = st.scanJobs.filter((j) => j.id !== id);
    });
    return { success: true };
  }

  // ── audit ──
  if (p === "/audit" && M("GET")) {
    return { logs: s.auditLogs.slice(0, 20).map(auditWithUser) };
  }
  if (p === "/audit" && M("DELETE")) {
    const id = ctx.search.get("id");
    mutate((st) => { st.auditLogs = id ? st.auditLogs.filter((l) => l.id !== id) : []; });
    return { success: true };
  }

  // ── acl ──
  if (p === "/acl" && M("GET")) {
    const userId = ctx.search.get("userId");
    const rules = (userId ? s.aclRules.filter((r) => r.userId === userId) : s.aclRules).map((r) => ({
      ...r,
      user: s.users.find((u) => u.id === r.userId),
    }));
    return { rules };
  }
  if (p === "/acl" && M("POST")) {
    const { userId, path: aclPath, allow } = ctx.body as { userId: string; path: string; allow: boolean };
    if (!userId || !aclPath || typeof allow !== "boolean") throw fail(400, "userId, path, and allow are required");
    let rule: DemoAclRule;
    mutate((st) => {
      const existing = st.aclRules.find((r) => r.userId === userId && r.path === aclPath);
      if (existing) { existing.allow = allow; rule = existing; }
      else { rule = { id: nextId("acl"), userId, path: aclPath, allow }; st.aclRules.push(rule); }
    });
    return { rule: rule! };
  }
  if (p === "/acl" && M("DELETE")) {
    const { id } = ctx.body as { id: string };
    mutate((st) => { st.aclRules = st.aclRules.filter((r) => r.id !== id); });
    return { success: true };
  }

  // ── users ──
  if (p === "/users" && M("GET")) {
    return { users: s.users.map(({ id, name, email, role, createdAt }) => ({ id, name, email, role, createdAt })) };
  }
  if (p === "/users" && M("POST")) {
    const { name, email, role } = ctx.body as { name: string; email: string; password?: string; role?: string };
    if (!name || !email) throw fail(400, "name, email, and password are required");
    if (s.users.some((u) => u.email === email)) throw fail(409, "Email already in use");
    let user: DemoUser;
    mutate((st) => {
      user = { id: nextId("user"), name, email, role: role === "OWNER" ? "OWNER" : "FAMILY", createdAt: new Date().toISOString() };
      st.users.push(user);
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "USER_CREATED", details: { targetEmail: email }, timestamp: new Date().toISOString() });
    });
    return { user: user! };
  }
  if (seg[0] === "users" && seg[1] && M("PATCH")) {
    const id = seg[1];
    const { name, role } = ctx.body as { name?: string; role?: string };
    let user: DemoUser | undefined;
    mutate((st) => {
      user = st.users.find((u) => u.id === id);
      if (!user) throw fail(404, "Not found");
      if (name) user.name = name;
      if (role) user.role = role === "OWNER" ? "OWNER" : "FAMILY";
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "USER_UPDATED", details: { targetId: id }, timestamp: new Date().toISOString() });
    });
    return { user: user! };
  }
  if (seg[0] === "users" && seg[1] && M("DELETE")) {
    const id = seg[1];
    if (id === DEMO_OWNER_ID) throw fail(400, "Cannot delete your own account");
    mutate((st) => {
      st.users = st.users.filter((u) => u.id !== id);
      st.aclRules = st.aclRules.filter((r) => r.userId !== id);
      st.auditLogs.unshift({ id: nextId("audit"), userId: DEMO_OWNER_ID, action: "USER_DELETED", details: { targetId: id }, timestamp: new Date().toISOString() });
    });
    return { success: true };
  }

  // ── notifications ──
  if (p === "/notifications" && M("GET")) {
    const unreadOnly = ctx.search.get("unread") === "true";
    const list = s.notifications.filter((n) => !unreadOnly || !n.read).slice(0, 50);
    return list; // real route returns a bare array
  }
  if (p === "/notifications/dismiss" && M("POST")) {
    const { notificationId, dismissAll } = ctx.body as { notificationId?: string; dismissAll?: boolean };
    mutate((st) => {
      if (dismissAll) st.notifications.forEach((n) => { n.read = true; });
      else if (notificationId) {
        const n = st.notifications.find((x: DemoNotification) => x.id === notificationId);
        if (n) n.read = true;
      }
    });
    return { success: true };
  }

  // ── video-cache / thumbnail-cache ──
  if (p === "/video-cache" && M("GET")) return s.videoCacheStats;
  if (p === "/video-cache" && M("DELETE")) {
    mutate((st) => { st.videoCacheStats = { ...st.videoCacheStats, usedBytes: 0, cachedVideos: 0 }; });
    return { success: true };
  }
  if (p === "/thumbnail-cache" && M("GET")) return s.thumbCacheStats;
  if (p === "/thumbnail-cache" && M("DELETE")) {
    mutate((st) => { st.thumbCacheStats = { thumbCount: 0, previewCount: 0, physicalFiles: 0 }; });
    return { success: true };
  }

  // ── sharing (needs a real server; the demo reports it as off) ──
  if (p === "/shares" && M("GET")) return { enabled: false, canViewAll: true, links: [] };
  if (p === "/settings/sharing" && M("GET")) return { enabled: false };
  if ((p === "/settings/sharing" && M("PUT")) || (p === "/shares" && M("POST"))) {
    throw fail(400, "Share links need a real Loom server — they aren't available in the demo.");
  }

  // ── devices (the Loom apps; pairing itself needs a real server) ──
  if (p === "/devices" && M("GET")) return { devices: demoDevices, sessions: demoSessions };
  if (seg[0] === "devices" && seg[1] === "sessions" && seg[2] && M("DELETE")) {
    const idx = demoSessions.findIndex((x) => x.id === seg[2]);
    if (idx === -1) throw fail(404, "Session not found");
    demoSessions.splice(idx, 1);
    return { success: true };
  }
  if (seg[0] === "devices" && seg[1] && seg[1] !== "codes" && seg[1] !== "pair" && seg[1] !== "me" && seg[1] !== "web-login" && seg[1] !== "login" && seg[1] !== "link") {
    const d = demoDevices.find((x) => x.id === seg[1]);
    if (!d) throw fail(404, "Device not found");
    if (M("PATCH")) {
      d.name = String(ctx.body.name ?? d.name).trim().slice(0, 80) || d.name;
      return { device: d };
    }
    if (M("DELETE")) {
      demoDevices.splice(demoDevices.indexOf(d), 1);
      return { success: true };
    }
  }
  if (p === "/devices/codes" && M("POST")) {
    const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const c = Array.from({ length: 12 }, () => A[Math.floor(Math.random() * A.length)]).join("");
    return { code: `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  }
  if (seg[0] === "devices") throw fail(400, "Pairing an app needs a real Loom server — it isn't available in the demo.");
  if (p === "/client/info" && M("GET")) {
    return {
      product: "loom",
      version: "demo",
      apiVersion: 1,
      instanceId: "demo",
      publicUrl: null,
      capabilities: ["devices.v1", "devices.login.v1", "mkdir.ifExists.v1", "upload.wipe.v1", "network.speedtest.v1"],
      upload: { chunkSize: DEMO_CHUNK_SIZE },
      user: null,
      deviceId: null,
      lanConfigured: false,
      lan: null,
    };
  }
  if (p === "/network/ping" && M("GET")) {
    return { ok: true, viaLan: false, clientIp: "192.168.1.20", serverVersion: "demo", ts: Date.now() };
  }
  if (p === "/network/speedtest" && M("POST")) {
    return { ok: true, viaLan: false, bytes: 4 * 1024 * 1024, durationMs: 42, mbps: 800 };
  }

  // ── folder sizes / storage / text files (added with the v2 UI) ──
  if (p === "/files/folder-sizes" && M("GET")) {
    const base = ctx.search.get("path") ?? "";
    const prefix = base ? `${base}/` : "";
    const sizes: Record<string, { size: string; files: number }> = {};
    for (const n of visible(s.nodes)) {
      if (n.type !== "FILE" || !n.relativePath.startsWith(prefix)) continue;
      const rest = n.relativePath.slice(prefix.length);
      if (!rest.includes("/")) continue;
      const child = rest.split("/")[0];
      const cur = sizes[child] ?? { size: "0", files: 0 };
      sizes[child] = { size: String(Number(cur.size) + Number(n.size ?? 0)), files: cur.files + 1 };
    }
    return { path: base, sizes };
  }
  if (p === "/storage" && M("GET")) {
    const total = 2 * 1024 ** 4;
    const used = visible(s.nodes).reduce((a, n) => a + Number(n.size ?? 0), 0) + 640 * 1024 ** 3;
    const cats: Record<string, { bytes: string; files: number }> = {};
    for (const n of visible(s.nodes)) {
      if (n.type !== "FILE") continue;
      const m = n.mimeType ?? "";
      const c = m.startsWith("image/") ? "image" : m.startsWith("video/") ? "video" : m.startsWith("audio/") ? "audio" : /pdf|text|document|sheet|presentation/.test(m) ? "document" : "other";
      cats[c] = { bytes: String(Number(cats[c]?.bytes ?? 0) + Number(n.size ?? 0)), files: (cats[c]?.files ?? 0) + 1 };
    }
    return { media: { total, used, free: total - used }, cache: { total: 512 * 1024 ** 3, used: 38 * 1024 ** 3, free: 474 * 1024 ** 3 }, breakdown: cats, trashBytes: "0" };
  }
  if (p === "/files/content" && M("GET")) {
    const node = findNode(ctx.search.get("path") ?? "");
    if (!node) throw fail(404, "Not found");
    const text = demoTextContent.get(node.relativePath) ?? `# ${node.name}\n\nThis is the Loom demo. Nothing you type here is saved anywhere but your browser tab.\n`;
    return { content: text, version: node.sourceVersion ?? "demo", size: text.length, editable: true };
  }
  if (p === "/files/content" && M("PUT")) {
    const rel = String(ctx.body.path ?? "");
    demoTextContent.set(rel, String(ctx.body.content ?? ""));
    return { success: true, version: `demo-${Date.now()}`, size: String(ctx.body.content ?? "").length };
  }
  if (p === "/files/content" && M("POST")) {
    const parent = String(ctx.body.parentPath ?? "");
    const name = uniqueName(parent, String(ctx.body.name ?? "Untitled.md"));
    const rel = parent ? `${parent}/${name}` : name;
    const id = nextId("file");
    mutate((st) => {
      st.nodes.push({
        id, relativePath: rel, name, type: "FILE", mimeType: name.endsWith(".md") ? "text/markdown" : "text/plain", size: "0",
        modifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), indexedAt: new Date().toISOString(),
        isVisible: true, sourceVersion: `0-${Date.now()}`, browserCompatible: null, healthStatus: "HEALTHY", healthError: null,
        inTrash: false, contentIdentityId: null, contentIdentity: null,
      });
    });
    demoTextContent.set(rel, "");
    return { path: rel, name, id };
  }

  // ── chunked upload sessions (bytes are "sent" by the XHR shim in mockUpload.ts) ──
  if (p === "/upload/wipe" && M("POST")) {
    const batchId = typeof ctx.body.batchId === "string" ? ctx.body.batchId : "";
    const sessionIds = Array.isArray(ctx.body.sessionIds) ? new Set(ctx.body.sessionIds.map(String)) : new Set<string>();
    for (const id of sessionIds) demoUploadSessions.delete(id);
    const art = batchId ? demoBatchArtifacts.get(batchId) : undefined;
    let deletedFiles = 0;
    let deletedDirs = 0;
    if (art) {
      mutate((st) => {
        const gone = new Set([...art.files, ...art.dirs]);
        const before = st.nodes.length;
        st.nodes = st.nodes.filter((n) => !gone.has(n.relativePath));
        deletedFiles = art.files.length;
        deletedDirs = art.dirs.length;
        if (before !== st.nodes.length) deletedFiles = Math.max(deletedFiles, 0);
      });
      demoBatchArtifacts.delete(batchId);
    }
    return { success: true, cancelledSessions: sessionIds.size, deletedFiles, deletedDirs };
  }
  if (p === "/upload/sessions" && M("POST")) {
    const size = Number(ctx.body.size ?? 0);
    const relativePath = String(ctx.body.relativePath ?? "file");
    const destDir = String(ctx.body.destDir ?? "");
    const batchId = typeof ctx.body.batchId === "string" ? ctx.body.batchId : null;
    const id = nextId("upload").replace(/[^a-z0-9]/gi, "");
    demoUploadSessions.set(id, { id, destDir, relativePath, size, received: 0, mimeType: String(ctx.body.mimeType ?? "") });
    if (batchId) {
      const b = demoBatchArtifacts.get(batchId) ?? { files: [], dirs: [] };
      const full = destDir ? `${destDir}/${relativePath}` : relativePath;
      b.files.push(full);
      demoBatchArtifacts.set(batchId, b);
    }
    return { id, destDir, relativePath, size, received: 0, chunkSize: DEMO_CHUNK_SIZE };
  }
  if (p === "/upload/sessions" && M("DELETE")) {
    const removed = demoUploadSessions.size;
    demoUploadSessions.clear();
    return { removed, bytes: 0 };
  }
  if (p === "/upload/sessions" && M("GET")) {
    return { sessions: [...demoUploadSessions.values()].map((u) => ({ ...u, chunkSize: DEMO_CHUNK_SIZE })) };
  }
  if (seg[0] === "upload" && seg[1] === "sessions" && seg[2]) {
    const sess = demoUploadSessions.get(seg[2]);
    if (!sess) throw fail(404, "Upload not found or expired");
    if (M("GET")) return { ...sess, chunkSize: DEMO_CHUNK_SIZE };
    if (M("DELETE")) {
      demoUploadSessions.delete(seg[2]);
      return { success: true };
    }
  }

  // ── Loom 3.0.0: User Categories, Google Drive & LoomVault Backups (demo stubs) ──
  if (p === "/user-categories" && M("GET")) {
    return {
      categories: [
        { id: "cat_family", name: "Family", slug: "family", color: "slate", description: "Default household category", isSystem: true, defaultCanWrite: true, defaultCanDelete: true, defaultCanShare: true, defaultCanAccessGD: false, defaultCanAddGD: false, userCount: 2 },
        { id: "cat_friends", name: "Friends", slug: "friends", color: "emerald", description: "Friends with curated access", isSystem: false, defaultCanWrite: false, defaultCanDelete: false, defaultCanShare: false, defaultCanAccessGD: false, defaultCanAddGD: false, userCount: 0 },
        { id: "cat_work", name: "Work", slug: "work", color: "indigo", description: "Work collaborators", isSystem: false, defaultCanWrite: true, defaultCanDelete: false, defaultCanShare: false, defaultCanAccessGD: false, defaultCanAddGD: false, userCount: 0 },
      ],
    };
  }
  if (p === "/user-categories" && M("POST")) {
    return { category: { id: nextId("cat"), name: String(ctx.body.name ?? "Custom"), slug: "custom", color: String(ctx.body.color ?? "emerald"), isSystem: false, userCount: 0 } };
  }
  if (seg[0] === "user-categories" && seg[1] && (M("PATCH") || M("DELETE"))) {
    return { success: true };
  }
  if (p === "/gdrive/status" && M("GET")) {
    return {
      configured: true,
      enabled: true,
      isOwner: true,
      canAccess: true,
      canAdd: true,
      accessibleCount: 2,
      redirectUri: "https://loomdemo.kaveeshkrishna.in/api/gdrive/oauth/callback",
      accounts: [
        { id: "demo_gd_1", label: "Personal Gmail (Demo)", color: "sky", status: "CONNECTED", canUpload: true, canTransfer: true, scoped: false },
        { id: "demo_gd_2", label: "Backup Archive 1 (Demo)", color: "emerald", status: "CONNECTED", canUpload: true, canTransfer: true, scoped: false },
      ],
    };
  }
  if (p === "/gdrive/settings" && M("GET")) {
    return {
      enabled: true,
      redirectUri: "https://loomdemo.kaveeshkrishna.in/api/gdrive/oauth/callback",
      hasDedicatedEncryptionKey: true,
      oauthClients: [{ id: "demo_client", name: "Demo OAuth App", clientId: "demo-client.apps.googleusercontent.com", isDefault: true, source: "db", accountCount: 2 }],
    };
  }
  if (p === "/gdrive/settings" && M("PUT")) return { enabled: Boolean(ctx.body.enabled) };
  if (p === "/gdrive/accounts" && M("GET")) {
    return {
      accounts: [
        { id: "demo_gd_1", label: "Personal Gmail (Demo)", color: "sky", email: "demo.personal@example.com", scopeMode: "FULL", status: "CONNECTED", lastError: null, quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(6 * 1024 ** 3), addedByName: "Demo Owner", sharedCount: 0, backupPoolCount: 1, scopedFolder: null, permissions: { isOwner: true, isCreator: false, canView: true, canDownload: true, canUpload: true, canEdit: true, canDelete: true, canTransfer: true, canManage: true, canShare: true } },
        { id: "demo_gd_2", label: "Backup Archive 1 (Demo)", color: "emerald", email: "demo.archive1@example.com", scopeMode: "FULL", status: "CONNECTED", lastError: null, quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(8 * 1024 ** 3), addedByName: "Demo Owner", sharedCount: 0, backupPoolCount: 1, scopedFolder: null, permissions: { isOwner: true, isCreator: false, canView: true, canDownload: true, canUpload: true, canEdit: true, canDelete: true, canTransfer: true, canManage: true, canShare: true } },
      ],
    };
  }
  if (p === "/gdrive/search" && M("GET")) return { results: [], errors: [] };
  if (seg[0] === "gdrive" && seg[1] === "accounts" && seg[2] && seg[3] === "files" && M("GET") && !seg[4]) {
    return { items: [], breadcrumbs: [{ id: "root", name: "My Drive (Demo)" }], nextPageToken: null, currentFolderId: "root" };
  }
  if (seg[0] === "gdrive" && seg[1] === "accounts" && seg[2] && seg[3] === "permissions" && M("GET")) {
    return { grants: [], eligibleUsers: [], canShareWithAnyUser: true };
  }
  if (p === "/backups/health" && M("GET")) {
    return {
      summary: {
        connectedAccounts: 2, pooledAccounts: 2, snapshotCount: 3, activeRuns: 0, needsReauthCount: 0, inactivityRiskCount: 0,
        healthyStripes: 12, degradedStripes: 0, unrecoverableStripes: 0,
        totalLimitBytes: String(30 * 1024 ** 3), totalUsedOtherBytes: String(6 * 1024 ** 3),
        totalBackupUsedBytes: String(8 * 1024 ** 3), totalReservedBytes: String(6 * 1024 ** 3), totalAvailableBackupBytes: String(10 * 1024 ** 3),
      },
    };
  }
  if (p === "/backups/repos" && M("GET")) {
    return {
      repos: [
        {
          id: "demo_repo_1",
          name: "Primary Vault",
          description: "Unified encrypted backup vault across demo Google Drives.",
          redundancyMode: "MIRROR_2X",
          dataShards: 1,
          parityShards: 1,
          placementStrategy: "WEIGHTED_HEADROOM",
          compressionCodec: "zstd",
          encryptionEnabled: true,
          encryptionKeyMode: "SERVER_MANAGED_WRAPPED",
          poolMembers: [
            {
              id: "demo_pm_1",
              driveAccountId: "demo_gd_1",
              state: "ACTIVE",
              keepFreeBytes: String(3 * 1024 ** 3),
              maxBackupBytes: null,
              maxBackupPercent: 75,
              usedByBackupBytes: String(4 * 1024 ** 3),
              driveAccount: { id: "demo_gd_1", label: "Personal Gmail (Demo)", color: "sky", email: "demo.personal@example.com", status: "CONNECTED", quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(6 * 1024 ** 3) },
            },
            {
              id: "demo_pm_2",
              driveAccountId: "demo_gd_2",
              state: "ACTIVE",
              keepFreeBytes: String(3 * 1024 ** 3),
              maxBackupBytes: null,
              maxBackupPercent: 75,
              usedByBackupBytes: String(4 * 1024 ** 3),
              driveAccount: { id: "demo_gd_2", label: "Backup Archive 1 (Demo)", color: "emerald", email: "demo.archive1@example.com", status: "CONNECTED", quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(8 * 1024 ** 3) },
            },
          ],
          _count: { snapshots: 3, policies: 2, packs: 12, stripes: 6 },
        },
      ],
    };
  }
  if (p === "/backups/policies" && M("GET")) {
    return {
      policies: [
        {
          id: "demo_pol_1", repositoryId: "demo_repo_1", name: "Nightly Photos", scopeMode: "SELECTED_FOLDERS",
          includePaths: ["Photos"], excludePatterns: [".LoomTrash/**"], scheduleMode: "CRON", intervalHours: null,
          cronExpr: "0 3 * * *", bandwidthLimitMbps: null, retainLast: 3, retainDaily: 7, retainWeekly: 4,
          retainMonthly: 6, retainYearly: 2, autoPruneAfterBackup: true, priority: 5, enabled: true,
          nextRunAt: new Date(Date.now() + 86_400_000).toISOString(), lastRunAt: new Date(Date.now() - 3600_000).toISOString(),
          repository: { id: "demo_repo_1", name: "Primary Vault" },
        },
        {
          id: "demo_pol_2", repositoryId: "demo_repo_1", name: "Important Docs", scopeMode: "SELECTED_FOLDERS",
          includePaths: ["Documents"], excludePatterns: [".LoomTrash/**"], scheduleMode: "INTERVAL", intervalHours: 12,
          cronExpr: null, bandwidthLimitMbps: null, retainLast: 5, retainDaily: 7, retainWeekly: 4,
          retainMonthly: 6, retainYearly: 2, autoPruneAfterBackup: true, priority: 10, enabled: true,
          nextRunAt: new Date(Date.now() + 43_200_000).toISOString(), lastRunAt: new Date(Date.now() - 7200_000).toISOString(),
          repository: { id: "demo_repo_1", name: "Primary Vault" },
        },
      ],
    };
  }
  if (p === "/backups/policies" && M("POST")) {
    return { policy: { id: nextId("pol"), ...ctx.body, repository: { id: "demo_repo_1", name: "Primary Vault" } } };
  }
  if (p === "/backups/snapshots" && M("GET")) {
    return {
      snapshots: [
        {
          id: "demo_snap_1", repositoryId: "demo_repo_1", status: "COMPLETE", isLocked: true, fileCount: 412,
          rawBytes: String(3.2 * 1024 ** 3), dedupedBytes: String(2.8 * 1024 ** 3), compressedBytes: String(2.5 * 1024 ** 3),
          uploadedBytes: String(2.5 * 1024 ** 3), addedCount: 12, modifiedCount: 3, unchangedCount: 397, deletedCount: 0,
          createdAt: new Date(Date.now() - 3600_000).toISOString(),
          policy: { id: "demo_pol_1", name: "Nightly Photos" }, repository: { id: "demo_repo_1", name: "Primary Vault" },
        },
        {
          id: "demo_snap_2", repositoryId: "demo_repo_1", status: "COMPLETE", isLocked: false, fileCount: 84,
          rawBytes: String(180 * 1024 ** 2), dedupedBytes: String(150 * 1024 ** 2), compressedBytes: String(92 * 1024 ** 2),
          uploadedBytes: String(92 * 1024 ** 2), addedCount: 4, modifiedCount: 1, unchangedCount: 79, deletedCount: 0,
          durationMs: 18_400,
          createdAt: new Date(Date.now() - 7200_000).toISOString(),
          policy: { id: "demo_pol_2", name: "Important Docs" }, repository: { id: "demo_repo_1", name: "Primary Vault" },
        },
      ],
    };
  }
  if (p === "/fs/jobs" && M("GET")) {
    return { jobs: [] };
  }
  if (p === "/network/speedtest" && M("GET")) {
    return { ok: true, downloadMbps: 420, latencyMs: 14 };
  }
  if (seg[0] === "backups" && seg[1] === "snapshots" && seg[2] && seg[3] === "files" && M("GET")) {
    return {
      entries: [
        { id: "e1", relativePath: "Photos/Summer", name: "Summer", type: "DIRECTORY", size: "0", changeKind: "UNCHANGED" },
        { id: "e2", relativePath: "Photos/cover.jpg", name: "cover.jpg", type: "FILE", size: String(2_400_000), changeKind: "ADDED" },
      ],
      parentPath: "",
      rootPaths: ["Photos"],
      total: 2,
      offset: 0,
      limit: 150,
    };
  }
  if (seg[0] === "backups" && seg[1] === "snapshots" && seg[2] && seg[3] === "download" && M("POST")) {
    return { ok: true, fileCount: 2, totalBytes: String(2_400_000) };
  }
  if (p === "/backups/restore" && M("POST")) {
    return { runId: nextId("run"), target: String(ctx.body.target ?? "SSD") };
  }
  if (seg[0] === "backups" && seg[1] === "snapshots" && seg[2] && M("DELETE")) {
    const gc = ctx.search.get("gc") === "1" || ctx.body.deleteDriveData === true;
    return { success: true, gcQueued: gc, gcWaitingBehindActive: false, gcRunId: gc ? nextId("run") : null };
  }
  if (p === "/backups/runs" && M("GET")) {
    return {
      runs: [
        {
          id: "demo_run_1", kind: "BACKUP", status: "COMPLETED", progress: 100, error: null,
          durationMs: 43_200, activeMs: 43_200,
          stats: { fileCount: 412, uploadedBytes: String(2.5 * 1024 ** 3), durationMs: 43_200 },
          createdAt: new Date(Date.now() - 3600_000).toISOString(),
          policy: { id: "demo_pol_1", name: "Nightly Photos" }, repository: { name: "Primary Vault" },
        },
      ],
    };
  }
  if (p === "/backups/maintenance" && M("POST")) return { run: { id: nextId("run"), kind: String(ctx.body.kind ?? "VERIFY"), status: "COMPLETED" } };
  if (p === "/storage/mount-status" && M("GET")) {
    return {
      mediaRoot: "/media",
      mounted: true,
      mediaMountWarning: false,
      warningReason: null,
      entryCount: 10,
      indexedFileCount: visible(s.nodes).length,
      maintenanceMode: false,
      deviceId: "demo-dev",
      deviceChanged: false,
      activeWriters: { uploads: 0, copyJobs: 0, driveTransfers: 0, backupRuns: 0, scannerJobs: 0, total: 0 },
      safeToUnmount: false,
    };
  }
  if (p === "/storage/maintenance" && M("POST")) {
    return {
      mediaRoot: "/media", mounted: true, mediaMountWarning: false, warningReason: null,
      entryCount: 10, indexedFileCount: visible(s.nodes).length, maintenanceMode: Boolean(ctx.body.enabled),
      deviceId: "demo-dev", deviceChanged: false,
      activeWriters: { uploads: 0, copyJobs: 0, driveTransfers: 0, backupRuns: 0, scannerJobs: 0, total: 0 },
      safeToUnmount: Boolean(ctx.body.enabled),
    };
  }
  if (p === "/gdrive/hygiene" && M("GET")) return { cacheBytes: "0", sessionCount: 0, sessions: [] };
  if (p === "/gdrive/hygiene" && M("DELETE")) return { aborted: 0, clearedCache: true };
  if (p === "/backups/topology" && M("GET")) {
    return {
      folders: [
        { path: "Photos", name: "Photos", fileCount: 412, rawBytes: String(3.2 * 1024 ** 3), coverage: "COVERED", policyIds: ["demo_pol_1"] },
        { path: "Documents", name: "Documents", fileCount: 84, rawBytes: String(180 * 1024 ** 2), coverage: "COVERED", policyIds: ["demo_pol_2"] },
        { path: "Downloads", name: "Downloads", fileCount: 29, rawBytes: String(920 * 1024 ** 2), coverage: "UNPROTECTED", policyIds: [] },
      ],
      policies: [
        { id: "demo_pol_1", name: "Nightly Photos", repositoryId: "demo_repo_1", scopeMode: "SELECTED_FOLDERS", scheduleMode: "CRON", priority: 5, enabled: true, autoPruneAfterBackup: true, active: false, lastSnapshotStatus: "COMPLETE", lastSnapshotBytes: String(3.2 * 1024 ** 3), lastSnapshotAt: new Date().toISOString() },
        { id: "demo_pol_2", name: "Important Docs", repositoryId: "demo_repo_1", scopeMode: "SELECTED_FOLDERS", scheduleMode: "INTERVAL", priority: 10, enabled: true, autoPruneAfterBackup: true, active: false, lastSnapshotStatus: "COMPLETE", lastSnapshotBytes: String(180 * 1024 ** 2), lastSnapshotAt: new Date().toISOString() },
      ],
      repos: [
        {
          id: "demo_repo_1",
          name: "Primary Vault",
          redundancyMode: "MIRROR_2X",
          dataShards: 1,
          parityShards: 1,
          encryptionEnabled: true,
          encryptionKeyMode: "SERVER_MANAGED_WRAPPED",
          compressionCodec: "zstd",
          snapshotCount: 3,
          packCount: 12,
          degradedStripes: 0,
          active: false,
          pool: [
            { driveAccountId: "demo_gd_1", state: "ACTIVE", usedByBackupBytes: String(4 * 1024 ** 3), keepFreeBytes: String(3 * 1024 ** 3), maxBackupPercent: 75, packCount: 6 },
            { driveAccountId: "demo_gd_2", state: "ACTIVE", usedByBackupBytes: String(4 * 1024 ** 3), keepFreeBytes: String(3 * 1024 ** 3), maxBackupPercent: 75, packCount: 6 },
          ],
        },
      ],
      drives: [
        { id: "demo_gd_1", label: "Personal Gmail (Demo)", email: "demo.personal@example.com", avatarUrl: null, color: "sky", status: "CONNECTED", quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(6 * 1024 ** 3), globalBackupUsedBytes: String(4 * 1024 ** 3), active: false },
        { id: "demo_gd_2", label: "Backup Archive 1 (Demo)", email: "demo.archive1@example.com", avatarUrl: null, color: "emerald", status: "CONNECTED", quotaLimitBytes: String(15 * 1024 ** 3), quotaUsedBytes: String(8 * 1024 ** 3), globalBackupUsedBytes: String(4 * 1024 ** 3), active: false },
      ],
      activeRuns: [],
    };
  }
  if (p === "/gdrive/oauth/status" && M("GET")) return { status: "pending" };
  if (p === "/backups/preview" && M("GET")) {
    return { source: "postgres", fileCount: 120, estimatedRawBytes: String(512 * 1024 * 1024), previousSnapshotBytes: String(480 * 1024 * 1024), estimatedDeltaBytes: String(32 * 1024 * 1024) };
  }
  if (p === "/backups/preview" && M("POST")) {
    return { mediaMountWarning: false, warningReason: null, fileCount: 120, dirCount: 8, totalRawBytes: String(512 * 1024 * 1024), missingPaths: [], truncated: false };
  }
  if (seg[0] === "backups" && seg[1] === "snapshots" && seg[2] && M("PATCH")) return { snapshot: { id: seg[2], isLocked: Boolean(ctx.body.isLocked) } };

  throw fail(404, `Demo: no mock handler for ${method} ${path}`);
}
