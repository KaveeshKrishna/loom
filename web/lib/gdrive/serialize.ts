/**
 * gdrive/serialize.ts — map Google Drive API items to Loom's UI node shape
 * (keeping MIME, dimensions, permissions, Docs export options, and safe URLs).
 */

import type { DriveFile } from "./client";
import type { DriveAccess } from "./permissions";
import {
  DRIVE_FOLDER_MIME,
  DRIVE_SHORTCUT_MIME,
  GOOGLE_WORKSPACE_EXPORTS,
  isGoogleWorkspaceFile,
  safeGoogleWebLink,
} from "./names";

export interface DriveNodeDTO {
  id: string;
  driveAccountId: string;
  driveAccountLabel?: string;
  driveAccountColor?: string;
  name: string;
  relativePath: string; // driveFileId (reused cleanly by MediaViewer/TextViewer adapters)
  parentId?: string | null;
  type: "FILE" | "DIRECTORY";
  mimeType: string;
  size: string | null;
  modifiedAt: string | null;
  createdAt: string | null;
  starred: boolean;
  trashed: boolean;
  shared: boolean;
  isShortcut: boolean;
  shortcutTargetId: string | null;
  shortcutTargetMimeType: string | null;
  isGoogleWorkspace: boolean;
  exportOptions: { mimeType: string; ext: string; label: string }[];
  hasThumbnail: boolean;
  webViewLink: string | null;
  ownerName: string | null;
  mediaInfo: Record<string, unknown> | null;
  permissions: {
    canEdit: boolean;
    canDelete: boolean;
    canDownload: boolean;
    canUpload: boolean;
    canTransfer: boolean;
    canShare: boolean;
    canInspect: boolean;
  };
}

export function serializeDriveFile(
  file: DriveFile,
  access: DriveAccess,
  includeAccountChip = false
): DriveNodeDTO {
  const isShortcut = file.mimeType === DRIVE_SHORTCUT_MIME;
  const effectiveMime = isShortcut ? file.shortcutDetails?.targetMimeType ?? file.mimeType : file.mimeType;
  const isDir = effectiveMime === DRIVE_FOLDER_MIME;
  const isWorkspace = isGoogleWorkspaceFile(effectiveMime);

  const mediaInfo: Record<string, unknown> = {};
  if (file.imageMediaMetadata) {
    if (file.imageMediaMetadata.width) mediaInfo.width = file.imageMediaMetadata.width;
    if (file.imageMediaMetadata.height) mediaInfo.height = file.imageMediaMetadata.height;
    if (file.imageMediaMetadata.cameraMake || file.imageMediaMetadata.cameraModel) {
      mediaInfo.camera = [file.imageMediaMetadata.cameraMake, file.imageMediaMetadata.cameraModel].filter(Boolean).join(" ");
    }
    if (file.imageMediaMetadata.time) mediaInfo.takenAt = file.imageMediaMetadata.time;
  }
  if (file.videoMediaMetadata) {
    if (file.videoMediaMetadata.width) mediaInfo.width = file.videoMediaMetadata.width;
    if (file.videoMediaMetadata.height) mediaInfo.height = file.videoMediaMetadata.height;
    if (file.videoMediaMetadata.durationMillis) {
      mediaInfo.durationSeconds = Number(file.videoMediaMetadata.durationMillis) / 1000;
    }
  }

  return {
    id: file.id,
    driveAccountId: access.account.id,
    ...(includeAccountChip ? { driveAccountLabel: access.account.label, driveAccountColor: access.account.color } : {}),
    name: file.name,
    relativePath: file.id,
    parentId: access.rootFolderId && file.id === access.rootFolderId ? null : file.parents?.[0] ?? null,
    type: isDir ? "DIRECTORY" : "FILE",
    mimeType: effectiveMime || "application/octet-stream",
    size: file.size ?? null,
    modifiedAt: file.modifiedTime ?? null,
    createdAt: file.createdTime ?? null,
    starred: Boolean(file.starred),
    trashed: Boolean(file.trashed),
    shared: Boolean(file.shared),
    isShortcut,
    shortcutTargetId: isShortcut ? file.shortcutDetails?.targetId ?? null : null,
    shortcutTargetMimeType: isShortcut ? file.shortcutDetails?.targetMimeType ?? null : null,
    isGoogleWorkspace: isWorkspace,
    exportOptions: isWorkspace ? GOOGLE_WORKSPACE_EXPORTS[effectiveMime] ?? [] : [],
    hasThumbnail: Boolean(file.thumbnailLink || (effectiveMime && effectiveMime.startsWith("image/") && effectiveMime !== "image/svg+xml")),
    webViewLink: safeGoogleWebLink(file.webViewLink),
    ownerName: !access.rootFolderId ? file.owners?.[0]?.displayName ?? file.owners?.[0]?.emailAddress ?? null : null,
    mediaInfo: Object.keys(mediaInfo).length > 0 ? mediaInfo : null,
    permissions: {
      canEdit: access.canEdit && (file.capabilities?.canRename ?? true),
      canDelete: access.canDelete && (file.capabilities?.canTrash ?? true),
      canDownload: access.canDownload && (file.capabilities?.canDownload ?? true),
      canUpload: access.canUpload && (!isDir || (file.capabilities?.canAddChildren ?? true)),
      canTransfer: access.canTransfer,
      canShare: false, // Loom public share links stay off for Drive in v3.0.0
      canInspect: access.canView,
    },
  };
}
