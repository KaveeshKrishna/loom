/**
 * GET /api/gdrive/accounts/:id/files?section=&folderId=&q=&sort=&dir=&type=&pageToken=
 * Lists a Google Drive section or folder with breadcrumbs and strict rootFolderId scoping.
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import {
  assertInsideDriveRoot,
  buildDriveBreadcrumbs,
  isInsideDriveRoot,
  requireDrivePerm,
} from "@/lib/gdrive/permissions";
import { listDriveFiles, listSharedDrives } from "@/lib/gdrive/client";
import { DRIVE_FOLDER_MIME, escapeDriveQuery, isValidDriveId } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const ORDER_MAP: Record<string, string> = {
  name: "folder,name_natural",
  modified: "folder,modifiedTime",
  size: "folder,quotaBytesUsed",
  type: "folder,mimeType",
};

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "view");
  const sp = req.nextUrl.searchParams;

  const section = sp.get("section") || "my-drive";
  const rawFolder = sp.get("folderId");
  const search = (sp.get("q") ?? "").trim();
  const sort = sp.get("sort") || "name";
  const dir = sp.get("dir") === "desc" ? " desc" : "";
  const type = sp.get("type") || "all";
  const pageToken = sp.get("pageToken") || undefined;

  // Scoped non-owners are strictly locked to their rootFolderId subtree.
  if (access.rootFolderId && (section === "shared-with-me" || section === "shared-drives" || section === "trash")) {
    return NextResponse.json({
      items: [],
      sharedDrives: [],
      breadcrumbs: [{ id: access.rootFolderId, name: access.rootFolderName ?? access.account.label }],
      nextPageToken: null,
      scopedRestricted: true,
    });
  }

  if (section === "shared-drives" && !rawFolder) {
    const drives = await listSharedDrives(id);
    return NextResponse.json({
      items: drives.map((d) => ({
        id: d.id,
        driveAccountId: id,
        name: d.name,
        relativePath: d.id,
        type: "DIRECTORY",
        mimeType: DRIVE_FOLDER_MIME,
        size: null,
        modifiedAt: null,
        createdAt: null,
        starred: false,
        trashed: false,
        shared: true,
        isShortcut: false,
        shortcutTargetId: null,
        shortcutTargetMimeType: null,
        isGoogleWorkspace: false,
        exportOptions: [],
        hasThumbnail: false,
        webViewLink: null,
        ownerName: "Shared Drive",
        mediaInfo: null,
        permissions: {
          canEdit: access.canEdit,
          canDelete: access.canDelete,
          canDownload: access.canDownload,
          canUpload: access.canUpload,
          canTransfer: access.canTransfer,
          canShare: false,
          canInspect: true,
        },
      })),
      sharedDrives: drives,
      breadcrumbs: [{ id: "shared-drives", name: "Shared Drives" }],
      nextPageToken: null,
    });
  }

  const effectiveFolder =
    rawFolder && isValidDriveId(rawFolder)
      ? rawFolder
      : access.rootFolderId ?? (section === "my-drive" ? "root" : null);

  if (effectiveFolder && access.rootFolderId) {
    await assertInsideDriveRoot(access, effectiveFolder);
  }

  const clauses: string[] = [];
  if (section === "trash") {
    clauses.push("trashed = true");
  } else {
    clauses.push("trashed = false");
    if (search) {
      clauses.push(`name contains '${escapeDriveQuery(search)}'`);
      if (effectiveFolder && section === "my-drive" && !access.rootFolderId) {
        clauses.push(`'${escapeDriveQuery(effectiveFolder)}' in parents`);
      }
    } else if (section === "shared-with-me" && !rawFolder) {
      clauses.push("sharedWithMe = true");
    } else if (section === "starred" && !rawFolder) {
      clauses.push("starred = true");
    } else if (section === "recent" && !rawFolder) {
      clauses.push(`mimeType != '${DRIVE_FOLDER_MIME}'`);
    } else if (effectiveFolder) {
      clauses.push(`'${escapeDriveQuery(effectiveFolder)}' in parents`);
    }
  }

  if (type === "folders") clauses.push(`mimeType = '${DRIVE_FOLDER_MIME}'`);
  else if (type === "image") clauses.push("mimeType contains 'image/'");
  else if (type === "video") clauses.push("mimeType contains 'video/'");
  else if (type === "audio") clauses.push("mimeType contains 'audio/'");
  else if (type === "document") {
    clauses.push("(mimeType contains 'document' or mimeType contains 'pdf' or mimeType contains 'text/' or mimeType contains 'sheet' or mimeType contains 'presentation')");
  }

  const orderBy =
    section === "recent" && !rawFolder
      ? "viewedByMeTime desc,modifiedTime desc"
      : `${ORDER_MAP[sort] ?? ORDER_MAP.name}${dir}`;

  if (section === "trash") {
    // Google Drive's `trashed = true` query returns descendants of trashed folders too.
    // Fetch pages (bounded) and show only top-level trashed roots — matching Google Drive's own Trash UI.
    const allTrashed = [];
    let tok: string | undefined = pageToken;
    for (let page = 0; page < 5; page++) {
      const batch = await listDriveFiles(id, {
        q: clauses.join(" and "),
        pageSize: 500,
        pageToken: tok,
        orderBy,
      });
      allTrashed.push(...batch.files);
      tok = batch.nextPageToken;
      if (!tok) break;
    }
    const trashedIds = new Set(allTrashed.map((f) => f.id));
    const topLevelTrashed = allTrashed.filter(
      (f) => f.explicitlyTrashed !== false && !(f.parents?.some((p) => trashedIds.has(p)))
    );
    const items = topLevelTrashed.map((f) => serializeDriveFile(f, access));
    return NextResponse.json({
      items,
      breadcrumbs: [{ id: "trash", name: "Trash" }],
      nextPageToken: tok ?? null,
      currentFolderId: "root",
    });
  }

  const data = await listDriveFiles(id, {
    q: clauses.join(" and "),
    pageSize: 100,
    pageToken,
    orderBy,
  });

  const filtered = [];
  for (const f of data.files) {
    if (access.rootFolderId && (section === "starred" || section === "recent" || search)) {
      if (!(await isInsideDriveRoot(id, access.rootFolderId, f.id))) continue;
    }
    filtered.push(serializeDriveFile(f, access));
  }

  const breadcrumbs =
    effectiveFolder && (section === "my-drive" || section === "shared-drives" || rawFolder)
      ? await buildDriveBreadcrumbs(access, effectiveFolder)
      : [
          {
            id: section,
            name:
              section === "shared-with-me"
                ? "Shared with me"
                : section === "starred"
                  ? "Starred"
                  : section === "recent"
                    ? "Recent"
                    : section === "trash"
                      ? "Trash"
                      : access.rootFolderName ?? "My Drive",
          },
        ];

  return NextResponse.json({
    items: filtered,
    breadcrumbs,
    nextPageToken: data.nextPageToken ?? null,
    currentFolderId: effectiveFolder ?? "root",
  });
});
