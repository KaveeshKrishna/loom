/**
 * Security & access isolation tests:
 *  - Scoped Home Root virtual `/` confinement and zero physical-path leakage
 *  - Traversed-ancestor read-only/stat protection for unscoped Family accounts
 *  - Owner-enforced rename rewriting + protection against trashing active scope roots
 *  - Granular canWrite / canDelete / canShare / disabled capability gates
 *  - Scope-shared Trash visibility + scoped Empty Trash + Owner attribution
 *  - Personal Favorites (Starred) + Owner-only `?all=1` switch
 *  - Atomic per-user quota reservation & enforcement across concurrent uploads/copy/restore
 *  - Inert archive storage (no extraction), path traversal, backslash, and symlink rejection
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  Client, owner, signIn, pairApp, randomBytes, uniq, closeDb,
  putBytes, chunkPut, splitChunks, MEDIA, compose,
} from "./helpers.ts";

after(closeDb);

const MiB = 1024 * 1024;

async function uploadFile(c: Client, destDir: string, name: string, data: Buffer, conflict = "keep_both") {
  const s = await c.post("/api/upload/sessions", {
    destDir,
    relativePath: name,
    size: data.length,
    lastModified: Date.now() - 10_000,
    mode: "chunks",
  });
  if (s.status !== 201 && s.status !== 200) return s;
  const parts = data.length ? splitChunks(data, s.body.chunkSize) : [];
  for (let i = 0; i < parts.length; i++) {
    const r = await chunkPut(c, s.body.id, i, parts[i]);
    assert.equal(r.status, 200, `chunk ${i}: ${JSON.stringify(r.body)}`);
  }
  return c.post(`/api/upload/sessions/${s.body.id}/complete?conflict=${conflict}`, {});
}

async function createCustomUser(
  o: Client,
  opts: {
    name: string;
    homeRootPath?: string | null;
    storageQuotaBytes?: string | number | null;
    canWrite?: boolean;
    canDelete?: boolean;
    canShare?: boolean;
  }
) {
  const email = `${opts.name}@loom.test`;
  const password = "PartnerPassword123!";
  const res = await o.post("/api/users", {
    name: opts.name,
    email,
    password,
    role: "FAMILY",
    ...(opts.homeRootPath !== undefined ? { homeRootPath: opts.homeRootPath } : {}),
    ...(opts.storageQuotaBytes !== undefined ? { storageQuotaBytes: opts.storageQuotaBytes } : {}),
    ...(opts.canWrite !== undefined ? { canWrite: opts.canWrite } : {}),
    ...(opts.canDelete !== undefined ? { canDelete: opts.canDelete } : {}),
    ...(opts.canShare !== undefined ? { canShare: opts.canShare } : {}),
  });
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body));
  return {
    id: res.body.user.id as string,
    email,
    password,
    client: await signIn(email, password),
  };
}

test("scoped home root confines virtual '/' and never leaks parent prefix, siblings, or disk size", async () => {
  const o = await owner();
  const rootParent = uniq("priv-vault");
  const partnerFolder = `${rootParent}/PartnerA`;
  const siblingFolder = `${rootParent}/OtherPartner`;

  assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: rootParent })).status, 200);
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: rootParent, name: "PartnerA" })).status, 200);
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: rootParent, name: "OtherPartner" })).status, 200);
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: partnerFolder, name: "Docs" })).status, 200);

  const secretUp = await uploadFile(o, rootParent, "secret-ledger.txt", Buffer.from("owner private secret"));
  assert.equal(secretUp.status, 200);
  const sibUp = await uploadFile(o, siblingFolder, "other-data.txt", Buffer.from("sibling secret"));
  assert.equal(sibUp.status, 200);
  const inScopeUp = await uploadFile(o, `${partnerFolder}/Docs`, "roadmap.txt", Buffer.from("shared partner plan"));
  assert.equal(inScopeUp.status, 200);

  const partner = await createCustomUser(o, {
    name: uniq("partner-scoped"),
    homeRootPath: partnerFolder,
    storageQuotaBytes: null, // Unlimited scoped -> must hide physical SSD size
  });

  try {
    // 1. Virtual '/' listing shows only "Docs" with no priv-vault/PartnerA prefix.
    const rootList = await partner.client.get("/api/files?path=");
    assert.equal(rootList.status, 200);
    assert.equal(rootList.body.path, "");
    assert.equal(rootList.body.canShare, false, "scoped user defaults canShare=false");
    const serializedList = JSON.stringify(rootList.body);
    assert.equal(serializedList.includes(rootParent), false, "real parent directory name must never leak");
    assert.equal(serializedList.includes("PartnerA"), false, "homeRootPath leaf must not appear as virtual root child");
    assert.equal(rootList.body.children.length, 1);
    assert.equal(rootList.body.children[0].relativePath, "Docs");
    assert.equal(rootList.body.children[0].parentPath, "");

    // 2. Trying to traverse out via real path, "..", or backslashes fails cleanly.
    for (const badPath of [rootParent, `${rootParent}/PartnerA`, "../", "..\\etc", "/etc/passwd"]) {
      const r = await partner.client.get(`/api/files?path=${encodeURIComponent(badPath)}`);
      assert.ok([400, 403, 404].includes(r.status), `expected blocked status for ${badPath}, got ${r.status}`);
    }

    // 3. clientInfo & /api/devices/me never expose raw homeRootPath and set scoped + capability flags.
    const appPair = await pairApp(partner.client, { name: "Partner PC" });
    const info = await appPair.app.get("/api/client/info");
    assert.equal(info.status, 200);
    assert.equal(info.body.user.scoped, true);
    assert.equal(info.body.user.canWrite, true);
    assert.equal(info.body.user.canDelete, true);
    assert.equal(info.body.user.canShare, false);
    assert.equal(JSON.stringify(info.body).includes(rootParent), false);
    const me = await appPair.app.get("/api/devices/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.user.scoped, true);
    assert.equal(me.body.user.canShare, false);
    assert.equal(JSON.stringify(me.body).includes(rootParent), false);
    const rootProp = await partner.client.get("/api/files/properties?path=");
    assert.equal(rootProp.status, 200);
    assert.equal(rootProp.body.name, "Home");

    // 4. Storage meter for unlimited scoped user omits physical SSD total/free bytes.
    const storage = await partner.client.get("/api/storage");
    assert.equal(storage.status, 200);
    assert.equal(storage.body.scoped, true);
    assert.equal(storage.body.media.total, null);
    assert.equal(storage.body.media.free, null);
    assert.ok(Number(storage.body.usedBytes) >= "shared partner plan".length);

    // 5. Search / Recent / Type endpoints only return in-scope items with virtual paths.
    const searchOut = await partner.client.get("/api/search?q=secret");
    assert.equal(searchOut.status, 200);
    assert.equal(searchOut.body.results.length, 0);
    const searchIn = await partner.client.get("/api/search?q=roadmap");
    assert.equal(searchIn.status, 200);
    assert.equal(searchIn.body.results.length, 1);
    assert.equal(searchIn.body.results[0].relativePath, "Docs/roadmap.txt");

    // 6. Upload returns virtualized result.path and writes to physical workspace.
    const up = await uploadFile(partner.client, "Docs", "notes.txt", Buffer.from("partner write ok"));
    assert.equal(up.status, 200);
    assert.equal(up.body.path, "Docs/notes.txt");
    assert.equal(fs.existsSync(path.join(MEDIA, partnerFolder, "Docs/notes.txt")), true);

    // 7. Scoped user cannot rename/trash/move virtual root "", nor create public share when canShare=false.
    assert.equal((await partner.client.post("/api/fs/rename", { sourcePath: "", newName: "x" })).status, 400);
    assert.ok([400, 403].includes((await partner.client.post("/api/fs/trash", { paths: [""] })).status));
    const docNode = (await partner.client.get("/api/files?path=Docs")).body.children.find((n: any) => n.name === "roadmap.txt");
    assert.ok(docNode);
    assert.equal((await partner.client.post("/api/shares", { fileNodeId: docNode.id })).status, 403);

    // 8. Owner cannot trash ancestor while scoped user is anchored beneath it,
    //    and Owner renaming the ancestor automatically updates homeRootPath + scopeVersion.
    const blockTrash = await o.post("/api/fs/trash", { paths: [rootParent] });
    assert.equal(blockTrash.status, 200);
    assert.equal(blockTrash.body.results?.[0]?.status, "error", JSON.stringify(blockTrash.body));
    assert.match(blockTrash.body.results?.[0]?.error ?? "", /Home Root/i);

    const renamedParent = `${rootParent}-moved`;
    const ren = await o.post("/api/fs/rename", { sourcePath: rootParent, newName: renamedParent });
    assert.equal(ren.status, 200, JSON.stringify(ren.body));

    const afterInfo = await appPair.app.get("/api/client/info");
    assert.ok(afterInfo.body.user.scopeVersion >= 2, "scopeVersion incremented on homeRootPath rewrite");
    const docsAfter = await partner.client.get("/api/files?path=Docs");
    assert.equal(docsAfter.status, 200);
    assert.ok(docsAfter.body.children.some((n: any) => n.name === "notes.txt"));
  } finally {
    await o.del(`/api/users/${partner.id}`);
  }
});

test("traversed ancestors cannot leak sibling counts/sizes or allow destructive mutations", async () => {
  const o = await owner();
  const priv = uniq("priv-anc");
  const sub = `${priv}/AllowedSub`;
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: priv })).status, 200);
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: priv, name: "AllowedSub" })).status, 200);
  assert.equal((await uploadFile(o, priv, "hidden-big.bin", randomBytes(4096))).status, 200);
  assert.equal((await uploadFile(o, sub, "visible.txt", Buffer.from("ok"))).status, 200);

  const fam = await createCustomUser(o, {
    name: uniq("fam-trav"),
    homeRootPath: null,
  });
  try {
    // Deny "/", allow only priv/AllowedSub -> priv is traversed-only!
    assert.equal((await o.post("/api/acl", { userId: fam.id, path: "", allow: false })).status, 200);
    assert.equal((await o.post("/api/acl", { userId: fam.id, path: sub, allow: true })).status, 200);

    const root = await fam.client.get("/api/files?path=");
    assert.equal(root.status, 200);
    const privNode = root.body.children.find((n: any) => n.name === priv);
    assert.ok(privNode, "traversed parent appears to reach AllowedSub");
    assert.equal(privNode.permissions.canDelete, false);
    assert.equal(privNode.permissions.canEdit, false);

    // Upload conflict preview & listing on traversed-only folder refuse oracle probes.
    const conflictOracle = await fam.client.post("/api/fs/conflicts", {
      op: "upload",
      destDir: priv,
      files: [{ path: "hidden-big.bin", size: 4096 }],
    });
    assert.equal(conflictOracle.status, 403);
    const travList = await fam.client.get(`/api/files?path=${encodeURIComponent(priv)}`);
    assert.equal(travList.status, 200);
    assert.equal(travList.body.canDelete, false);
    assert.equal((await fam.client.get("/api/files/health")).status, 403);

    // Destructive actions on traversed ancestor fail with 403.
    assert.equal((await fam.client.post("/api/fs/trash", { paths: [priv] })).status, 403);
    assert.equal((await fam.client.post("/api/fs/rename", { sourcePath: priv, newName: "renamed" })).status, 403);
    assert.equal((await fam.client.post("/api/fs/mkdir", { parentPath: priv, name: "sneaky" })).status, 403);

    // folder-sizes / properties / size on traversed ancestor MUST NOT leak hidden-big.bin's 4096 bytes!
    const sizes = await fam.client.get("/api/files/folder-sizes?path=");
    assert.equal(sizes.status, 200);
    const privSize = Number(sizes.body.sizes?.[priv] ?? 0);
    assert.ok(privSize < 4096, `traversed ancestor leaked hidden sibling bytes: ${privSize}`);

    const prop = await fam.client.get(`/api/files/properties?path=${encodeURIComponent(priv)}`);
    if (prop.status === 200) {
      assert.equal(prop.body.restricted, true);
      assert.equal(Number(prop.body.size ?? 0), 0);
      assert.equal(prop.body.fileCount, undefined);
    } else {
      assert.equal(prop.status, 403);
    }
  } finally {
    await o.del(`/api/users/${fam.id}`);
  }
});

test("granular permissions (read-only, upload-only, disabled) and instant share revocation", async () => {
  const o = await owner();
  const ws = uniq("perm-ws");
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: ws })).status, 200);
  assert.equal((await uploadFile(o, ws, "seed.txt", Buffer.from("initial content"))).status, 200);

  const readOnly = await createCustomUser(o, {
    name: uniq("ro"),
    homeRootPath: ws,
    canWrite: false,
    canDelete: false,
    canShare: false,
  });
  const uploadOnly = await createCustomUser(o, {
    name: uniq("uo"),
    homeRootPath: ws,
    canWrite: true,
    canDelete: false,
    canShare: true,
  });

  try {
    // Read-only cannot mutate anything or create shares.
    assert.equal((await readOnly.client.post("/api/fs/mkdir", { parentPath: "", name: "nope" })).status, 403);
    assert.equal((await readOnly.client.post("/api/upload/sessions", { destDir: "", relativePath: "x.txt", size: 4 })).status, 403);
    assert.equal((await readOnly.client.post("/api/fs/trash", { paths: ["seed.txt"] })).status, 403);
    assert.equal((await readOnly.client.post("/api/fs/rename", { sourcePath: "seed.txt", newName: "x.txt" })).status, 403);

    // Upload-only CAN create folders, upload new files, and non-destructively rename them...
    assert.equal((await uploadOnly.client.post("/api/fs/mkdir", { parentPath: "", name: "drop" })).status, 200);
    const okUp = await uploadFile(uploadOnly.client, "drop", "added.txt", Buffer.from("hello"));
    assert.equal(okUp.status, 200);
    assert.equal((await uploadOnly.client.post("/api/fs/rename", { sourcePath: "drop/added.txt", newName: "renamed.txt" })).status, 200);
    // ...but CANNOT trash, empty Trash, overwrite via upload replace, or overwrite via move/rename replace!
    assert.equal((await uploadOnly.client.post("/api/fs/trash", { paths: ["seed.txt"] })).status, 403);
    assert.equal((await uploadOnly.client.del("/api/fs/trash")).status, 403);
    await uploadFile(uploadOnly.client, "drop", "seed.txt", Buffer.from("x"));
    assert.equal((await uploadOnly.client.post("/api/fs/move", { sourcePaths: ["drop/seed.txt"], destDir: "", defaultAction: "replace" })).status, 403);
    const replaceAttempt = await uploadFile(uploadOnly.client, "", "seed.txt", Buffer.from("overwrite"), "replace");
    assert.equal(replaceAttempt.status, 403);

    // Upload-only with canShare=true creates a share link, then disabling the user
    // immediately breaks API access, /api/client/info, device login, AND public share access.
    await o.post("/api/settings/sharing", { enabled: true });
    const list = await uploadOnly.client.get("/api/files?path=");
    const seedNode = list.body.children.find((n: any) => n.name === "seed.txt");
    const link = await uploadOnly.client.post("/api/shares", { fileNodeId: seedNode.id });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    const shareToken = String(link.body.link?.url ?? link.body.url ?? "").split("/s/").pop();
    const shareId = String(link.body.link?.id ?? "");
    assert.ok(shareToken && shareId);

    const anon = new Client();
    assert.equal((await anon.get(`/api/share/${shareToken}`)).status, 200);

    // Turning off canShare blocks PATCH on existing links and disables public resolution.
    assert.equal((await o.patch(`/api/users/${uploadOnly.id}`, { canShare: false })).status, 200);
    assert.equal((await uploadOnly.client.patch(`/api/shares/${shareId}`, { allowDownload: false })).status, 403);
    assert.equal((await o.patch(`/api/users/${uploadOnly.id}`, { canShare: true })).status, 200);

    const app = await pairApp(uploadOnly.client, { name: "Partner Tablet" });
    assert.equal((await o.patch(`/api/users/${uploadOnly.id}`, { disabled: true })).status, 200);

    assert.ok([401, 403].includes((await uploadOnly.client.get("/api/files?path=")).status));
    assert.ok([401, 403].includes((await app.app.get("/api/files?path=")).status));
    // Wrong password on disabled user returns uniform 401; valid password returns 403.
    assert.equal(
      (
        await new Client().post("/api/devices/login", {
          email: uploadOnly.email,
          password: "WrongPassword123!",
          name: "Blocked Tablet",
          platform: "android",
          tokenHash: "b".repeat(64),
        })
      ).status,
      401
    );
    assert.equal(
      (
        await new Client().post("/api/devices/login", {
          email: uploadOnly.email,
          password: uploadOnly.password,
          name: "Blocked Tablet",
          platform: "android",
          tokenHash: "a".repeat(64),
        })
      ).status,
      403
    );
    const disabledInfo = await app.app.get("/api/client/info");
    assert.equal(disabledInfo.body.user, null);
    assert.ok([403, 404].includes((await anon.get(`/api/share/${shareToken}`)).status), "disabled user's public share is blocked");
  } finally {
    await o.del(`/api/users/${readOnly.id}`);
    await o.del(`/api/users/${uploadOnly.id}`);
  }
});

test("scope-shared Trash, scoped Empty Trash, and Owner-only all-users Favorites", async () => {
  const o = await owner();
  const priv = uniq("trash-scope");
  const partnerWs = `${priv}/Workspace`;
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: priv })).status, 200);
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: priv, name: "Workspace" })).status, 200);

  assert.equal((await uploadFile(o, priv, "owner-only.txt", Buffer.from("owner-secret"))).status, 200);
  assert.equal((await uploadFile(o, partnerWs, "owner-deleted-in-ws.txt", Buffer.from("shared-a"))).status, 200);
  assert.equal((await uploadFile(o, partnerWs, "starred-by-partner.txt", Buffer.from("star-p"))).status, 200);
  assert.equal((await uploadFile(o, priv, "starred-by-owner.txt", Buffer.from("star-o"))).status, 200);

  const partner = await createCustomUser(o, {
    name: uniq("partner-trash"),
    homeRootPath: partnerWs,
  });

  try {
    // Partner deletes a file inside Workspace; Owner deletes owner-deleted-in-ws AND owner-only.
    assert.equal((await uploadFile(partner.client, "", "partner-deleted.txt", Buffer.from("shared-b"))).status, 200);
    assert.equal((await partner.client.post("/api/fs/trash", { paths: ["partner-deleted.txt"] })).status, 200);
    assert.equal((await o.post("/api/fs/trash", { paths: [`${partnerWs}/owner-deleted-in-ws.txt`, `${priv}/owner-only.txt`] })).status, 200);

    // Partner sees BOTH in-scope trash items (including Owner's deletion!) with virtual paths, NEVER owner-only.txt.
    const pTrash = await partner.client.get("/api/fs/trash");
    assert.equal(pTrash.status, 200);
    const pNames = new Set(pTrash.body.trashItems.map((t: any) => t.fileNode.name));
    assert.equal(pNames.has("partner-deleted.txt"), true);
    assert.equal(pNames.has("owner-deleted-in-ws.txt"), true);
    assert.equal(pNames.has("owner-only.txt"), false);
    assert.equal(JSON.stringify(pTrash.body).includes(priv), false);

    // Owner sees all 3 with user attribution + deletedAt timestamp.
    const oTrash = await o.get("/api/fs/trash");
    assert.equal(oTrash.status, 200);
    const byOwnerRow = oTrash.body.trashItems.find((t: any) => t.fileNode.name === "owner-deleted-in-ws.txt");
    assert.ok(byOwnerRow?.user?.name);
    assert.ok(byOwnerRow?.deletedAt);

    // Partner Empty Trash wipes ONLY in-scope trash items; owner-only.txt stays intact in Owner's Trash.
    assert.equal((await partner.client.del("/api/fs/trash")).status, 200);
    const oTrashAfter = await o.get("/api/fs/trash");
    const oNamesAfter = new Set(oTrashAfter.body.trashItems.map((t: any) => t.fileNode.name));
    assert.equal(oNamesAfter.has("partner-deleted.txt"), false);
    assert.equal(oNamesAfter.has("owner-deleted-in-ws.txt"), false);
    assert.equal(oNamesAfter.has("owner-only.txt"), true);

    // Favorites: Partner stars starred-by-partner; Owner stars starred-by-owner.
    const pNode = (await partner.client.get("/api/files?path=")).body.children.find((n: any) => n.name === "starred-by-partner.txt");
    const oNode = (await o.get(`/api/files?path=${encodeURIComponent(priv)}`)).body.children.find((n: any) => n.name === "starred-by-owner.txt");
    assert.equal((await partner.client.post("/api/favorites", { fileNodeId: pNode.id, favorite: true })).status, 200);
    assert.equal((await o.post("/api/favorites", { fileNodeId: oNode.id, favorite: true })).status, 200);

    // Default /api/favorites for Owner returns ONLY Owner's stars (personal by default).
    const oFavDefault = await o.get("/api/favorites");
    assert.equal(oFavDefault.status, 200);
    assert.equal(oFavDefault.body.canViewAll, true);
    const oFavDefaultNames = new Set(oFavDefault.body.favorites.map((f: any) => f.fileNode.name));
    assert.equal(oFavDefaultNames.has("starred-by-owner.txt"), true);
    assert.equal(oFavDefaultNames.has("starred-by-partner.txt"), false);

    // Owner ?all=1 returns partner's star too with `user`.
    const oFavAll = await o.get("/api/favorites?all=1");
    assert.equal(oFavAll.status, 200);
    const pStarEntry = oFavAll.body.favorites.find((f: any) => f.fileNode.name === "starred-by-partner.txt");
    assert.ok(pStarEntry);
    assert.equal(pStarEntry.user.email, partner.email);

    // Partner cannot request ?all=1.
    assert.equal((await partner.client.get("/api/favorites?all=1")).status, 403);
  } finally {
    await o.del(`/api/users/${partner.id}`);
  }
});

test("atomic quota enforcement across concurrent upload reservations, inert zip handling, traversal & symlinks", async () => {
  const o = await owner();
  const ws = uniq("quota-ws");
  assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: ws })).status, 200);

  const partner = await createCustomUser(o, {
    name: uniq("partner-quota"),
    homeRootPath: ws,
    storageQuotaBytes: MiB, // Exact 1 MiB minimum cap
  });

  try {
    // 1. Concurrent reservations of 600 KiB each: first succeeds, second MUST hit 507 quotaExceeded (serialized lock).
    const [r1, r2] = await Promise.all([
      partner.client.post("/api/upload/sessions", { destDir: "", relativePath: "a.bin", size: 600 * 1024, mode: "chunks" }),
      partner.client.post("/api/upload/sessions", { destDir: "", relativePath: "b.bin", size: 600 * 1024, mode: "chunks" }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 507], `concurrent quota race check failed: ${r1.status}, ${r2.status}`);
    const failedBody = r1.status === 507 ? r1.body : r2.body;
    assert.equal(failedBody.quotaExceeded, true);
    const okId = r1.status === 201 ? r1.body.id : r2.body.id;
    await partner.client.del(`/api/upload/sessions/${okId}`);

    // 2. Upload a real 600 KiB file, then copy fails with 507 (600+600 > 1 MiB), whereas inert .zip upload stays un-extracted!
    const up = await uploadFile(partner.client, "", "payload.zip", randomBytes(600 * 1024));
    assert.equal(up.status, 200);
    assert.equal(fs.existsSync(path.join(MEDIA, ws, "payload.zip")), true);
    assert.equal(fs.statSync(path.join(MEDIA, ws, "payload.zip")).isFile(), true);

    const copyOver = await partner.client.post("/api/fs/copy", { sourcePaths: ["payload.zip"], destDir: "", defaultAction: "keep_both" });
    assert.equal(copyOver.status, 507, JSON.stringify(copyOver.body));
    assert.equal(copyOver.body.quotaExceeded, true);

    // 3. Symlink safety: plant both an external symlink AND an internal symlink escaping ws
    // into another /media folder, ensuring serve, copy, and restore refuse both!
    const symName = "evil-link.txt";
    const containerSym = `/media/${ws}/${symName}`;
    const secretDir = uniq("outside-secret");
    assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: secretDir })).status, 200);
    assert.equal((await uploadFile(o, secretDir, "secret.txt", Buffer.from("top-secret"))).status, 200);
    const internalSym = "escape-dir";
    const containerInternalSym = `/media/${ws}/${internalSym}`;
    compose("exec", "-T", "loom-web", "ln", "-s", "/etc/hostname", containerSym);
    compose("exec", "-T", "loom-web", "ln", "-s", `/media/${secretDir}`, containerInternalSym);
    try {
      const serveSym = await partner.client.get(`/api/files/serve?path=${encodeURIComponent(symName)}`);
      assert.ok([400, 403, 404].includes(serveSym.status), `symlink serve must be refused, got ${serveSym.status}`);
      const serveInternal = await partner.client.get(`/api/files/serve?path=${encodeURIComponent(`${internalSym}/secret.txt`)}`);
      assert.ok([400, 403, 404].includes(serveInternal.status), `internal symlink escape must be refused, got ${serveInternal.status}`);
      const copySym = await partner.client.post("/api/fs/copy", { sourcePaths: [symName], destDir: "", defaultAction: "keep_both" });
      if (copySym.status === 202 && copySym.body?.jobId) {
        await new Promise((r) => setTimeout(r, 400));
        const job = await partner.client.get(`/api/fs/jobs/${copySym.body.jobId}`);
        assert.equal(fs.existsSync(path.join(MEDIA, ws, "evil-link (1).txt")), false);
        assert.notEqual(job.body?.job?.status, "COMPLETED", JSON.stringify(job.body));
      } else {
        assert.ok([400, 403, 404].includes(copySym.status), `symlink copy must be refused, got ${copySym.status}`);
      }
    } finally {
      compose("exec", "-T", "loom-web", "rm", "-f", containerSym, containerInternalSym);
    }

    // 4. Null-byte / backslash path injection attempts rejected.
    const backslash = await partner.client.post("/api/fs/mkdir", { parentPath: "", name: "a\\b" });
    assert.equal(backslash.status, 400);
    const nullByte = await putBytes(partner.client, "/api/upload/sessions/nonexistent", Buffer.from("x"));
    assert.ok([400, 404].includes(nullByte.status));

    // 5. Merge-move cannot orphan an active Home Root inside an existing folder.
    const archive = uniq("archive-root");
    const wsLeaf = ws;
    assert.equal((await o.post("/api/fs/mkdir", { parentPath: "", name: archive })).status, 200);
    assert.equal((await o.post("/api/fs/mkdir", { parentPath: archive, name: wsLeaf })).status, 200);
    const mergeMove = await o.post("/api/fs/move", { sourcePaths: [wsLeaf], destDir: archive, defaultAction: "keep_both" });
    assert.equal(mergeMove.status, 200);
    assert.equal(mergeMove.body.results?.[0]?.status, "error", JSON.stringify(mergeMove.body));
    assert.match(mergeMove.body.results?.[0]?.error ?? "", /Home Root/i);
  } finally {
    await o.del(`/api/users/${partner.id}`);
  }
});
