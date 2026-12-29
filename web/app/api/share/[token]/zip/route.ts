/** GET /api/share/:token/zip?path= — download a shared folder (or part of it) as a ZIP. */
import fs from "fs/promises";
import { route, forbidden, badRequest, notFound } from "@/lib/http";
import { requireUnlockedShare, sharedPath, recordShareAccess } from "@/lib/shares";
import { getAcl } from "@/lib/acl";
import { prisma } from "@/lib/prisma";
import { resolveMediaPath } from "@/lib/fs-guard";
import { zipResponse } from "@/lib/zip";

export const GET = route<{ params: Promise<{ token: string }> }>(async (req, { params }) => {
  const { link, root } = await requireUnlockedShare((await params).token);
  if (!link.allowDownload) throw forbidden("Downloads are disabled for this link");
  const rel = sharedPath(root, new URL(req.url).searchParams.get("path"));
  const creator = await prisma.user.findUniqueOrThrow({
    where: { id: link.createdById },
    select: { id: true, role: true, homeRootPath: true },
  });
  const acl = await getAcl(creator);
  if (!acl.canAccessTree(rel)) throw forbidden("Access denied");
  const abs = await resolveMediaPath(rel, true).catch(() => {
    throw notFound("Shared item not found");
  });
  const st = await fs.lstat(abs).catch(() => null);
  if (!st || st.isSymbolicLink()) throw badRequest("Invalid shared target");
  await recordShareAccess(link.id);
  const name = rel.split("/").pop() || "Shared";
  const res = await zipResponse([{ rel, nameInZip: name }], `${name}.zip`, (r, isDir) => (isDir ? acl.canTraverse(r) : acl.canAccess(r)), {
    ownerKey: `share|${link.id}`,
    signal: req.signal,
  });
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
});
