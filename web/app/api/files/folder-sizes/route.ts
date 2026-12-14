/**
 * GET /api/files/folder-sizes?path=... — total size and file count of every
 * sub-folder of `path`, in one grouped query (instead of one request per
 * folder tile).
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { route, requireUser, forbidden } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { likeEscape } from "@/lib/fs-guard";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  await scope.ensureHomeRootExists();

  const realPath = scope.toReal(req.nextUrl.searchParams.get("path"));
  if (!scope.canBrowse(realPath)) throw forbidden();

  const prefix = realPath ? realPath + "/" : "";
  const cut = prefix.length + 1;
  const like = realPath ? Prisma.sql`AND "relativePath" LIKE ${likeEscape(realPath) + "/%/%"} ESCAPE '\\'` : Prisma.sql`AND "relativePath" LIKE '%/%' AND "relativePath" NOT LIKE '.LoomTrash/%'`;
  const rows = await prisma.$queryRaw<{ child: string; size: bigint; files: bigint }[]>`
    SELECT split_part(substr("relativePath", ${cut}::int), '/', 1) AS child,
           COALESCE(SUM("size"), 0)::bigint AS size,
           COUNT(*) AS files
    FROM "file_nodes"
    WHERE "inTrash" = false AND "isVisible" = true AND "type" = 'FILE' ${like}
    GROUP BY 1`;
  const sizes: Record<string, { size: string; files: number }> = {};
  for (const r of rows) {
    const rel = prefix + r.child;
    // Never reveal descendant file counts or sizes for traversed-only / partially denied subfolders.
    if (scope.canReadTree(rel)) {
      sizes[r.child] = { size: r.size.toString(), files: Number(r.files) };
    }
  }
  return NextResponse.json({ path: scope.toVirtual(realPath) ?? "", sizes }, { headers: { "Cache-Control": "no-store" } });
});
