/**
 * gdrive/names.ts — safe Drive naming, query escaping, Google Workspace export
 * MIME mapping, and strict URL/host allowlists.
 */

export const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
export const DRIVE_SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

export const DRIVE_COLORS = ["sky", "indigo", "emerald", "amber", "rose", "violet", "slate"] as const;
export type DriveColor = (typeof DRIVE_COLORS)[number];

/** Maximum output size enforced by Google Drive's `files.export` API. */
export const GOOGLE_EXPORT_MAX_BYTES = 10 * 1024 * 1024;

export interface ExportOption {
  mimeType: string;
  ext: string;
  label: string;
}

export const GOOGLE_WORKSPACE_EXPORTS: Record<string, ExportOption[]> = {
  "application/vnd.google-apps.document": [
    { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: ".docx", label: "Word (.docx)" },
    { mimeType: "application/pdf", ext: ".pdf", label: "PDF (.pdf)" },
    { mimeType: "text/plain", ext: ".txt", label: "Plain text (.txt)" },
    { mimeType: "text/markdown", ext: ".md", label: "Markdown (.md)" },
  ],
  "application/vnd.google-apps.spreadsheet": [
    { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: ".xlsx", label: "Excel (.xlsx)" },
    { mimeType: "text/csv", ext: ".csv", label: "CSV (.csv)" },
    { mimeType: "application/pdf", ext: ".pdf", label: "PDF (.pdf)" },
  ],
  "application/vnd.google-apps.presentation": [
    { mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: ".pptx", label: "PowerPoint (.pptx)" },
    { mimeType: "application/pdf", ext: ".pdf", label: "PDF (.pdf)" },
  ],
  "application/vnd.google-apps.drawing": [
    { mimeType: "image/png", ext: ".png", label: "PNG (.png)" },
    { mimeType: "application/pdf", ext: ".pdf", label: "PDF (.pdf)" },
  ],
};

export function isGoogleWorkspaceFile(mimeType: string | null | undefined): boolean {
  return Boolean(mimeType && mimeType.startsWith("application/vnd.google-apps.") && mimeType !== DRIVE_FOLDER_MIME && mimeType !== DRIVE_SHORTCUT_MIME);
}

export function defaultExportFor(mimeType: string): ExportOption | null {
  const list = GOOGLE_WORKSPACE_EXPORTS[mimeType];
  return list?.[0] ?? null;
}

export function exportOptionFor(mimeType: string, requestedMime?: string | null): ExportOption | null {
  const list = GOOGLE_WORKSPACE_EXPORTS[mimeType];
  if (!list || list.length === 0) return null;
  if (!requestedMime) return list[0];
  return list.find((o) => o.mimeType === requestedMime) ?? list[0];
}

export function ensureExportExtension(name: string, ext: string): string {
  return name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`;
}

/** Escape user-supplied text before embedding inside a Google Drive API `q` string literal. */
export function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/[\r\n\0]/g, " ");
}

/** Validate a Google Drive file/folder ID strictly (prevents path/query injection). */
export function isValidDriveId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  return id === "root" || /^[A-Za-z0-9_-]{3,160}$/.test(id);
}

/** Sanitize a Google Drive filename before writing it onto local disk (exFAT-safe). */
export function sanitizeLocalFilename(rawName: string): string {
  let name = rawName
    .replace(/[\0\x01-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\/\\:*?"<>|]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!name || name === "." || name === "..") name = "unnamed";
  // Prevent collisions with Loom's internal folders/temp files on disk.
  if (name === ".LoomTrash" || name === ".tmp-upload" || name.startsWith(".loom-tmp-")) name = `_${name}`;
  // Windows/exFAT reserved device names
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = `_${name}`;
  if (name.length > 220) {
    const dot = name.lastIndexOf(".");
    if (dot > 0 && name.length - dot <= 16) {
      const ext = name.slice(dot);
      name = name.slice(0, 220 - ext.length) + ext;
    } else {
      name = name.slice(0, 220);
    }
  }
  return name;
}

/** Validate a Drive name used when creating/renaming inside Google Drive. */
export function validateDriveName(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Name is required");
  const name = raw.replace(/[\0\x01-\x1f\x7f]/g, "").trim();
  if (!name || name.length > 255) throw new Error("Name must be 1–255 characters");
  return name;
}

/** Append Windows-style " (1)" before extension when a duplicate name exists. */
export function uniqueNameWithCounter(baseName: string, existingNames: Set<string>): string {
  if (!existingNames.has(baseName)) return baseName;
  const dot = baseName.lastIndexOf(".");
  const hasExt = dot > 0 && dot < baseName.length - 1;
  const stem = hasExt ? baseName.slice(0, dot) : baseName;
  const ext = hasExt ? baseName.slice(dot) : "";
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** Allowlist external Google Drive viewer links before exposing to the browser. */
export function safeGoogleWebLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    const h = parsed.hostname.toLowerCase();
    if (h === "drive.google.com" || h === "docs.google.com") return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

/** Allowlist redirect/API hosts contacted server-side (SSRF prevention). */
export function isAllowedGoogleHost(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase();
    return (
      h === "www.googleapis.com" ||
      h === "oauth2.googleapis.com" ||
      h === "accounts.google.com" ||
      h === "openidconnect.googleapis.com" ||
      h.endsWith(".googleapis.com") ||
      h.endsWith(".googleusercontent.com")
    );
  } catch {
    return false;
  }
}
