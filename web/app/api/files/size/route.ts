/** GET /api/files/size?path=... — total size of the files inside a folder. */
import { NextResponse } from "next/server";
import { route, requireUser, forbidden } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { folderStats } from "@/lib/file-ops";

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const realPath = scope.toReal(req.nextUrl.searchParams.get("path"));
  if (!scope.canRead(realPath)) throw forbidden();
  const stats = await folderStats(realPath, scope.acl);
  return NextResponse.json(
    { path: scope.toVirtual(realPath) ?? "", size: stats.size.toString(), files: stats.files, dirs: stats.dirs },
    { headers: { "Cache-Control": "private, max-age=30" } }
  );
});
