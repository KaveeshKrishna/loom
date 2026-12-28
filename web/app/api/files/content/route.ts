/**
 * Text files, for the in-browser editor.
 *
 * GET  /api/files/content?path=            → { content, version, size }
 * POST /api/files/content { parentPath, name, content? } → create a new text file
 * PUT  /api/files/content { path, content, baseVersion } → save
 *
 * Saving is safe:
 *  - baseVersion (the file's size+mtime when it was opened) must still match
 *    the disk, otherwise 409 — nobody's changes are silently overwritten;
 *  - the previous contents are kept in Trash as a "previous version" for 15
 *    days (restorable like any deleted file);
 *  - the new contents are written to a temp file in the same folder, flushed,
 *    and renamed over the original, so a crash never leaves a half-written file.
 */
import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";
import { beginTemp, fsyncDir, tempName, type JournalHandle } from "@/lib/fs-journal";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, forbidden, conflict, HttpError } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { assertQuotaAvailable, quotaLockKey, withQuotaLock } from "@/lib/quota";
import { validateName, resolveMediaPath, baseName, parentOf, joinRel } from "@/lib/fs-guard";
import { acquireMultiPathLock } from "@/lib/fs-locks";
import { ensureDirectoryNodes, upsertFileNodeFromDisk, sourceVersionOf } from "@/lib/node-index";
import { saveVersionToTrash } from "@/lib/file-ops";
import { publishTreeChange } from "@/lib/events";
import { isEditableName, looksBinary, MAX_EDITABLE_BYTES } from "@/lib/text-files";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const rel = scope.toRealNonRoot(req.nextUrl.searchParams.get("path"), "read");
  if (!scope.canRead(rel)) throw forbidden();
  const abs = await resolveMediaPath(rel, true);
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw badRequest("Not a file");
  if (st.size > MAX_EDITABLE_BYTES) throw new HttpError(413, "This file is too large to open in the editor (limit 5 MB)");
  const buf = await fs.readFile(abs);
  if (looksBinary(buf)) throw new HttpError(415, "This doesn't look like a text file");
  return NextResponse.json(
    {
      content: buf.toString("utf8"),
      version: sourceVersionOf(st),
      size: st.size,
      editable: isEditableName(baseName(rel)) && scope.canWriteFileOrChild(rel),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const POST = route(async (req) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  const scope = await getUserScope(user);
  if (!scope.canWrite) throw forbidden("Write permission is disabled for your account");
  const body = await readJson<{ parentPath?: string; name?: string; content?: string }>(req);
  const parent = scope.toReal(body.parentPath);
  const name = validateName(body.name ?? "");
  const content = typeof body.content === "string" ? body.content : "";
  const byteLen = Buffer.byteLength(content);
  if (byteLen > MAX_EDITABLE_BYTES) throw new HttpError(413, "Too large");
  if (!scope.acl.canTraverse(parent) || !scope.canWriteFileOrChild(joinRel(parent, name))) throw forbidden();
  await scope.ensureHomeRootExists();
  const parentAbs = await resolveMediaPath(parent, true);

  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let finalName = name;
  const node = await withQuotaLock(quotaLockKey(user), async () => {
    await assertQuotaAvailable(user, byteLen);
    for (let n = 1; ; n++) {
      try {
        await fs.writeFile(path.join(parentAbs, finalName), content, { flag: "wx" });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 1000) throw err;
        finalName = `${base} (${n})${ext}`;
      }
    }
    const createdRel = joinRel(parent, finalName);
    await ensureDirectoryNodes(parent);
    return upsertFileNodeFromDisk(createdRel);
  });
  const rel = node.relativePath;
  await prisma.auditLog.create({ data: { userId: user.id, action: "CREATE_FILE", details: { path: rel } } });
  await publishTreeChange([parent], [node.id]);
  return NextResponse.json({ path: scope.toVirtual(rel) ?? finalName, name: finalName, id: node.id }, { status: 201 });
});

export const PUT = route(async (req) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  const scope = await getUserScope(user);
  if (!scope.canWrite) throw forbidden("Write permission is disabled for your account");
  const body = await readJson<{ path?: string; content?: unknown; baseVersion?: string }>(req);
  const rel = scope.toRealNonRoot(body.path, "edit");
  if (typeof body.content !== "string") throw badRequest("content must be a string");
  const nextContent = body.content;
  const byteLen = Buffer.byteLength(nextContent);
  if (byteLen > MAX_EDITABLE_BYTES) throw new HttpError(413, "Too large to save from the editor (limit 5 MB)");
  if (!scope.canWriteFileOrChild(rel)) throw forbidden();
  if (!isEditableName(baseName(rel))) throw badRequest("This file type can't be edited in the browser");

  const abs = await resolveMediaPath(rel, true);
  const release = await acquireMultiPathLock([abs]);
  const tmp = path.join(path.dirname(abs), tempName());
  let journal: JournalHandle | null = null;
  let node: Awaited<ReturnType<typeof upsertFileNodeFromDisk>>;
  try {
    node = await withQuotaLock(quotaLockKey(user), async () => {
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink() || !st.isFile()) throw badRequest("Not a file");
      if (body.baseVersion && body.baseVersion !== sourceVersionOf(st)) {
        throw conflict("The file changed on disk since you opened it. Reload to see the latest version, or save a copy.", {
          currentVersion: sourceVersionOf(st),
        });
      }
      const fhCheck = await fs.open(abs, "r");
      try {
        const probeBuf = Buffer.alloc(Math.min(8192, st.size));
        const { bytesRead } = await fhCheck.read(probeBuf, 0, probeBuf.length, 0);
        if (looksBinary(probeBuf.subarray(0, bytesRead))) throw badRequest("Not a text file");
      } finally {
        await fhCheck.close();
      }

      // Previous copy stays in Trash, so both previous version and new contents reserve quota.
      await assertQuotaAvailable(user, byteLen);
      await saveVersionToTrash(user, rel, abs);

      // The new contents go to a hidden temp file first; if the power goes out
      // mid-write, the original stays untouched and the temp file is removed on
      // the next start (fs-journal.ts).
      journal = await beginTemp(tmp);
      const fh = await fs.open(tmp, "wx", st.mode & 0o777);
      try {
        await fh.writeFile(nextContent, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(tmp, abs);
      await fsyncDir(path.dirname(abs));
      return upsertFileNodeFromDisk(rel);
    });
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  } finally {
    await (journal as JournalHandle | null)?.done();
    release();
  }
  await prisma.auditLog.create({ data: { userId: user.id, action: "EDIT", details: { path: rel, size: Number(node.size ?? 0) } } });
  await publishTreeChange([parentOf(rel), ".LoomTrash"], [node.id]);
  return NextResponse.json({ success: true, version: node.sourceVersion, size: Number(node.size ?? 0) });
});
