/**
 * Owner-only inspector & cleaner for Windows Trash ($RECYCLE.BIN / RECYCLER / .Trashes)
 * and hidden / OS metadata entries on the media drive.
 *
 * Security rules:
 *  - Owner session required (`requireOwner()`).
 *  - Strictly refuses symlinks on every path segment (`lstat`), traversal (`..`),
 *    control chars, and Windows backslashes.
 *  - Never touches Loom's `.LoomTrash` (managed by /api/fs/trash) or `.tmp-upload`
 *    (managed automatically by scanner housekeeping).
 *  - `System Volume Information` is shown read-only (protected OS metadata).
 *  - Reads file contents ONLY for Windows `$I*` Recycle Bin metadata headers (<= 4 KiB);
 *    every other entry is inspected via `lstat`/`readdir` only.
 */
import fs from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, forbidden, toJson } from "@/lib/http";
import { MEDIA_ROOT } from "@/lib/path-security";
import { assertMediaWriteAllowed, getStorageMountStatus } from "@/lib/storage-health";
import { ensureMediaAwake } from "@/lib/ssd-autopark";
import { publishChange } from "@/lib/events";

export const dynamic = "force-dynamic";

const WINDOWS_TRASH_ROOTS = ["$RECYCLE.BIN", "RECYCLER", ".Trashes"] as const;
const WINDOWS_TRASH_SET = new Set<string>(WINDOWS_TRASH_ROOTS);
const OS_PROTECTED_NAMES = new Set(["System Volume Information"]);
const LOOM_PROTECTED_NAMES = new Set([".LoomTrash", ".tmp-upload"]);
const OS_JUNK_NAMES = new Set([
  ".Spotlight-V100",
  ".fseventsd",
  ".TemporaryItems",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  "@eaDir",
  "FOUND.000",
  "lost+found",
]);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_WALK_ENTRIES = 100_000;
const MAX_DEPTH = 24;
const MAX_HIDDEN_ITEMS = 500;
const MAX_TRASH_ITEMS = 1000;
const WINDOWS_EPOCH_OFFSET_MS = BigInt("116444736000000000");

type SystemCategory = "windows-trash" | "os-trash" | "os-metadata" | "loom-internal" | "hidden-file";

interface WindowsTrashItem {
  id: string;
  relativePath: string;
  metaPath: string | null;
  trashRoot: string;
  name: string;
  originalPath: string | null;
  isDir: boolean;
  sizeBytes: string;
  fileCount: number;
  deletedAt: string | null;
  modifiedAt: string;
}

interface HiddenEntry {
  relativePath: string;
  name: string;
  category: SystemCategory;
  isDir: boolean;
  sizeBytes: string;
  fileCount: number;
  modifiedAt: string;
  canDelete: boolean;
  note: string | null;
}

function isLoomTempName(name: string): boolean {
  return name.startsWith(".loom-tmp-") || name.startsWith(".loom-rename-") || name.startsWith(".loom-edit-");
}

function isHiddenOrOsName(name: string): boolean {
  if (LOOM_PROTECTED_NAMES.has(name)) return name === ".tmp-upload";
  if (WINDOWS_TRASH_SET.has(name)) return true;
  if (OS_PROTECTED_NAMES.has(name)) return true;
  if (OS_JUNK_NAMES.has(name)) return true;
  if (isLoomTempName(name)) return true;
  return name.startsWith(".");
}

function classifyEntry(name: string, rel: string): { category: SystemCategory; canDelete: boolean; note: string | null } {
  if (rel === ".tmp-upload") {
    return {
      category: "loom-internal",
      canDelete: false,
      note: "Active upload staging buffer (cleaned automatically by Loom housekeeping).",
    };
  }
  if (name === "$RECYCLE.BIN" || name === "RECYCLER") {
    return { category: "windows-trash", canDelete: true, note: "Windows Recycle Bin created on this drive." };
  }
  if (name === ".Trashes") {
    return { category: "os-trash", canDelete: true, note: "macOS Trash folder created on this drive." };
  }
  if (OS_PROTECTED_NAMES.has(name)) {
    return { category: "os-metadata", canDelete: false, note: "Protected Windows volume metadata (kept read-only for safety)." };
  }
  if (isLoomTempName(name)) {
    return { category: "loom-internal", canDelete: true, note: "Temporary Loom file left by an interrupted operation." };
  }
  if (OS_JUNK_NAMES.has(name) || name.startsWith("._")) {
    return { category: "os-metadata", canDelete: true, note: "OS metadata / thumbnail cache file." };
  }
  return { category: "hidden-file", canDelete: true, note: null };
}

function normalizeSystemPath(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("Path must be a string");
  if (CONTROL_CHARS.test(raw) || raw.includes("\\")) throw badRequest("Path contains invalid characters");
  const segments = raw.split("/").filter((s) => s && s !== ".");
  if (segments.length === 0) throw badRequest("Path can't be empty");
  for (const seg of segments) {
    if (seg === "..") throw badRequest("Invalid path");
  }
  if (LOOM_PROTECTED_NAMES.has(segments[0])) {
    throw forbidden("Loom internal folders cannot be deleted here. Use Loom Trash for .LoomTrash.");
  }
  if (OS_PROTECTED_NAMES.has(segments[0])) {
    throw forbidden("System Volume Information is protected OS metadata and cannot be deleted from Loom.");
  }
  return segments.join("/");
}

/** Resolve relative path strictly inside MEDIA_ROOT, refusing symlinks on every segment. */
async function resolveNoSymlink(rel: string): Promise<{ abs: string; stat: import("fs").Stats } | null> {
  const rootResolved = path.resolve(MEDIA_ROOT);
  let cur = rootResolved;
  const parts = rel.split("/").filter(Boolean);
  let st: import("fs").Stats | null = null;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (!cur.startsWith(rootResolved + path.sep)) throw badRequest("Invalid path");
    st = await fs.lstat(cur).catch(() => null);
    if (!st) return null;
    if (st.isSymbolicLink()) throw forbidden("Refusing to traverse or delete symbolic link");
  }
  if (!st) return null;
  return { abs: cur, stat: st };
}

async function dirStats(absDir: string, budget: { left: number; truncated: boolean }, depth = 0): Promise<{ bytes: bigint; files: number }> {
  let bytes = BigInt(0);
  let files = 0;
  if (depth > MAX_DEPTH || budget.left <= 0) {
    budget.truncated = true;
    return { bytes, files };
  }
  const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (budget.left <= 0) {
      budget.truncated = true;
      break;
    }
    budget.left--;
    if (e.isSymbolicLink()) continue;
    const child = path.join(absDir, e.name);
    if (e.isDirectory()) {
      const sub = await dirStats(child, budget, depth + 1);
      bytes += sub.bytes;
      files += sub.files;
    } else if (e.isFile()) {
      const st = await fs.lstat(child).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink()) {
        bytes += BigInt(st.size);
        files++;
      }
    }
  }
  return { bytes, files };
}

/** Decode Windows `$I*` Recycle Bin metadata header (v1 Vista/7 and v2 Win8/10/11). */
async function parseWindowsMetaFile(absPath: string): Promise<{ originalPath: string | null; size: bigint | null; deletedAt: string | null }> {
  try {
    const st = await fs.lstat(absPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size < 28 || st.size > 4096) {
      return { originalPath: null, size: null, deletedAt: null };
    }
    const buf = await fs.readFile(absPath);
    const version = buf.readBigInt64LE(0);
    const size = buf.readBigInt64LE(8);
    const filetime = buf.readBigInt64LE(16);
    let deletedAt: string | null = null;
    if (filetime > WINDOWS_EPOCH_OFFSET_MS) {
      const unixMs = Number((filetime - WINDOWS_EPOCH_OFFSET_MS) / BigInt(10_000));
      if (Number.isFinite(unixMs) && unixMs > 0 && unixMs < Date.now() + 86_400_000 * 365 * 20) {
        deletedAt = new Date(unixMs).toISOString();
      }
    }
    let originalPath: string | null = null;
    if (version === BigInt(2) && buf.length >= 28) {
      const charCount = buf.readUInt32LE(24);
      const byteLen = Math.min(buf.length - 28, charCount * 2);
      if (byteLen > 0) {
        originalPath = buf.subarray(28, 28 + byteLen).toString("utf16le").replace(/\0+$/, "").trim() || null;
      }
    } else if (version === BigInt(1) && buf.length >= 24) {
      originalPath = buf.subarray(24, Math.min(buf.length, 544)).toString("utf16le").replace(/\0+$/, "").trim() || null;
    }
    return { originalPath, size: size >= BigInt(0) ? size : null, deletedAt };
  } catch {
    return { originalPath: null, size: null, deletedAt: null };
  }
}

async function scanWindowsTrashDir(
  absDir: string,
  relDir: string,
  trashRoot: string,
  out: WindowsTrashItem[],
  budget: { left: number; truncated: boolean },
  depth = 0
): Promise<{ totalBytes: bigint; totalFiles: number }> {
  let totalBytes = BigInt(0);
  let totalFiles = 0;
  if (depth > 3 || budget.left <= 0) return { totalBytes, totalFiles };
  const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
  const byName = new Map(entries.map((e) => [e.name.toLowerCase(), e]));
  const seenMeta = new Set<string>();

  for (const e of entries) {
    if (budget.left <= 0) {
      budget.truncated = true;
      break;
    }
    if (e.isSymbolicLink()) continue;
    const childAbs = path.join(absDir, e.name);
    const childRel = `${relDir}/${e.name}`;

    // NTFS stores items inside S-1-5-21-... SID folders; exFAT stores $I*/$R* directly under $RECYCLE.BIN.
    if (e.isDirectory() && (e.name.startsWith("S-1-") || (trashRoot === ".Trashes" && /^\d+$/.test(e.name)))) {
      const sub = await scanWindowsTrashDir(childAbs, childRel, trashRoot, out, budget, depth + 1);
      totalBytes += sub.totalBytes;
      totalFiles += sub.totalFiles;
      continue;
    }

    // Skip $I* metadata files here — they are paired with their matching $R* payload below.
    if (/^\$I/i.test(e.name)) {
      const st = await fs.lstat(childAbs).catch(() => null);
      if (st?.isFile()) totalBytes += BigInt(st.size);
      continue;
    }

    if (e.name.toLowerCase() === "desktop.ini") continue;

    budget.left--;
    const st = await fs.lstat(childAbs).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;

    let sizeBytes = BigInt(0);
    let fileCount = 0;
    if (st.isDirectory()) {
      const ds = await dirStats(childAbs, budget, 0);
      sizeBytes = ds.bytes;
      fileCount = ds.files;
    } else if (st.isFile()) {
      sizeBytes = BigInt(st.size);
      fileCount = 1;
    }
    totalBytes += sizeBytes;
    totalFiles += fileCount;

    let metaPath: string | null = null;
    let originalPath: string | null = null;
    let deletedAt: string | null = null;
    if (/^\$R/i.test(e.name)) {
      const metaNameLower = ("$i" + e.name.slice(2)).toLowerCase();
      const metaEntry = byName.get(metaNameLower);
      if (metaEntry && metaEntry.isFile() && !metaEntry.isSymbolicLink()) {
        seenMeta.add(metaEntry.name.toLowerCase());
        metaPath = `${relDir}/${metaEntry.name}`;
        const parsed = await parseWindowsMetaFile(path.join(absDir, metaEntry.name));
        originalPath = parsed.originalPath;
        deletedAt = parsed.deletedAt;
      }
    }

    if (out.length < MAX_TRASH_ITEMS) {
      const displayName = originalPath
        ? originalPath.split(/[\\/]/).filter(Boolean).pop() || e.name
        : e.name;
      out.push({
        id: childRel,
        relativePath: childRel,
        metaPath,
        trashRoot,
        name: displayName,
        originalPath,
        isDir: st.isDirectory(),
        sizeBytes: sizeBytes.toString(),
        fileCount,
        deletedAt,
        modifiedAt: st.mtime.toISOString(),
      });
    } else {
      budget.truncated = true;
    }
  }
  // Surface orphaned $I* entries only if they have no payload? Skip to avoid noise; Empty Trash clears all of them.
  void seenMeta;
  return { totalBytes, totalFiles };
}

async function listHiddenEntries(
  filterText: string,
  categoryFilter: string
): Promise<{ items: HiddenEntry[]; totalBytes: bigint; truncated: boolean }> {
  const items: HiddenEntry[] = [];
  let totalBytes = BigInt(0);
  const budget = { left: MAX_WALK_ENTRIES, truncated: false };
  const q = filterText.trim().toLowerCase();

  const walk = async (absDir: string, relDir: string, depth: number) => {
    if (depth > MAX_DEPTH || budget.left <= 0) {
      budget.truncated = true;
      return;
    }
    const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (budget.left <= 0) {
        budget.truncated = true;
        break;
      }
      if (e.isSymbolicLink()) continue;
      if (relDir === "" && e.name === ".LoomTrash") continue;
      budget.left--;
      const childAbs = path.join(absDir, e.name);
      const childRel = relDir ? `${relDir}/${e.name}` : e.name;
      const hidden = isHiddenOrOsName(e.name);

      if (hidden) {
        const cls = classifyEntry(e.name, childRel);
        const st = await fs.lstat(childAbs).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        let sizeBytes = BigInt(0);
        let fileCount = 0;
        if (st.isDirectory()) {
          const ds = await dirStats(childAbs, budget, 0);
          sizeBytes = ds.bytes;
          fileCount = ds.files;
        } else if (st.isFile()) {
          sizeBytes = BigInt(st.size);
          fileCount = 1;
        }
        const matchCat =
          categoryFilter === "all" ||
          (categoryFilter === "trash" && (cls.category === "windows-trash" || cls.category === "os-trash")) ||
          (categoryFilter === "os" && cls.category === "os-metadata") ||
          (categoryFilter === "hidden" && cls.category === "hidden-file") ||
          (categoryFilter === "loom" && cls.category === "loom-internal");
        const matchText = !q || childRel.toLowerCase().includes(q) || e.name.toLowerCase().includes(q);
        if (matchCat && matchText) {
          totalBytes += sizeBytes;
          if (items.length < MAX_HIDDEN_ITEMS) {
            items.push({
              relativePath: childRel,
              name: e.name,
              category: cls.category,
              isDir: st.isDirectory(),
              sizeBytes: sizeBytes.toString(),
              fileCount,
              modifiedAt: st.mtime.toISOString(),
              canDelete: cls.canDelete,
              note: cls.note,
            });
          } else {
            budget.truncated = true;
          }
        }
        // Do not recurse into hidden/OS containers once summarized.
        continue;
      }

      if (e.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
      }
    }
  };

  await walk(path.resolve(MEDIA_ROOT), "", 0);
  items.sort((a, b) => {
    const da = BigInt(a.sizeBytes);
    const db = BigInt(b.sizeBytes);
    if (db !== da) return db > da ? 1 : -1;
    return a.relativePath.localeCompare(b.relativePath);
  });
  return { items, totalBytes, truncated: budget.truncated };
}

export const GET = route(async (req) => {
  await requireOwner();
  await ensureMediaAwake({ reason: "system-files" });
  const mount = await getStorageMountStatus({ includeWriters: false });
  if (mount.mediaMountWarning) {
    return NextResponse.json(
      toJson({
        mediaMountWarning: true,
        warningReason: mount.warningReason,
        items: [],
        totalBytes: "0",
        totalFiles: 0,
        truncated: false,
      })
    );
  }

  const scope = req.nextUrl.searchParams.get("scope") || "windows-trash";
  if (scope === "hidden") {
    const filter = req.nextUrl.searchParams.get("q") || "";
    const category = req.nextUrl.searchParams.get("category") || "all";
    const res = await listHiddenEntries(filter, category);
    return NextResponse.json(
      toJson({
        scope: "hidden",
        mediaMountWarning: false,
        items: res.items,
        totalBytes: res.totalBytes.toString(),
        truncated: res.truncated,
      }),
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const items: WindowsTrashItem[] = [];
  const budget = { left: MAX_WALK_ENTRIES, truncated: false };
  let totalBytes = BigInt(0);
  let totalFiles = 0;
  const presentRoots: string[] = [];

  for (const rootName of WINDOWS_TRASH_ROOTS) {
    const found = await resolveNoSymlink(rootName).catch(() => null);
    if (!found || !found.stat.isDirectory()) continue;
    presentRoots.push(rootName);
    const sub = await scanWindowsTrashDir(found.abs, rootName, rootName, items, budget, 0);
    totalBytes += sub.totalBytes;
    totalFiles += sub.totalFiles;
  }

  items.sort((a, b) => {
    const da = BigInt(a.sizeBytes);
    const db = BigInt(b.sizeBytes);
    if (db !== da) return db > da ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  return NextResponse.json(
    toJson({
      scope: "windows-trash",
      mediaMountWarning: false,
      roots: presentRoots,
      items,
      totalBytes: totalBytes.toString(),
      totalFiles,
      truncated: budget.truncated,
    }),
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const DELETE = route(async (req) => {
  const owner = await requireOwner();
  await assertMediaWriteAllowed();
  const body = await readJson<{ action?: unknown; paths?: unknown }>(req);

  let deletedCount = 0;
  let reclaimedBytes = BigInt(0);
  const removedPaths: string[] = [];

  if (body.action === "empty_windows_trash") {
    for (const rootName of WINDOWS_TRASH_ROOTS) {
      const found = await resolveNoSymlink(rootName).catch(() => null);
      if (!found || !found.stat.isDirectory()) continue;
      const entries = await fs.readdir(found.abs, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const childAbs = path.join(found.abs, e.name);
        const st = await fs.lstat(childAbs).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          const ds = await dirStats(childAbs, { left: MAX_WALK_ENTRIES, truncated: false }, 0);
          reclaimedBytes += ds.bytes;
        } else if (st.isFile()) {
          reclaimedBytes += BigInt(st.size);
        }
        await fs.rm(childAbs, { recursive: true, force: false });
        deletedCount++;
      }
      removedPaths.push(rootName);
    }
    await prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "STORAGE_WINDOWS_TRASH_EMPTIED",
        details: { roots: removedPaths, deletedCount, reclaimedBytes: reclaimedBytes.toString() },
      },
    });
    if (deletedCount > 0) await publishChange([], [], "storage");
    return NextResponse.json({ success: true, deletedCount, reclaimedBytes: reclaimedBytes.toString() });
  }

  if (!Array.isArray(body.paths) || body.paths.length === 0) {
    throw badRequest("Provide action: 'empty_windows_trash' or a non-empty paths array.");
  }
  const uniquePaths = [...new Set(body.paths.slice(0, 200).map(normalizeSystemPath))];
  for (const rel of uniquePaths) {
    const segs = rel.split("/");
    const top = segs[0];
    const leaf = segs[segs.length - 1];
    const insideTrash = WINDOWS_TRASH_SET.has(top);
    if (!insideTrash && !isHiddenOrOsName(leaf)) {
      throw forbidden(`Refusing to delete non-hidden library path "${rel}" via system-files endpoint.`);
    }
    if (rel === ".tmp-upload") {
      throw forbidden(".tmp-upload is managed automatically by Loom housekeeping.");
    }
    const found = await resolveNoSymlink(rel);
    if (!found) continue;
    if (found.stat.isDirectory()) {
      const ds = await dirStats(found.abs, { left: MAX_WALK_ENTRIES, truncated: false }, 0);
      reclaimedBytes += ds.bytes;
    } else if (found.stat.isFile()) {
      reclaimedBytes += BigInt(found.stat.size);
    }
    await fs.rm(found.abs, { recursive: true, force: false });
    deletedCount++;
    removedPaths.push(rel);

    // When removing a Windows $R* payload directly, also remove its paired $I* metadata file.
    if (insideTrash && /^\$R/i.test(leaf)) {
      const metaRel = [...segs.slice(0, -1), "$I" + leaf.slice(2)].join("/");
      const metaFound = await resolveNoSymlink(metaRel).catch(() => null);
      if (metaFound?.stat.isFile()) {
        reclaimedBytes += BigInt(metaFound.stat.size);
        await fs.rm(metaFound.abs, { force: false }).catch(() => {});
      } else {
        // Case-insensitive lookup for lowercase $i* variants
        const parentDir = path.dirname(found.abs);
        const dirList = await fs.readdir(parentDir).catch(() => []);
        const target = ("$i" + leaf.slice(2)).toLowerCase();
        const match = dirList.find((n) => n.toLowerCase() === target);
        if (match) {
          const mf = path.join(parentDir, match);
          const mst = await fs.lstat(mf).catch(() => null);
          if (mst?.isFile() && !mst.isSymbolicLink()) {
            reclaimedBytes += BigInt(mst.size);
            await fs.rm(mf, { force: false }).catch(() => {});
          }
        }
      }
    }
  }

  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "STORAGE_SYSTEM_FILES_DELETED",
      details: { paths: removedPaths, deletedCount, reclaimedBytes: reclaimedBytes.toString() },
    },
  });
  if (deletedCount > 0) await publishChange([], [], "storage");
  return NextResponse.json({ success: true, deletedCount, reclaimedBytes: reclaimedBytes.toString() });
});
