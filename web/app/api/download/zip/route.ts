/**
 * POST /api/download/zip (form or JSON: path=... repeated)
 * Streams the chosen files/folders as one ZIP. Permission rules are applied
 * to every entry; items the user can't read are silently left out.
 */
import { route, requireUser, badRequest, forbidden } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { resolveMediaPath } from "@/lib/fs-guard";
import { zipResponse, uniqueZipNames } from "@/lib/zip";
import { prisma } from "@/lib/prisma";

export const POST = route(async (req) => {
  const user = await requireUser();
  let raw: unknown[] = [];
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await req.json().catch(() => ({}));
    raw = Array.isArray(body.paths) ? body.paths : [];
  } else {
    const form = await req.formData();
    raw = form.getAll("path");
  }
  const scope = await getUserScope(user);
  const paths = [...new Set(raw.map((p) => scope.toReal(p)))].slice(0, 1000);
  if (paths.length === 0) throw badRequest("Nothing to download");

  const allowed = paths.filter((p) => scope.canBrowse(p));
  if (allowed.length === 0) throw forbidden();
  for (const p of allowed) await resolveMediaPath(p, true);

  const date = new Date().toISOString().slice(0, 10);
  const firstVirtual = scope.toVirtual(allowed[0]);
  const name = allowed.length === 1 ? `${(firstVirtual || "Home").split("/").pop() || "Home"}.zip` : `Loom ${date}.zip`;
  await prisma.auditLog.create({ data: { userId: user.id, action: "DOWNLOAD_ZIP", details: { paths: allowed.slice(0, 50), count: allowed.length } } });
  return zipResponse(
    uniqueZipNames(allowed),
    name,
    (rel, isDir) => (isDir ? scope.canBrowse(rel) : scope.canRead(rel)),
    { ownerKey: user.id, signal: req.signal }
  );
});
