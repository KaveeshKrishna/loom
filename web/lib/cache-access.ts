/**
 * cache-access.ts — serve files from /cache (thumbnails, previews) only to
 * users allowed to see at least one file with that content.
 */
import fs from "fs/promises";
import path from "path";
import { prisma } from "./prisma";
import type { AclEvaluator } from "./acl";
import { forbidden, notFound, badRequest } from "./http";

export const CACHE_ROOT = process.env.CACHE_ROOT ?? "/cache";

/** Extract the ContentIdentity id from a cache-relative path. */
export function contentIdFromCachePath(rel: string): string | null {
  const m =
    /^(?:thumbnails|previews)\/(?:video-)?([a-z0-9]+)_[a-z0-9]+\.[a-z0-9]+$/i.exec(rel) ??
    /^videos\/([a-z0-9]+)\//i.exec(rel);
  return m ? m[1] : null;
}

/** Validate a cache path and return its absolute location. */
export async function resolveCachePath(rawSegments: string[], acl: AclEvaluator): Promise<string> {
  if (rawSegments.some((s) => s.includes("\\") || s.includes("\0"))) throw badRequest("Invalid path");
  const rel = rawSegments.filter((s) => s && s !== ".").join("/");
  if (!rel || rel.split("/").includes("..")) throw badRequest("Invalid path");
  const cacheRootReal = await fs.realpath(CACHE_ROOT).catch(() => path.resolve(CACHE_ROOT));
  const abs = path.resolve(cacheRootReal, rel);
  if (!abs.startsWith(cacheRootReal + path.sep)) throw badRequest("Invalid path");
  const st = await fs.lstat(abs).catch(() => null);
  if (st?.isSymbolicLink()) throw badRequest("Invalid path");
  if (st) {
    const absReal = await fs.realpath(abs).catch(() => abs);
    if (!absReal.startsWith(cacheRootReal + path.sep)) throw badRequest("Invalid path");
  }

  if (!acl.isOwner) {
    const ciId = contentIdFromCachePath(rel);
    if (!ciId) throw forbidden();
    const allowed = await (async () => {
      let cursor: string | undefined;
      let sawAny = false;
      while (true) {
        const nodes = await prisma.fileNode.findMany({
          where: {
            contentIdentityId: ciId,
            ...(acl.homeRootPath
              ? {
                  OR: [
                    { inTrash: false, relativePath: { startsWith: acl.homeRootPath + "/" } },
                    { inTrash: true, trashItem: { originalPath: { startsWith: acl.homeRootPath + "/" } } },
                  ],
                }
              : {}),
          },
          select: { id: true, relativePath: true, inTrash: true, trashItem: { select: { originalPath: true } } },
          orderBy: { id: "asc" },
          take: 500,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (nodes.length === 0) break;
        sawAny = true;
        if (
          nodes.some((n) =>
            n.inTrash
              ? Boolean(n.trashItem?.originalPath && acl.canAccessTree(n.trashItem.originalPath))
              : acl.canAccess(n.relativePath)
          )
        ) {
          return true;
        }
        if (nodes.length < 500) break;
        cursor = nodes[nodes.length - 1].id;
      }
      if (!sawAny) throw notFound();
      return false;
    })();
    if (!allowed) throw forbidden();
  }
  return abs;
}
