/**
 * GET /api/gdrive/search?q=...&accountId=...&type=...
 * Unified search across all Google Drive accounts the caller can view.
 * Scoped users (rootFolderId) only receive results proven inside their folder!
 */
import { NextResponse } from "next/server";
import { route, requireUser, badRequest } from "@/lib/http";
import { isInsideDriveRoot, listAccessibleDriveAccess } from "@/lib/gdrive/permissions";
import { listDriveFiles } from "@/lib/gdrive/client";
import { escapeDriveQuery } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const user = await requireUser();
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  const filterAccountId = req.nextUrl.searchParams.get("accountId")?.trim() || null;
  const type = req.nextUrl.searchParams.get("type")?.trim() || "all";
  if (q.length < 1) throw badRequest("Search query is required");
  if (q.length > 200) throw badRequest("Search query is too long");

  const accessible = (await listAccessibleDriveAccess(user)).filter(
    (a) => a.canView && a.account.status === "CONNECTED" && (!filterAccountId || a.account.id === filterAccountId)
  );

  const clauses = [`name contains '${escapeDriveQuery(q)}'`, `trashed = false`];
  if (type === "folders") clauses.push(`mimeType = 'application/vnd.google-apps.folder'`);
  else if (type === "image") clauses.push(`mimeType contains 'image/'`);
  else if (type === "video") clauses.push(`mimeType contains 'video/'`);
  else if (type === "audio") clauses.push(`mimeType contains 'audio/'`);
  else if (type === "document") {
    clauses.push(`(mimeType contains 'document' or mimeType contains 'pdf' or mimeType contains 'text/' or mimeType contains 'sheet' or mimeType contains 'presentation')`);
  }

  const results: ReturnType<typeof serializeDriveFile>[] = [];
  const errors: { accountId: string; label: string; error: string }[] = [];

  await Promise.all(
    accessible.map(async (access) => {
      try {
        const res = await listDriveFiles(access.account.id, {
          q: clauses.join(" and "),
          pageSize: 30,
          orderBy: "modifiedTime desc",
        });
        for (const f of res.files) {
          if (access.rootFolderId) {
            const inside = await isInsideDriveRoot(access.account.id, access.rootFolderId, f.id);
            if (!inside) continue;
          }
          results.push(serializeDriveFile(f, access, true));
        }
      } catch (err) {
        errors.push({ accountId: access.account.id, label: access.account.label, error: (err as Error).message });
      }
    })
  );

  results.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
  return NextResponse.json({ results, errors });
});
