/**
 * zip.ts — stream files and folders as a ZIP without temp files.
 *
 * Security & abuse controls:
 *  - Loom NEVER extracts uploaded archives anywhere.
 *  - Walks the real filesystem, refuses symlinks via `lstat`, skips Loom's
 *    internal/temp folders, and calls `allow(rel, isDir)` on every entry.
 *  - Enforces per-user & global active ZIP concurrency, max entry count, max
 *    uncompressed stream size, request-abort cleanup, and store-only mode past
 *    a compression budget so a rogue user cannot burn server CPU/FD limits.
 *  - archiver switches to ZIP64 automatically for archives over 4 GB.
 */
import archiver from "archiver";
import fs from "fs/promises";
import { createReadStream } from "fs";
import path from "path";
import { Readable, PassThrough } from "stream";
import { MEDIA_ROOT } from "./path-security";
import { INTERNAL_NAMES } from "./fs-guard";
import { isLoomTempName } from "./fs-journal";
import { contentDisposition } from "./send-file";
import { HttpError } from "./http-errors";

const STORE_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|m4v|mov|mkv|webm|avi|mp3|m4a|aac|flac|ogg|opus|zip|rar|7z|gz|bz2|xz|zst|pdf|docx|xlsx|pptx)$/i;

const envNum = (name: string, def: number, min: number, max: number) =>
  Math.max(min, Math.min(max, parseInt(process.env[name] ?? "", 10) || def));

const MAX_ZIP_PER_USER = envNum("LOOM_MAX_ZIP_PER_USER", 2, 1, 10);
const MAX_ZIP_GLOBAL = envNum("LOOM_MAX_ZIP_GLOBAL", 6, 2, 32);
const MAX_ZIP_ENTRIES = envNum("LOOM_MAX_ZIP_ENTRIES", 50_000, 100, 500_000);
const MAX_ZIP_BYTES = (() => {
  const gb = parseFloat(process.env.LOOM_MAX_ZIP_GB ?? "50");
  return Number.isFinite(gb) && gb > 0 ? Math.floor(gb * 1024 ** 3) : 50 * 1024 ** 3;
})();
const DEFLATE_BUDGET_BYTES = 256 * 1024 * 1024;

const g = globalThis as unknown as { __loomActiveZips?: Map<string, number> };
const activeZips = (g.__loomActiveZips ??= new Map<string, number>());

function bumpZip(key: string, delta: number) {
  const n = (activeZips.get(key) ?? 0) + delta;
  if (n <= 0) activeZips.delete(key);
  else activeZips.set(key, n);
}

export interface ZipRoot {
  /** Path relative to /media */
  rel: string;
  /** Name of this item inside the archive */
  nameInZip: string;
}

export interface ZipOptions {
  /** Rate/concurrency slot key (userId or visitor IP). */
  ownerKey?: string;
  /** Cancel archival immediately if the client closes the HTTP connection. */
  signal?: AbortSignal;
}

export function zipResponse(
  roots: ZipRoot[],
  archiveName: string,
  allow: (rel: string, isDir: boolean) => boolean,
  opts: ZipOptions = {}
): Response {
  const userKey = opts.ownerKey ?? "anon";
  if ((activeZips.get(userKey) ?? 0) >= MAX_ZIP_PER_USER || (activeZips.get("*") ?? 0) >= MAX_ZIP_GLOBAL) {
    throw new HttpError(429, "Too many ZIP downloads at once — wait for one to finish", { retryAfter: 5 });
  }

  bumpZip(userKey, 1);
  bumpZip("*", 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    bumpZip(userKey, -1);
    bumpZip("*", -1);
  };

  const archive = archiver("zip", { zlib: { level: 1 }, forceZip64: false });
  const out = new PassThrough();
  const openStreams = new Set<import("fs").ReadStream>();
  let aborted = false;
  let totalBytes = 0;
  let deflatedBytes = 0;
  let entries = 0;

  const stop = (err?: Error) => {
    if (aborted) return;
    aborted = true;
    opts.signal?.removeEventListener("abort", onSignalAbort);
    release();
    for (const rs of openStreams) rs.destroy();
    openStreams.clear();
    archive.abort();
    if (!out.destroyed) out.destroy(err);
  };
  const onSignalAbort = () => stop();

  const cleanup = () => {
    opts.signal?.removeEventListener("abort", onSignalAbort);
    release();
  };

  opts.signal?.addEventListener("abort", onSignalAbort, { once: true });
  out.once("close", cleanup);
  out.once("end", cleanup);
  out.once("error", () => stop());
  archive.on("warning", (err) => console.warn("[zip] warning:", err.message));
  archive.on("error", (err) => {
    console.error("[zip] error:", err.message);
    stop(err);
  });
  archive.pipe(out);

  const hasSymlinkSegment = async (rel: string): Promise<boolean> => {
    const parts = rel.split("/").filter(Boolean);
    let cur = MEDIA_ROOT;
    for (const p of parts) {
      cur = path.join(cur, p);
      const st = await fs.lstat(cur).catch(() => null);
      if (!st || st.isSymbolicLink()) return true;
    }
    return false;
  };

  (async () => {
    const addFile = async (abs: string, name: string, st: import("fs").Stats) => {
      if (aborted) return;
      entries++;
      if (entries > MAX_ZIP_ENTRIES) throw new Error(`ZIP archive exceeded max entry limit (${MAX_ZIP_ENTRIES})`);
      totalBytes += st.size;
      if (totalBytes > MAX_ZIP_BYTES) throw new Error("ZIP archive exceeded maximum allowed size");
      const canDeflate = !STORE_EXT.test(name) && st.size <= 64 * 1024 * 1024 && deflatedBytes + st.size <= DEFLATE_BUDGET_BYTES;
      if (canDeflate) deflatedBytes += st.size;
      const rs = createReadStream(abs);
      openStreams.add(rs);
      rs.once("close", () => openStreams.delete(rs));
      rs.once("error", () => openStreams.delete(rs));
      if (aborted) {
        rs.destroy();
        return;
      }
      archive.append(rs, { name, date: st.mtime, store: !canDeflate });
    };
    const walk = async (rel: string, name: string) => {
      if (aborted) return;
      const abs = path.join(MEDIA_ROOT, rel);
      const st = await fs.lstat(abs).catch(() => null);
      if (!st || st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        if (!allow(rel, true)) return;
        entries++;
        if (entries > MAX_ZIP_ENTRIES) throw new Error(`ZIP archive exceeded max entry limit (${MAX_ZIP_ENTRIES})`);
        archive.append("", { name: name + "/", date: st.mtime });
        for (const entry of await fs.readdir(abs, { withFileTypes: true })) {
          if (aborted) return;
          if (INTERNAL_NAMES.has(entry.name) || isLoomTempName(entry.name) || entry.isSymbolicLink()) continue;
          await walk(rel ? `${rel}/${entry.name}` : entry.name, `${name}/${entry.name}`);
        }
      } else if (st.isFile() && allow(rel, false)) {
        await addFile(abs, name, st);
      }
    };
    try {
      for (const r of roots) {
        if (aborted) break;
        if (r.rel && (await hasSymlinkSegment(r.rel))) continue;
        await walk(r.rel, r.nameInZip);
      }
      if (!aborted) await archive.finalize();
    } catch (err) {
      stop(err as Error);
    }
  })();

  return new Response(Readable.toWeb(out) as ReadableStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", archiveName),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** De-duplicate names at the top level of an archive. */
export function uniqueZipNames(rels: string[]): ZipRoot[] {
  const used = new Map<string, number>();
  return rels.map((rel) => {
    const base = rel.split("/").pop() || "Home";
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    const ext = path.extname(base);
    const name = n === 0 ? base : `${ext ? base.slice(0, -ext.length) : base} (${n})${ext}`;
    return { rel, nameInZip: name };
  });
}
