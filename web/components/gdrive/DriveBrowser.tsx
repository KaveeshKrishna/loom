/* eslint-disable @next/next/no-img-element */
"use client";

/**
 * DriveBrowser — full Loom-consistent responsive browser for a single Google
 * Drive account (My Drive, Shared with me, Shared Drives, Starred, Recent, Trash).
 *
 * Uses `usePathname()` (like /files) so static demo exports stay compatible.
 * Reuses Loom's MediaViewer (with ZoomPanStage + Video Zoom + HLS) and supports
 * drag-and-drop chunked resumable uploads, streaming ZIP64 multi-downloads,
 * Docs export pickers, and cross-storage SSD <-> Drive / Drive <-> Drive transfers.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Folder,
  FolderPlus,
  FilePlus,
  Upload,
  Grid,
  List,
  RefreshCw,
  ChevronRight,
  Star,
  Download,
  Trash2,
  RotateCcw,
  Pencil,
  ExternalLink,
  ArrowRightLeft,
  Loader2,
  CloudUpload,
  Check,
  HardDrive,
  FolderLock,
  X,
} from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { useNav } from "@/components/layout/TopBarContext";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";
import { FileIcon } from "@/components/files/FileIcon";
import { pickFolder } from "@/components/files/FolderPicker";
import { MediaViewer, type MediaSourceAdapter } from "@/components/viewer/MediaViewer";
import type { LNode } from "@/lib/client/types";
import { DriveFolderPicker } from "./DriveFolderPicker";

interface DriveItem {
  id: string;
  driveAccountId: string;
  name: string;
  relativePath: string;
  type: "FILE" | "DIRECTORY";
  mimeType: string;
  size: string | null;
  modifiedAt: string | null;
  starred: boolean;
  trashed: boolean;
  isGoogleWorkspace: boolean;
  exportOptions: { mimeType: string; ext: string; label: string }[];
  hasThumbnail: boolean;
  webViewLink: string | null;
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

interface AccountInfo {
  id: string;
  label: string;
  color: string;
  status: string;
  scopedFolder: { id: string; name: string } | null;
  permissions: {
    canView: boolean;
    canDownload: boolean;
    canUpload: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canTransfer: boolean;
  };
}

interface ActiveUpload {
  id: string;
  name: string;
  pct: number;
  status: "uploading" | "done" | "error";
  error?: string;
}

const SECTIONS = [
  { id: "my-drive", label: "My Drive" },
  { id: "shared-with-me", label: "Shared with me" },
  { id: "shared-drives", label: "Shared Drives" },
  { id: "starred", label: "Starred" },
  { id: "recent", label: "Recent" },
  { id: "trash", label: "Trash" },
] as const;

export function DriveBrowser() {
  const pathname = usePathname();
  const router = useRouter();
  const sp = useSearchParams();
  const { setBreadcrumbs } = useNav();

  const accountId = useMemo(() => {
    const m = /^\/drive\/([^/]+)/.exec(pathname ?? "");
    return m ? decodeURIComponent(m[1]) : "";
  }, [pathname]);

  const section = sp.get("section") || "my-drive";
  const folderId = sp.get("folder") || "";

  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [allAccounts, setAllAccounts] = useState<AccountInfo[]>([]);
  const [items, setItems] = useState<DriveItem[]>([]);
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([]);
  const [currentFolderId, setCurrentFolderId] = useState("root");
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [typeFilter, setTypeFilter] = useState("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [viewerIdx, setViewerIdx] = useState<number | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [uploads, setUploads] = useState<ActiveUpload[]>([]);
  const [exportItem, setExportItem] = useState<DriveItem | null>(null);
  const [transferModal, setTransferModal] = useState<{ items: DriveItem[]; mode: "copy" | "move" } | null>(null);
  const [pickDestDrive, setPickDestDrive] = useState<{ accountId: string; label: string; mode: "copy" | "move"; items: DriveItem[] } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadAccounts = useCallback(async () => {
    const res = await fetch("/api/gdrive/accounts");
    if (!res.ok) return;
    const d = await res.json();
    const list: AccountInfo[] = d.accounts ?? [];
    setAllAccounts(list);
    setAccount(list.find((a) => a.id === accountId) ?? null);
  }, [accountId]);

  const loadFiles = useCallback(
    async (appendToken?: string) => {
      if (!accountId) return;
      if (!appendToken) setLoading(true);
      try {
        const q = new URLSearchParams({ section, type: typeFilter });
        if (folderId) q.set("folderId", folderId);
        if (appendToken) q.set("pageToken", appendToken);
        const res = await fetch(`/api/gdrive/accounts/${accountId}/files?${q.toString()}`);
        const d = await res.json();
        if (!res.ok) {
          toast.error(d.error ?? "Failed to load Drive folder");
          return;
        }
        setItems((prev) => (appendToken ? [...prev, ...(d.items ?? [])] : d.items ?? []));
        setCrumbs(d.breadcrumbs ?? []);
        setCurrentFolderId(d.currentFolderId || "root");
        setNextPageToken(d.nextPageToken ?? null);
      } finally {
        setLoading(false);
      }
    },
    [accountId, section, folderId, typeFilter]
  );

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    setSelected(new Set());
    loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Google Drive", href: "/drive" },
      ...(account ? [{ label: account.label, href: `/drive/${account.id}` }] : []),
    ]);
  }, [account, setBreadcrumbs]);

  const navigate = (nextSection: string, nextFolder = "") => {
    const q = new URLSearchParams();
    if (nextSection !== "my-drive") q.set("section", nextSection);
    if (nextFolder && nextFolder !== "root") q.set("folder", nextFolder);
    const qs = q.toString();
    router.push(`/drive/${encodeURIComponent(accountId)}${qs ? `?${qs}` : ""}`);
  };

  // Chunked resumable upload to Google Drive (256 KiB-aligned via server relay)
  const uploadFileList = async (files: FileList | File[]) => {
    if (!account?.permissions.canUpload) {
      toast.error("Upload permission is disabled for this Google Drive.");
      return;
    }
    const list = Array.from(files);
    for (const file of list) {
      const uid = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      setUploads((prev) => [...prev, { id: uid, name: file.name, pct: 0, status: "uploading" }]);
      try {
        const initRes = await fetch(`/api/gdrive/accounts/${accountId}/upload/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            parentId: currentFolderId,
            name: file.name,
            size: file.size,
            mimeType: file.type || undefined,
            lastModified: file.lastModified,
          }),
        });
        const initData = await initRes.json();
        if (!initRes.ok) throw new Error(initData.error ?? "Upload init failed");

        const chunkSize: number = initData.chunkSize || 8 * 1024 * 1024;
        if (file.size === 0) {
          const r = await fetch(`/api/gdrive/accounts/${accountId}/upload/sessions/${initData.sessionId}?offset=0`, {
            method: "PUT",
            body: new Blob([]),
          });
          if (!r.ok) throw new Error("Empty file upload failed");
        } else {
          let offset = 0;
          while (offset < file.size) {
            const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
            const r = await fetch(`/api/gdrive/accounts/${accountId}/upload/sessions/${initData.sessionId}?offset=${offset}`, {
              method: "PUT",
              body: slice,
            });
            const rd = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(rd.error ?? "Chunk upload failed");
            offset = rd.done ? file.size : Number(rd.received ?? offset + slice.size);
            setUploads((prev) => prev.map((u) => (u.id === uid ? { ...u, pct: Math.round((offset / file.size) * 100) } : u)));
          }
        }
        setUploads((prev) => prev.map((u) => (u.id === uid ? { ...u, pct: 100, status: "done" } : u)));
      } catch (err) {
        setUploads((prev) => prev.map((u) => (u.id === uid ? { ...u, status: "error", error: (err as Error).message } : u)));
        toast.error(`${file.name}: ${(err as Error).message}`);
      }
    }
    loadFiles();
  };

  const createFolder = async () => {
    const name = await dialogs.prompt({ title: "New Google Drive folder", placeholder: "Folder name", confirmLabel: "Create" });
    if (!name?.trim()) return;
    const res = await fetch(`/api/gdrive/accounts/${accountId}/folders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentId: currentFolderId, name: name.trim() }),
    });
    const d = await res.json();
    if (!res.ok) toast.error(d.error ?? "Failed to create folder");
    else loadFiles();
  };

  const createTextFile = async () => {
    const name = await dialogs.prompt({ title: "New text / Markdown file", placeholder: "notes.md", confirmLabel: "Create" });
    if (!name?.trim()) return;
    const res = await fetch(`/api/gdrive/accounts/${accountId}/files/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentId: currentFolderId, name: name.trim(), content: "" }),
    });
    const d = await res.json();
    if (!res.ok) toast.error(d.error ?? "Failed to create file");
    else loadFiles();
  };

  const renameItem = async (item: DriveItem) => {
    const name = await dialogs.prompt({ title: "Rename", defaultValue: item.name, confirmLabel: "Rename" });
    if (!name?.trim() || name === item.name) return;
    const res = await fetch(`/api/gdrive/accounts/${accountId}/files/${item.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    });
    if (!res.ok) toast.error("Rename failed");
    else loadFiles();
  };

  const toggleStar = async (item: DriveItem) => {
    const res = await fetch(`/api/gdrive/accounts/${accountId}/files/${item.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ starred: !item.starred }),
    });
    if (res.ok) loadFiles();
  };

  const trashSelected = async (ids: string[]) => {
    const ok = await dialogs.confirm({
      title: `Move ${ids.length} item${ids.length === 1 ? "" : "s"} to Google Drive Trash?`,
      confirmLabel: "Move to Trash",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/gdrive/accounts/${accountId}/trash`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileIds: ids }),
    });
    if (!res.ok) toast.error("Trash failed");
    else {
      setSelected(new Set());
      loadFiles();
    }
  };

  const restoreSelected = async (ids: string[]) => {
    const res = await fetch(`/api/gdrive/accounts/${accountId}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileIds: ids }),
    });
    if (res.ok) {
      setSelected(new Set());
      loadFiles();
    }
  };

  const deleteForever = async (ids: string[]) => {
    const ok = await dialogs.confirm({
      title: `Permanently delete ${ids.length} item${ids.length === 1 ? "" : "s"} from Google Drive?`,
      message: "This cannot be undone.",
      confirmLabel: "Delete forever",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/gdrive/accounts/${accountId}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileIds: ids }),
    });
    if (res.ok) {
      setSelected(new Set());
      loadFiles();
    }
  };

  const downloadZip = async (ids: string[]) => {
    const res = await fetch(`/api/gdrive/accounts/${accountId}/download/zip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileIds: ids, name: `${account?.label ?? "drive"}.zip` }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "ZIP download failed");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${account?.label ?? "drive"}.zip`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runTransferToLocal = async (targetItems: DriveItem[], mode: "copy" | "move") => {
    const dest = await pickFolder({ title: `${mode === "move" ? "Move" : "Copy"} to Loom (Local SSD)`, confirmLabel: mode === "move" ? "Move here" : "Copy here" });
    if (dest === null) return;
    const res = await fetch("/api/gdrive/transfers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        direction: "drive_to_local",
        mode,
        srcDriveAccountId: accountId,
        srcFileIds: targetItems.map((i) => i.id),
        destLocalDir: dest,
      }),
    });
    const d = await res.json();
    if (!res.ok) toast.error(d.error ?? "Transfer failed to start");
    else toast.success(`${mode === "move" ? "Move" : "Copy"} to Local SSD started in background`);
    setTransferModal(null);
  };

  const runTransferToDrive = async (destAccId: string, destFolderId: string, targetItems: DriveItem[], mode: "copy" | "move") => {
    const res = await fetch("/api/gdrive/transfers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        direction: "drive_to_drive",
        mode,
        srcDriveAccountId: accountId,
        srcFileIds: targetItems.map((i) => i.id),
        destDriveAccountId: destAccId,
        destFolderId,
      }),
    });
    const d = await res.json();
    if (!res.ok) toast.error(d.error ?? "Transfer failed");
    else toast.success(`${mode === "move" ? "Move" : "Copy"} started in background`);
    setPickDestDrive(null);
    setTransferModal(null);
  };

  const fileItems = useMemo(() => items.filter((i) => i.type === "FILE"), [items]);
  const viewerNodes: LNode[] = useMemo(
    () =>
      fileItems.map((f) => ({
        id: f.id,
        relativePath: f.id,
        name: f.name,
        type: "FILE",
        mimeType: f.mimeType,
        size: f.size,
        modifiedAt: f.modifiedAt,
        permissions: {
          canEdit: f.permissions.canEdit,
          canDelete: f.permissions.canDelete,
          canShare: false,
          canDownload: f.permissions.canDownload,
          canInspect: f.permissions.canInspect,
        },
      })),
    [fileItems]
  );

  const driveAdapter: MediaSourceAdapter = useMemo(
    () => ({
      sourceLabel: account?.label ?? "Google Drive",
      thumbUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/thumbnail?size=400`,
      previewUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/thumbnail?size=1920`,
      serveUrl: (n, download) => `/api/gdrive/accounts/${accountId}/files/${n.id}/serve${download ? "?download=1" : ""}`,
      hlsProbeUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/hls`,
      hlsManifestUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/hls/manifest.m3u8`,
      textContentUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/content`,
      textSaveUrl: (n) => `/api/gdrive/accounts/${accountId}/files/${n.id}/content`,
      canDownload: (n) => n.permissions?.canDownload !== false,
      canEdit: (n) => n.permissions?.canEdit !== false,
      externalUrl: (n) => items.find((x) => x.id === n.id)?.webViewLink ?? null,
    }),
    [accountId, account?.label, items]
  );

  const visibleSections = account?.scopedFolder ? SECTIONS.filter((s) => s.id === "my-drive" || s.id === "starred" || s.id === "recent") : SECTIONS;
  const selectedItems = items.filter((i) => selected.has(i.id));

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      className="flex flex-col h-full relative"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files") && account?.permissions.canUpload) {
          e.preventDefault();
          setDraggingOver(true);
        }
      }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDraggingOver(false);
        if (e.dataTransfer.files?.length) void uploadFileList(e.dataTransfer.files);
      }}
    >
      {/* Hidden file picker */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) void uploadFileList(e.target.files);
          e.target.value = "";
        }}
      />

      {/* Drop overlay */}
      {draggingOver && (
        <div className="absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)] flex flex-col items-center justify-center gap-2 pointer-events-none">
          <CloudUpload size={40} className="text-[hsl(var(--primary))]" />
          <p className="text-sm font-semibold">Drop files to upload to {account?.label}</p>
        </div>
      )}

      {/* Section Tabs */}
      <div className="flex items-center gap-1 px-4 pt-3 pb-2 border-b overflow-x-auto no-scrollbar shrink-0">
        {visibleSections.map((s) => (
          <button
            key={s.id}
            onClick={() => navigate(s.id)}
            className={cn(
              "px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors",
              section === s.id
                ? "bg-[hsl(var(--primary))] text-white"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
            )}
          >
            {s.label}
          </button>
        ))}
        {account?.scopedFolder && (
          <span className="ml-auto inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/12 text-indigo-600 dark:text-indigo-400 shrink-0">
            <FolderLock size={11} /> Scoped: {account.scopedFolder.name}
          </span>
        )}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b shrink-0">
        <div className="flex items-center gap-1 text-xs overflow-x-auto no-scrollbar min-w-0">
          {crumbs.map((c, idx) => (
            <span key={c.id} className="flex items-center gap-1 shrink-0">
              {idx > 0 && <ChevronRight size={13} className="text-[hsl(var(--muted-foreground))]" />}
              <button
                onClick={() => navigate(section === "shared-drives" ? "shared-drives" : "my-drive", c.id)}
                className={idx === crumbs.length - 1 ? "font-semibold" : "text-[hsl(var(--muted-foreground))] hover:underline"}
              >
                {c.name}
              </button>
            </span>
          ))}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {selected.size > 0 && (
            <div className="flex items-center gap-1 mr-1 pr-2 border-r">
              <span className="text-xs font-medium">{selected.size} selected</span>
              {section === "trash" ? (
                account?.permissions.canDelete && (
                  <>
                    <button onClick={() => restoreSelected([...selected])} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Restore"><RotateCcw size={14} /></button>
                    <button onClick={() => deleteForever([...selected])} className="p-1.5 rounded text-rose-500 hover:bg-rose-500/10" title="Delete forever"><Trash2 size={14} /></button>
                  </>
                )
              ) : (
                <>
                  {account?.permissions.canDownload && (
                    <button onClick={() => downloadZip([...selected])} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Download ZIP"><Download size={14} /></button>
                  )}
                  {account?.permissions.canTransfer && (
                    <button onClick={() => setTransferModal({ items: selectedItems, mode: "copy" })} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Copy/Move to SSD or another Drive"><ArrowRightLeft size={14} /></button>
                  )}
                  {account?.permissions.canDelete && (
                    <button onClick={() => trashSelected([...selected])} className="p-1.5 rounded text-rose-500 hover:bg-rose-500/10" title="Move to Trash"><Trash2 size={14} /></button>
                  )}
                </>
              )}
              <button onClick={() => setSelected(new Set())} className="p-1 rounded hover:bg-[hsl(var(--accent))]"><X size={13} /></button>
            </div>
          )}

          {account?.permissions.canUpload && section !== "trash" && (
            <>
              <button onClick={() => fileInputRef.current?.click()} className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90">
                <Upload size={13} /> Upload
              </button>
              <button onClick={createFolder} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="New folder"><FolderPlus size={14} /></button>
              <button onClick={createTextFile} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="New text file"><FilePlus size={14} /></button>
            </>
          )}

          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="px-2 py-1.5 text-xs bg-[hsl(var(--accent))] border rounded-lg">
            <option value="all">All types</option>
            <option value="folders">Folders</option>
            <option value="image">Photos</option>
            <option value="video">Videos</option>
            <option value="audio">Audio</option>
            <option value="document">Documents</option>
          </select>
          <button onClick={() => setView((v) => (v === "grid" ? "list" : "grid"))} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="Toggle grid/list">
            {view === "grid" ? <List size={14} /> : <Grid size={14} />}
          </button>
          <button onClick={() => loadFiles()} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="Refresh">
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4 pb-24 md:pb-6">
        {loading ? (
          <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-[hsl(var(--muted-foreground))] gap-2 text-center">
            <Folder size={36} className="opacity-40" />
            <p className="text-sm font-medium">This folder is empty</p>
            {account?.permissions.canUpload && section !== "trash" && (
              <p className="text-xs">Drag and drop files here or click <strong>Upload</strong>.</p>
            )}
          </div>
        ) : view === "grid" ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
            {items.map((item) => {
              const isSel = selected.has(item.id);
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    if (item.type === "DIRECTORY") navigate(section === "shared-drives" ? "shared-drives" : "my-drive", item.id);
                    else {
                      const idx = fileItems.findIndex((f) => f.id === item.id);
                      if (idx >= 0) setViewerIdx(idx);
                    }
                  }}
                  className={cn(
                    "group relative rounded-xl border bg-[hsl(var(--card))] overflow-hidden cursor-pointer hover:border-[hsl(var(--primary)/0.5)] transition-all",
                    isSel && "ring-2 ring-[hsl(var(--primary))]"
                  )}
                >
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSelect(item.id);
                    }}
                    className={cn(
                      "absolute top-2 left-2 z-10 w-5 h-5 rounded border flex items-center justify-center transition-opacity bg-[hsl(var(--card)/0.9)]",
                      isSel ? "opacity-100 bg-[hsl(var(--primary))] border-[hsl(var(--primary))] text-white" : "opacity-0 group-hover:opacity-100"
                    )}
                    aria-label="Select item"
                  >
                    {isSel && <Check size={12} />}
                  </button>
                  <div className="aspect-square bg-[hsl(var(--accent)/0.45)] flex items-center justify-center overflow-hidden">
                    {item.type === "FILE" && item.hasThumbnail ? (
                      <img
                        src={`/api/gdrive/accounts/${accountId}/files/${item.id}/thumbnail?size=400`}
                        alt=""
                        loading="lazy"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <FileIcon mimeType={item.mimeType} type={item.type} size={36} name={item.name} />
                    )}
                  </div>
                  <div className="p-2 flex items-center gap-1">
                    <p className="text-xs font-medium truncate flex-1">{item.name}</p>
                    {item.starred && <Star size={11} className="text-amber-500 fill-amber-500 shrink-0" />}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="border rounded-xl divide-y bg-[hsl(var(--card))] overflow-hidden">
            {items.map((item) => {
              const isSel = selected.has(item.id);
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    if (item.type === "DIRECTORY") navigate(section === "shared-drives" ? "shared-drives" : "my-drive", item.id);
                    else {
                      const idx = fileItems.findIndex((f) => f.id === item.id);
                      if (idx >= 0) setViewerIdx(idx);
                    }
                  }}
                  className={cn("flex items-center gap-3 px-3 py-2.5 cursor-pointer hover:bg-[hsl(var(--accent)/0.6)]", isSel && "bg-[hsl(var(--primary)/0.08)]")}
                >
                  <input type="checkbox" checked={isSel} onClick={(e) => e.stopPropagation()} onChange={() => toggleSelect(item.id)} />
                  <FileIcon mimeType={item.mimeType} type={item.type} size={18} name={item.name} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{item.name}</p>
                    <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
                      {item.size ? formatBytes(Number(item.size)) : item.type === "DIRECTORY" ? "Folder" : item.isGoogleWorkspace ? "Google Doc" : ""}
                      {item.modifiedAt ? ` · ${new Date(item.modifiedAt).toLocaleDateString()}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                    {item.permissions.canEdit && (
                      <>
                        <button onClick={() => toggleStar(item)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Star">
                          <Star size={14} className={item.starred ? "text-amber-500 fill-amber-500" : ""} />
                        </button>
                        <button onClick={() => renameItem(item)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Rename">
                          <Pencil size={14} />
                        </button>
                      </>
                    )}
                    {item.permissions.canDownload && item.type === "FILE" && (
                      item.isGoogleWorkspace && item.exportOptions.length > 0 ? (
                        <button onClick={() => setExportItem(item)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Export / Download"><Download size={14} /></button>
                      ) : (
                        <a href={`/api/gdrive/accounts/${accountId}/files/${item.id}/serve?download=1`} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Download"><Download size={14} /></a>
                      )
                    )}
                    {item.permissions.canTransfer && section !== "trash" && (
                      <button onClick={() => setTransferModal({ items: [item], mode: "copy" })} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Copy/Move to SSD or another Drive">
                        <ArrowRightLeft size={14} />
                      </button>
                    )}
                    {item.webViewLink && (
                      <a href={item.webViewLink} target="_blank" rel="noopener noreferrer" className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Open in Google Drive">
                        <ExternalLink size={14} />
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {nextPageToken && (
          <div className="flex justify-center pt-5">
            <button onClick={() => loadFiles(nextPageToken)} className="px-4 py-2 text-xs font-medium border rounded-lg hover:bg-[hsl(var(--accent))]">
              Load more
            </button>
          </div>
        )}
      </div>

      {/* Upload Progress Toast Dock */}
      {uploads.length > 0 && (
        <div className="fixed bottom-4 right-4 z-40 w-72 bg-[hsl(var(--card))] border rounded-xl shadow-2xl p-3 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold">
            <span>Google Drive Uploads</span>
            <button onClick={() => setUploads([])} className="text-[hsl(var(--muted-foreground))] hover:underline font-normal">Clear</button>
          </div>
          {uploads.slice(-4).map((u) => (
            <div key={u.id} className="space-y-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">{u.name}</span>
                <span className="tabular-nums text-[10px] shrink-0">{u.status === "error" ? "Error" : `${u.pct}%`}</span>
              </div>
              <div className="h-1 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                <div className={u.status === "error" ? "h-full bg-rose-500" : u.status === "done" ? "h-full bg-emerald-500" : "h-full bg-[hsl(var(--primary))]"} style={{ width: `${u.pct}%` }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Workspace Docs Export Picker */}
      {exportItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => e.target === e.currentTarget && setExportItem(null)}>
          <div className="bg-[hsl(var(--card))] border rounded-2xl p-5 w-full max-w-xs space-y-3 shadow-2xl">
            <h3 className="text-sm font-semibold">Export &quot;{exportItem.name}&quot;</h3>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">Google limits exported files to 10 MB.</p>
            <div className="space-y-1.5">
              {exportItem.exportOptions.map((opt) => (
                <a
                  key={opt.mimeType}
                  href={`/api/gdrive/accounts/${accountId}/files/${exportItem.id}/serve?download=1&exportMime=${encodeURIComponent(opt.mimeType)}`}
                  onClick={() => setExportItem(null)}
                  className="block w-full px-3 py-2 text-xs rounded-lg border hover:bg-[hsl(var(--accent))]"
                >
                  {opt.label}
                </a>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Cross-storage Transfer Destination Modal */}
      {transferModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => e.target === e.currentTarget && setTransferModal(null)}>
          <div className="bg-[hsl(var(--card))] border rounded-2xl p-5 w-full max-w-sm space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Transfer {transferModal.items.length} item{transferModal.items.length === 1 ? "" : "s"}</h3>
              <button onClick={() => setTransferModal(null)}><X size={16} /></button>
            </div>
            <div className="flex gap-1.5">
              {(["copy", "move"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setTransferModal((t) => (t ? { ...t, mode: m } : null))}
                  className={cn("flex-1 py-1.5 text-xs rounded-lg border font-medium capitalize", transferModal.mode === m ? "bg-[hsl(var(--primary))] text-white border-[hsl(var(--primary))]" : "hover:bg-[hsl(var(--accent))]")}
                >
                  {m}
                </button>
              ))}
            </div>
            <div className="space-y-1.5 max-h-64 overflow-y-auto">
              <button
                onClick={() => runTransferToLocal(transferModal.items, transferModal.mode)}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))]"
              >
                <HardDrive size={15} className="text-[hsl(var(--primary))]" /> Loom Local SSD…
              </button>
              {allAccounts.filter((a) => a.id !== accountId && a.permissions.canUpload && a.permissions.canTransfer).map((a) => (
                <button
                  key={a.id}
                  onClick={() => setPickDestDrive({ accountId: a.id, label: a.label, mode: transferModal.mode, items: transferModal.items })}
                  className="w-full flex items-center gap-2.5 px-3 py-2.5 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))]"
                >
                  <CloudUpload size={15} className="text-sky-500" /> {a.label}…
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {pickDestDrive && (
        <DriveFolderPicker
          accountId={pickDestDrive.accountId}
          title={`${pickDestDrive.mode === "move" ? "Move" : "Copy"} to ${pickDestDrive.label}`}
          onCancel={() => setPickDestDrive(null)}
          onPick={(fid) => runTransferToDrive(pickDestDrive.accountId, fid, pickDestDrive.items, pickDestDrive.mode)}
        />
      )}

      {viewerIdx !== null && (
        <MediaViewer
          nodes={viewerNodes}
          index={viewerIdx}
          onIndexChange={setViewerIdx}
          onClose={() => setViewerIdx(null)}
          adapter={driveAdapter}
        />
      )}
    </div>
  );
}
