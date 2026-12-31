/* eslint-disable @next/next/no-img-element */
"use client";

/**
 * DriveBrowser — full Loom-consistent responsive browser for a single Google
 * Drive account (My Drive, Shared with me, Shared Drives, Starred, Recent, Trash).
 *
 * Uses `useDriveActivity()` so resumable uploads and GDRIVE_* transfers survive
 * tab/folder/account switches, shared `<Dialog>` modals immune to drag-out close,
 * `<Menu>` right-click / long-press / kebab context menus, Ctrl/Shift/Ctrl+A
 * multi-select, streaming hidden-form ZIP64 multi-downloads, bounded-concurrency
 * bulk operations with live spinners & optimistic rollback, and Loom's MediaViewer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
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
  Lock,
  MoreVertical,
  Copy,
  FolderInput,
  Info,
  CheckSquare,
  AlertTriangle,
  ArchiveRestore,
  X,
} from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { useNav } from "@/components/layout/TopBarContext";
import { toast } from "@/components/ui/Toaster";
import { dialogs, Dialog } from "@/components/ui/Dialog";
import { FileIcon } from "@/components/files/FileIcon";
import { Menu, type MenuItem } from "@/components/files/Menu";
import { nativeDownload, useNativeLocation } from "@/lib/client/native";
import { pickFolder } from "@/components/files/FolderPicker";
import { MediaViewer, type MediaSourceAdapter } from "@/components/viewer/MediaViewer";
import type { LNode } from "@/lib/client/types";
import { DriveFolderPicker } from "./DriveFolderPicker";
import { DriveAvatar } from "./DriveAvatar";
import { HelpTriggerButton } from "@/components/help/HelpGuide";
import { ensureExportExtension } from "@/lib/gdrive/names";
import { useDirChanges } from "@/lib/client/live";
import { startGoogleOAuthFlow } from "@/lib/gdrive/client-oauth";
import { useDriveActivity } from "./DriveActivityContext";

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
  avatarUrl?: string | null;
  email?: string | null;
  status: string;
  scopedFolder: { id: string; name: string } | null;
  permissions: {
    isOwner?: boolean;
    canView: boolean;
    canDownload: boolean;
    canUpload: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canTransfer: boolean;
    canManage?: boolean;
  };
}

const SECTIONS = [
  { id: "my-drive", label: "My Drive" },
  { id: "shared-with-me", label: "Shared with me" },
  { id: "shared-drives", label: "Shared Drives" },
  { id: "starred", label: "Starred" },
  { id: "recent", label: "Recent" },
  { id: "trash", label: "Trash" },
] as const;

type SortKey = "name" | "modified" | "size";

async function runBounded<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<{ ok: number; fail: number; firstError?: string }> {
  let ok = 0;
  let fail = 0;
  let firstError: string | undefined;
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      try {
        await fn(cur);
        ok++;
      } catch (e) {
        fail++;
        if (!firstError) firstError = (e as Error).message;
      }
    }
  });
  await Promise.all(workers);
  return { ok, fail, firstError };
}

function submitStreamingZipForm(accountId: string, fileIds: string[], name: string) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = `/api/gdrive/accounts/${encodeURIComponent(accountId)}/download/zip`;
  form.style.display = "none";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "payload";
  input.value = JSON.stringify({ fileIds, name });
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  setTimeout(() => form.remove(), 2000);
}

export function DriveBrowser() {
  const pathname = usePathname();
  const router = useRouter();
  const sp = useSearchParams();
  const { setBreadcrumbs } = useNav();
  const { enqueueDriveUploads } = useDriveActivity();

  const accountId = useMemo(() => {
    const m = /^\/drive\/([^/]+)/.exec(pathname ?? "");
    return m ? decodeURIComponent(m[1]) : "";
  }, [pathname]);

  const section = sp.get("section") || "my-drive";
  const folderId = sp.get("folder") || "";
  const highlightId = sp.get("highlight") || "";

  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [allAccounts, setAllAccounts] = useState<AccountInfo[]>([]);
  const [items, setItems] = useState<DriveItem[]>([]);
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([]);
  const [currentFolderId, setCurrentFolderId] = useState("root");
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [typeFilter, setTypeFilter] = useState("all");
  const [sortBy, setSortBy] = useState<SortKey>("name");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [lastSelectedIdx, setLastSelectedIdx] = useState<number | null>(null);
  const [viewerIdx, setViewerIdx] = useState<number | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);

  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; item: DriveItem } | null>(null);
  const [inlineRename, setInlineRename] = useState<{ id: string; value: string } | null>(null);
  const [detailsItem, setDetailsItem] = useState<DriveItem | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ files: { file: File; relPath: string }[]; encrypt: boolean; conflict: "keep" | "replace" | "skip" } | null>(null);
  const [exportItem, setExportItem] = useState<DriveItem | null>(null);
  const [transferModal, setTransferModal] = useState<{ items: DriveItem[]; mode: "copy" | "move" } | null>(null);
  const [pickSameDrive, setPickSameDrive] = useState<{ mode: "copy" | "move"; items: DriveItem[] } | null>(null);
  const [pickDestDrive, setPickDestDrive] = useState<{ accountId: string; label: string; mode: "copy" | "move"; items: DriveItem[] } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const renameDoneRef = useRef(false);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  const canCreateHere = Boolean(
    account?.permissions.canUpload && (section === "my-drive" || (section === "shared-drives" && Boolean(folderId)))
  );
  useNativeLocation(null, canCreateHere, accountId ? { accountId, folderId: currentFolderId || "root" } : undefined);

  const loadAccounts = useCallback(async () => {
    try {
      const res = await fetch("/api/gdrive/accounts", { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      const list: AccountInfo[] = d.accounts ?? [];
      setAllAccounts(list);
      setAccount(list.find((a) => a.id === accountId) ?? null);
    } catch {
      /* handled in loadFiles */
    }
  }, [accountId]);

  const loadFiles = useCallback(
    async (appendToken?: string) => {
      if (!accountId) return;
      loadAbortRef.current?.abort();
      const ctrl = new AbortController();
      loadAbortRef.current = ctrl;
      if (!appendToken) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const q = new URLSearchParams({ section, type: typeFilter });
        if (folderId) q.set("folderId", folderId);
        if (appendToken) q.set("pageToken", appendToken);
        const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files?${q.toString()}`, { cache: "no-store", signal: ctrl.signal });
        const d = await res.json().catch(() => ({}));
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          const msg = d.error ?? `Failed to load Drive folder (${res.status})`;
          if (!appendToken) setLoadError(msg);
          toast.error(msg);
          return;
        }
        setItems((prev) => (appendToken ? [...prev, ...(d.items ?? [])] : d.items ?? []));
        setCrumbs(d.breadcrumbs ?? []);
        setCurrentFolderId(d.currentFolderId || "root");
        setNextPageToken(d.nextPageToken ?? null);
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || ctrl.signal.aborted) return;
        const msg = "Network error loading Google Drive folder.";
        if (!appendToken) setLoadError(msg);
        toast.error(msg);
      } finally {
        if (loadAbortRef.current === ctrl) setLoading(false);
      }
    },
    [accountId, section, folderId, typeFilter]
  );

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    setSelected(new Set());
    setLastSelectedIdx(null);
    setInlineRename(null);
    void loadFiles();
  }, [loadFiles]);

  // Refresh automatically when background Drive uploads/transfers or server Drive events finish.
  useDirChanges("__gdrive__", () => {
    void loadFiles();
    void loadAccounts();
  }, 400);

  useEffect(() => {
    const onRefresh = () => {
      void loadFiles();
      void loadAccounts();
    };
    window.addEventListener("loom-refresh", onRefresh);
    return () => window.removeEventListener("loom-refresh", onRefresh);
  }, [loadFiles, loadAccounts]);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Google Drive", href: "/drive" },
      ...(account ? [{ label: account.label, href: `/drive/${account.id}` }] : []),
    ]);
  }, [account, setBreadcrumbs]);

  // Sort displayed items cleanly (folders first).
  const sortedItems = useMemo(() => {
    const copy = [...items];
    copy.sort((a, b) => {
      if (a.type !== b.type) return a.type === "DIRECTORY" ? -1 : 1;
      if (sortBy === "modified") {
        const ta = a.modifiedAt ? new Date(a.modifiedAt).getTime() : 0;
        const tb = b.modifiedAt ? new Date(b.modifiedAt).getTime() : 0;
        return tb - ta;
      }
      if (sortBy === "size") {
        return Number(b.size ?? 0) - Number(a.size ?? 0);
      }
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
    return copy;
  }, [items, sortBy]);

  // Keyboard shortcuts: Ctrl/Cmd+A select all, Escape clears selection, Delete trashes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (viewerIdx !== null || inlineRename || detailsItem || pendingConfirm || exportItem || transferModal || pickSameDrive || pickDestDrive) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [role=dialog], [role=menu]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && sortedItems.length > 0) {
        e.preventDefault();
        setSelected(new Set(sortedItems.map((i) => i.id)));
      } else if (e.key === "Escape" && selected.size > 0) {
        setSelected(new Set());
      } else if (e.key === "Delete" && selected.size > 0 && account?.permissions.canDelete) {
        e.preventDefault();
        if (section === "trash") void deleteForever([...selected]);
        else void trashSelected([...selected]);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortedItems, selected, viewerIdx, inlineRename, detailsItem, pendingConfirm, exportItem, transferModal, pickSameDrive, pickDestDrive, account, section]);

  // Highlight & scroll into view when opened from unified Drive search.
  useEffect(() => {
    if (!highlightId || loading || items.length === 0) return;
    setSelected(new Set([highlightId]));
    const el = document.querySelector(`[data-drive-id="${CSS.escape(highlightId)}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlightId, loading, items]);

  const navigate = (nextSection: string, nextFolder = "") => {
    const q = new URLSearchParams();
    if (nextSection !== "my-drive") q.set("section", nextSection);
    if (nextFolder && nextFolder !== "root") q.set("folder", nextFolder);
    const qs = q.toString();
    router.push(`/drive/${encodeURIComponent(accountId)}${qs ? `?${qs}` : ""}`);
  };

  const markBusy = (ids: string[], on: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const reconnectAccount = async () => {
    await startGoogleOAuthFlow({
      payload: { reconnectAccountId: accountId, returnTo: "/drive" },
      onComplete: () => void loadFiles(),
    });
  };

  const queueFilesForConfirm = (files: { file: File; relPath: string }[]) => {
    if (!canCreateHere) {
      toast.error("Uploads are only available in My Drive or Shared Drives with upload permission.");
      return;
    }
    if (!files.length) return;
    setPendingConfirm({ files, encrypt: false, conflict: "keep" }); // Encrypt unchecked by default!
  };

  const startConfirmedUploads = async () => {
    if (!pendingConfirm || !account) return;
    const { files, encrypt, conflict } = pendingConfirm;
    setPendingConfirm(null);
    await enqueueDriveUploads({
      accountId,
      accountLabel: account.label,
      parentId: currentFolderId,
      files,
      conflict,
      encrypt,
      onBatchDone: () => void loadFiles(),
    });
  };

  const uploadFileList = (files: FileList | File[]) => {
    queueFilesForConfirm(Array.from(files).map((f) => ({ file: f, relPath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name })));
  };

  const collectDroppedEntries = async (dt: DataTransfer): Promise<{ file: File; relPath: string }[]> => {
    const out: { file: File; relPath: string }[] = [];
    const readEntry = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
      if (entry.isFile) {
        const f = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
        out.push({ file: f, relPath: prefix ? `${prefix}/${f.name}` : f.name });
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        const readAll = async (): Promise<void> => {
          const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) return;
          for (const child of batch) await readEntry(child, nextPrefix);
          await readAll();
        };
        await readAll();
      }
    };
    const dtItems = Array.from(dt.items ?? []);
    const entries = dtItems.map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => Boolean(e));
    if (entries.length) {
      for (const e of entries) await readEntry(e, "");
      return out;
    }
    return Array.from(dt.files ?? []).map((f) => ({ file: f, relPath: f.name }));
  };

  const createFolder = async () => {
    const name = await dialogs.prompt({ title: "New Google Drive folder", placeholder: "Folder name", confirmLabel: "Create" });
    if (!name?.trim()) return;
    const tid = toast.loading(`Creating "${name.trim()}"…`);
    const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/folders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentId: currentFolderId, name: name.trim() }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.update(tid, "error", d.error ?? "Failed to create folder");
    else {
      toast.update(tid, "success", `Created folder "${name.trim()}"`);
      await loadFiles();
    }
  };

  const createTextFile = async () => {
    const name = await dialogs.prompt({ title: "New text / Markdown file", placeholder: "notes.md", confirmLabel: "Create" });
    if (!name?.trim()) return;
    const tid = toast.loading(`Creating "${name.trim()}"…`);
    const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentId: currentFolderId, name: name.trim(), content: "" }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.update(tid, "error", d.error ?? "Failed to create file");
    else {
      toast.update(tid, "success", `Created "${name.trim()}"`);
      await loadFiles();
    }
  };

  const commitInlineRename = async (item: DriveItem, rawName: string) => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    const name = rawName.trim();
    setInlineRename(null);
    if (!name || name === item.name) return;
    const prevName = item.name;
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, name } : x)));
    markBusy([item.id], true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, name: prevName } : x)));
        toast.error(d.error ?? "Rename failed");
      } else {
        toast.success(`Renamed to "${name}"`);
      }
    } catch {
      setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, name: prevName } : x)));
      toast.error("Network error while renaming");
    } finally {
      markBusy([item.id], false);
    }
  };

  const toggleStarMany = async (targetItems: DriveItem[], starValue: boolean) => {
    const ids = targetItems.map((i) => i.id);
    if (ids.length === 0) return;
    const prevMap = new Map(targetItems.map((i) => [i.id, i.starred]));
    setItems((prev) => prev.map((x) => (prevMap.has(x.id) ? { ...x, starred: starValue } : x)));
    markBusy(ids, true);
    const tid = ids.length > 1 ? toast.loading(`${starValue ? "Starring" : "Unstarring"} ${ids.length} items…`) : null;
    try {
      const { ok, fail, firstError } = await runBounded(targetItems, 3, async (item) => {
        const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ starred: starValue }),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, starred: prevMap.get(item.id) ?? x.starred } : x)));
          throw new Error(d.error ?? "Star update failed");
        }
      });
      if (tid) {
        if (fail === 0) toast.update(tid, "success", `${starValue ? "Starred" : "Unstarred"} ${ok} item(s)`);
        else toast.update(tid, "error", `${ok} succeeded, ${fail} failed${firstError ? `: ${firstError}` : ""}`);
      } else if (fail > 0) {
        toast.error(firstError ?? "Could not update star");
      }
    } finally {
      markBusy(ids, false);
    }
  };

  const scheduleDelayedQuotaRefresh = useCallback(() => {
    window.setTimeout(() => {
      void fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/refresh-quota`, { method: "POST" })
        .catch(() => {})
        .finally(() => {
          void loadAccounts();
        });
    }, 6000);
  }, [accountId, loadAccounts]);

  const trashSelected = async (ids: string[]) => {
    if (ids.length === 0) return;
    const ok = await dialogs.confirm({
      title: `Move ${ids.length} item${ids.length === 1 ? "" : "s"} to Google Drive Trash?`,
      message: "You can restore them later from this Drive's Trash section.",
      confirmLabel: "Move to Trash",
      danger: true,
    });
    if (!ok) return;
    setBulkBusy(true);
    markBusy(ids, true);
    const tid = toast.loading(`Moving ${ids.length} item${ids.length === 1 ? "" : "s"} to Trash…`);
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/trash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: ids }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.update(tid, "error", d.error ?? "Could not move items to Trash");
        return;
      }
      const failedCount = Array.isArray(d.failed) ? d.failed.length : 0;
      const doneCount = Array.isArray(d.trashed) ? d.trashed.length : ids.length;
      setSelected(new Set());
      if (failedCount > 0) {
        toast.update(tid, "error", `Moved ${doneCount}, failed ${failedCount}: ${d.failed[0]?.error ?? "unknown error"}`);
      } else {
        toast.update(tid, "success", `Moved ${doneCount} item${doneCount === 1 ? "" : "s"} to Trash`);
      }
      await Promise.all([loadFiles(), loadAccounts()]);
    } catch {
      toast.update(tid, "error", "Network error moving items to Trash");
    } finally {
      markBusy(ids, false);
      setBulkBusy(false);
    }
  };

  const restoreSelected = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBulkBusy(true);
    markBusy(ids, true);
    const tid = toast.loading(`Restoring ${ids.length} item${ids.length === 1 ? "" : "s"}…`);
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: ids }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.update(tid, "error", d.error ?? "Restore failed");
        return;
      }
      const failedCount = Array.isArray(d.failed) ? d.failed.length : 0;
      const doneCount = Array.isArray(d.restored) ? d.restored.length : ids.length;
      setSelected(new Set());
      if (failedCount > 0) {
        toast.update(tid, "error", `Restored ${doneCount}, failed ${failedCount}: ${d.failed[0]?.error ?? "unknown error"}`);
      } else {
        toast.update(tid, "success", `Restored ${doneCount} item${doneCount === 1 ? "" : "s"}`);
      }
      await Promise.all([loadFiles(), loadAccounts()]);
    } catch {
      toast.update(tid, "error", "Network error restoring items");
    } finally {
      markBusy(ids, false);
      setBulkBusy(false);
    }
  };

  const deleteForever = async (ids: string[]) => {
    if (ids.length === 0) return;
    const ok = await dialogs.confirm({
      title: `Permanently delete ${ids.length} item${ids.length === 1 ? "" : "s"} from Google Drive?`,
      message: "This bypasses Trash and cannot be undone. For large folders, Google Drive may take a few seconds to update used storage.",
      confirmLabel: "Delete forever",
      danger: true,
    });
    if (!ok) return;
    setBulkBusy(true);
    markBusy(ids, true);
    const tid = toast.loading(`Deleting ${ids.length} item${ids.length === 1 ? "" : "s"} permanently…`);
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: ids }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.update(tid, "error", d.error ?? "Delete failed");
        return;
      }
      const failedCount = Array.isArray(d.failed) ? d.failed.length : 0;
      const doneCount = Array.isArray(d.deleted) ? d.deleted.length : ids.length;
      setSelected(new Set());
      if (failedCount > 0) {
        toast.update(tid, "error", `Deleted ${doneCount}, failed ${failedCount}: ${d.failed[0]?.error ?? "unknown error"}`);
      } else {
        toast.update(tid, "success", `Deleted ${doneCount} item${doneCount === 1 ? "" : "s"} (Drive quota refreshes automatically)`);
      }
      await Promise.all([loadFiles(), loadAccounts()]);
      scheduleDelayedQuotaRefresh();
    } catch {
      toast.update(tid, "error", "Network error deleting items");
    } finally {
      markBusy(ids, false);
      setBulkBusy(false);
    }
  };

  const emptyDriveTrashNow = async () => {
    const ok = await dialogs.confirm({
      title: "Empty Google Drive Trash?",
      message: "Permanently deletes every file and folder in this Google Drive's Trash (including nested items). This cannot be undone.",
      confirmLabel: "Empty Trash",
      danger: true,
    });
    if (!ok) return;
    setBulkBusy(true);
    const tid = toast.loading("Emptying Google Drive Trash…");
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/trash`, { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.update(tid, "error", d.error ?? "Could not empty Trash");
        return;
      }
      setSelected(new Set());
      toast.update(tid, "success", "Google Drive Trash emptied (quota refreshes automatically)");
      await Promise.all([loadFiles(), loadAccounts()]);
      scheduleDelayedQuotaRefresh();
    } catch {
      toast.update(tid, "error", "Network error emptying Trash");
    } finally {
      setBulkBusy(false);
    }
  };

  const runSameDriveMoveOrCopy = async (destFolderId: string, targetItems: DriveItem[], mode: "copy" | "move") => {
    setPickSameDrive(null);
    const filesOnly = mode === "copy" ? targetItems.filter((i) => i.type === "FILE") : targetItems;
    if (mode === "copy" && filesOnly.length < targetItems.length) {
      toast.info("Google Drive API only duplicates files within a Drive — use Transfer to copy folders.");
    }
    if (filesOnly.length === 0) return;

    const ids = filesOnly.map((i) => i.id);
    setBulkBusy(true);
    markBusy(ids, true);
    const tid = toast.loading(`${mode === "move" ? "Moving" : "Copying"} ${filesOnly.length} item${filesOnly.length === 1 ? "" : "s"}…`);
    try {
      const { ok, fail, firstError } = await runBounded(filesOnly, 3, async (item) => {
        const res =
          mode === "move"
            ? await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ newParentId: destFolderId, oldParentId: currentFolderId }),
              })
            : await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}/copy`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ parentId: destFolderId, name: destFolderId === currentFolderId ? `${item.name} (copy)` : item.name }),
              });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          throw new Error(d.error ?? `${mode} failed`);
        }
      });
      if (fail === 0) toast.update(tid, "success", `${mode === "move" ? "Moved" : "Copied"} ${ok} item(s)`);
      else toast.update(tid, "error", `${ok} succeeded, ${fail} failed${firstError ? `: ${firstError}` : ""}`);
      setSelected(new Set());
      await loadFiles();
    } finally {
      markBusy(ids, false);
      setBulkBusy(false);
    }
  };

  const downloadZip = async (ids: string[]) => {
    if (ids.length === 0) return;
    const single = ids.length === 1 ? items.find((i) => i.id === ids[0]) : undefined;
    const baseName = single?.name?.trim() || account?.label || "drive";
    const zipName = baseName.toLowerCase().endsWith(".zip") ? baseName : `${baseName}.zip`;
    try {
      const checkRes = await fetch(`/api/gdrive/accounts/${encodeURIComponent(accountId)}/download/zip?check=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: ids, name: zipName }),
      });
      if (!checkRes.ok) {
        const d = await checkRes.json().catch(() => ({}));
        toast.error(d.error ?? "Could not start ZIP download");
        return;
      }
    } catch {
      toast.error("Network error checking ZIP download");
      return;
    }
    const fallback = () => {
      toast.info(`Downloading ${zipName} — wait for the download to finish before extracting.`);
      submitStreamingZipForm(accountId, ids, zipName);
    };
    const nativeItems = ids.map((fid) => {
      const it = items.find((x) => x.id === fid);
      return {
        path: `gdrive://${accountId}/${fid}`,
        name: it?.name ?? fid,
        type: (it?.type === "DIRECTORY" ? "DIRECTORY" : "FILE") as "FILE" | "DIRECTORY",
      };
    });
    if (nativeDownload(nativeItems, fallback, { zip: true, gdriveZip: true })) return;
    fallback();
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
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Transfer failed to start");
    else toast.success(`${mode === "move" ? "Move" : "Copy"} to Local SSD queued — track progress in Drive Activity.`);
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
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Transfer failed");
    else toast.success(`${mode === "move" ? "Move" : "Copy"} queued — track progress in Drive Activity.`);
    setPickDestDrive(null);
    setTransferModal(null);
  };

  const fileItems = useMemo(() => sortedItems.filter((i) => i.type === "FILE"), [sortedItems]);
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
      thumbUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/thumbnail?size=400`,
      previewUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/thumbnail?size=1920`,
      serveUrl: (n, download) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/serve${download ? "?download=1" : ""}`,
      hlsProbeUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/hls`,
      hlsManifestUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/hls/manifest.m3u8`,
      textContentUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/content`,
      textSaveUrl: (n) => `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(n.id)}/content`,
      canDownload: (n) => n.permissions?.canDownload !== false,
      canEdit: (n) => n.permissions?.canEdit !== false,
      externalUrl: (n) => items.find((x) => x.id === n.id)?.webViewLink ?? null,
    }),
    [accountId, account?.label, items]
  );

  const visibleSections = account?.scopedFolder ? SECTIONS.filter((s) => s.id === "my-drive" || s.id === "starred" || s.id === "recent") : SECTIONS;
  const selectedItems = sortedItems.filter((i) => selected.has(i.id));
  const allSelected = sortedItems.length > 0 && selected.size === sortedItems.length;

  const handleSelectClick = (idx: number, id: string, opts: { shift?: boolean; multi?: boolean }) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (opts.shift && lastSelectedIdx !== null) {
        const [a, b] = idx > lastSelectedIdx ? [lastSelectedIdx, idx] : [idx, lastSelectedIdx];
        for (let i = a; i <= b; i++) next.add(sortedItems[i].id);
      } else if (opts.multi) {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      } else {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }
      return next;
    });
    setLastSelectedIdx(idx);
  };

  const openItem = (item: DriveItem) => {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    if (inlineRename?.id === item.id) return;
    if (item.type === "DIRECTORY") navigate(section === "shared-drives" ? "shared-drives" : "my-drive", item.id);
    else {
      const idx = fileItems.findIndex((f) => f.id === item.id);
      if (idx >= 0) setViewerIdx(idx);
    }
  };

  const openContextMenu = (x: number, y: number, item: DriveItem) => {
    if (!selected.has(item.id)) setSelected(new Set([item.id]));
    setCtxMenu({ x, y, item });
  };

  const buildMenuItems = (item: DriveItem): MenuItem[] => {
    const targets = selected.has(item.id) && selectedItems.length > 1 ? selectedItems : [item];
    const multi = targets.length > 1;
    const out: MenuItem[] = [];
    if (!multi) {
      out.push({
        label: item.type === "DIRECTORY" ? "Open folder" : "Open preview",
        icon: item.type === "DIRECTORY" ? <Folder size={14} /> : <ExternalLink size={14} />,
        onClick: () => openItem(item),
      });
    }
    if (section === "trash") {
      if (account?.permissions.canDelete) {
        out.push(
          { label: multi ? `Restore ${targets.length} items` : "Restore", icon: <RotateCcw size={14} />, onClick: () => void restoreSelected(targets.map((t) => t.id)), separatorBefore: true },
          { label: multi ? `Delete ${targets.length} forever` : "Delete forever", icon: <Trash2 size={14} />, danger: true, onClick: () => void deleteForever(targets.map((t) => t.id)) }
        );
      }
      return out;
    }
    if (item.permissions.canDownload) {
      if (!multi && item.type === "FILE") {
        if (item.isGoogleWorkspace && item.exportOptions.length > 0) {
          out.push({ label: "Export / Download…", icon: <Download size={14} />, onClick: () => setExportItem(item), separatorBefore: true });
        } else {
          out.push({ label: item.name.toLowerCase().endsWith(".lmenc") ? "Decrypt & Download" : "Download", icon: <Download size={14} />, href: `/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}/serve?download=1`, download: item.name.toLowerCase().endsWith(".lmenc") ? undefined : item.name, dataLoomName: item.name, separatorBefore: true });
        }
      } else {
        out.push({ label: `Download ZIP (${targets.length})`, icon: <Download size={14} />, onClick: () => downloadZip(targets.map((t) => t.id)), separatorBefore: true });
      }
    }
    if (item.permissions.canEdit) {
      out.push({
        label: item.starred ? "Remove star" : "Add star",
        icon: <Star size={14} className={item.starred ? "text-amber-500 fill-amber-500" : ""} />,
        onClick: () => void toggleStarMany(targets, !item.starred),
      });
      if (!multi) {
        out.push({
          label: "Rename",
          icon: <Pencil size={14} />,
          onClick: () => setInlineRename({ id: item.id, value: item.name }),
        });
      }
      out.push({
        label: multi ? `Move ${targets.length} inside Drive…` : "Move inside Drive…",
        icon: <FolderInput size={14} />,
        onClick: () => setPickSameDrive({ mode: "move", items: targets }),
      });
      if (targets.some((t) => t.type === "FILE")) {
        out.push({
          label: multi ? `Copy files inside Drive…` : "Duplicate / Copy…",
          icon: <Copy size={14} />,
          onClick: () => setPickSameDrive({ mode: "copy", items: targets }),
        });
      }
    }
    if (item.permissions.canTransfer) {
      out.push({
        label: multi ? `Transfer ${targets.length} to SSD / Drive…` : "Transfer to SSD / Drive…",
        icon: <ArrowRightLeft size={14} />,
        onClick: () => setTransferModal({ items: targets, mode: "copy" }),
        separatorBefore: true,
      });
    }
    if (!multi) {
      out.push({ label: "Details", icon: <Info size={14} />, onClick: () => setDetailsItem(item) });
      if (item.webViewLink) {
        out.push({
          label: "Open in Google Drive",
          icon: <ExternalLink size={14} />,
          onClick: () => window.open(item.webViewLink!, "_blank", "noopener,noreferrer"),
        });
      }
    }
    if (item.permissions.canDelete) {
      out.push({
        label: multi ? `Move ${targets.length} to Trash` : "Move to Trash",
        icon: <Trash2 size={14} />,
        danger: true,
        separatorBefore: true,
        onClick: () => void trashSelected(targets.map((t) => t.id)),
      });
    }
    return out;
  };

  return (
    <div
      className="flex flex-col h-full relative"
      onDragEnter={(e) => {
        if (e.dataTransfer.types.includes("Files") && canCreateHere) {
          e.preventDefault();
          dragDepthRef.current++;
          setDraggingOver(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files") && canCreateHere) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDraggingOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDraggingOver(false);
        if (!canCreateHere) return;
        void collectDroppedEntries(e.dataTransfer).then((files) => {
          if (files.length) queueFilesForConfirm(files);
        });
      }}
    >
      {/* Hidden file & folder pickers */}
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
      <input
        ref={folderInputRef}
        type="file"
        // @ts-expect-error webkitdirectory is supported on Chromium/WebKit/Firefox
        webkitdirectory=""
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

      {/* Account header + Section Tabs */}
      <div className="flex items-center gap-2 px-4 pt-3 pb-2 border-b overflow-x-auto no-scrollbar shrink-0">
        {account && (
          <div className="flex items-center gap-2 pr-2 mr-1 border-r shrink-0">
            <DriveAvatar accountId={account.id} label={account.label} color={account.color} avatarUrl={account.avatarUrl} size="sm" />
            <span className="text-xs font-semibold max-w-[120px] truncate">{account.label}</span>
          </div>
        )}
        {visibleSections.map((s) => (
          <button
            key={s.id}
            onClick={() => navigate(s.id)}
            className={cn(
              "px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors",
              section === s.id ? "bg-[hsl(var(--primary))] text-white" : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
            )}
          >
            {s.label}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          <HelpTriggerButton guideId="gdrive" label="Google Drive help" className="sm:hidden" />
          {account?.permissions.isOwner && (
            <Link href="/backups" className="hidden sm:inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border hover:bg-[hsl(var(--accent))]">
              <ArchiveRestore size={11} /> Backups
            </Link>
          )}
          {account?.scopedFolder && (
            <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/12 text-indigo-600 dark:text-indigo-400">
              <FolderLock size={11} /> Scoped: {account.scopedFolder.name}
            </span>
          )}
        </div>
      </div>

      {/* Re-auth Banner */}
      {account?.status === "NEEDS_REAUTH" && (
        <div className="mx-4 mt-3 px-3.5 py-2.5 rounded-xl bg-amber-500/12 border border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300">
          <span className="flex items-center gap-2"><AlertTriangle size={14} className="shrink-0" /> Google Drive authorization expired — reconnect to resume browsing &amp; uploads.</span>
          {account.permissions.canManage && (
            <button onClick={() => void reconnectAccount()} className="px-3 py-1 rounded-lg bg-amber-500 text-white font-medium hover:bg-amber-600 shrink-0">Reconnect</button>
          )}
        </div>
      )}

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
              {bulkBusy && <Loader2 size={13} className="animate-spin text-[hsl(var(--primary))]" />}
              <span className="text-xs font-medium whitespace-nowrap">{selected.size} selected</span>
              {section === "trash" ? (
                account?.permissions.canDelete && (
                  <>
                    <button onClick={() => void restoreSelected([...selected])} disabled={bulkBusy} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Restore"><RotateCcw size={14} /></button>
                    <button onClick={() => void deleteForever([...selected])} disabled={bulkBusy} className="p-1.5 rounded text-rose-500 hover:bg-rose-500/10" title="Delete forever"><Trash2 size={14} /></button>
                  </>
                )
              ) : (
                <>
                  {account?.permissions.canEdit && (
                    <>
                      <button onClick={() => void toggleStarMany(selectedItems, !selectedItems.every((i) => i.starred))} disabled={bulkBusy} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Star / Unstar"><Star size={14} /></button>
                      <button onClick={() => setPickSameDrive({ mode: "move", items: selectedItems })} disabled={bulkBusy} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Move inside Drive"><FolderInput size={14} /></button>
                      {selectedItems.some((i) => i.type === "FILE") && (
                        <button onClick={() => setPickSameDrive({ mode: "copy", items: selectedItems })} disabled={bulkBusy} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Copy files inside Drive"><Copy size={14} /></button>
                      )}
                    </>
                  )}
                  {account?.permissions.canDownload && (
                    <button onClick={() => downloadZip([...selected])} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Download ZIP"><Download size={14} /></button>
                  )}
                  {account?.permissions.canTransfer && (
                    <button onClick={() => setTransferModal({ items: selectedItems, mode: "copy" })} className="p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Transfer to SSD or another Drive"><ArrowRightLeft size={14} /></button>
                  )}
                  {account?.permissions.canDelete && (
                    <button onClick={() => void trashSelected([...selected])} disabled={bulkBusy} className="p-1.5 rounded text-rose-500 hover:bg-rose-500/10" title="Move to Trash"><Trash2 size={14} /></button>
                  )}
                </>
              )}
              <button onClick={() => setSelected(new Set())} className="p-1 rounded hover:bg-[hsl(var(--accent))]" aria-label="Clear selection"><X size={13} /></button>
            </div>
          )}

          {canCreateHere && (
            <>
              <button onClick={() => fileInputRef.current?.click()} className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90">
                <Upload size={13} /> Upload
              </button>
              <button onClick={() => folderInputRef.current?.click()} className="hidden sm:inline-flex px-2 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))]" title="Upload folder">Folder</button>
              <button onClick={() => void createFolder()} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="New folder"><FolderPlus size={14} /></button>
              <button onClick={() => void createTextFile()} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="New text file"><FilePlus size={14} /></button>
            </>
          )}

          {section === "trash" && account?.permissions.canDelete && !account?.scopedFolder && sortedItems.length > 0 && (
            <button
              onClick={() => void emptyDriveTrashNow()}
              disabled={bulkBusy}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg text-rose-600 border border-rose-500/30 hover:bg-rose-500/10 disabled:opacity-50"
            >
              Empty Trash
            </button>
          )}

          {sortedItems.length > 0 && (
            <button
              onClick={() => setSelected(allSelected ? new Set() : new Set(sortedItems.map((i) => i.id)))}
              className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]"
              title={allSelected ? "Deselect all" : "Select all (Ctrl+A)"}
              aria-label={allSelected ? "Deselect all" : "Select all"}
            >
              <CheckSquare size={14} className={allSelected ? "text-[hsl(var(--primary))]" : ""} />
            </button>
          )}

          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="px-2 py-1.5 text-xs bg-[hsl(var(--accent))] border rounded-lg" aria-label="Filter by type">
            <option value="all">All</option>
            <option value="folders">Folders</option>
            <option value="image">Photos</option>
            <option value="video">Videos</option>
            <option value="audio">Audio</option>
            <option value="document">Docs</option>
          </select>
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)} className="px-2 py-1.5 text-xs bg-[hsl(var(--accent))] border rounded-lg" aria-label="Sort items">
            <option value="name">Name</option>
            <option value="modified">Modified</option>
            <option value="size">Size</option>
          </select>
          <button onClick={() => setView((v) => (v === "grid" ? "list" : "grid"))} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="Toggle grid/list">
            {view === "grid" ? <List size={14} /> : <Grid size={14} />}
          </button>
          <button onClick={() => void loadFiles()} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]" title="Refresh">
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4 pb-6">
        {loadError && !loading ? (
          <div className="flex flex-col items-center justify-center py-20 gap-3 text-center">
            <AlertTriangle size={34} className="text-rose-500 opacity-80" />
            <p className="text-sm font-medium">{loadError}</p>
            <button onClick={() => void loadFiles()} className="px-4 py-2 text-xs font-medium rounded-lg bg-[hsl(var(--primary))] text-white">Retry</button>
          </div>
        ) : loading ? (
          <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
        ) : sortedItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-[hsl(var(--muted-foreground))] gap-2 text-center">
            <Folder size={36} className="opacity-40" />
            <p className="text-sm font-medium">{section === "trash" ? "Trash is empty" : "This folder is empty"}</p>
            {canCreateHere && <p className="text-xs">Drag and drop files here or click <strong>Upload</strong>.</p>}
          </div>
        ) : view === "grid" ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
            {sortedItems.map((item, idx) => {
              const isSel = selected.has(item.id);
              const isBusy = busyIds.has(item.id);
              const isRenaming = inlineRename?.id === item.id;
              return (
                <div
                  key={item.id}
                  data-drive-id={item.id}
                  onClick={(e) => {
                    if (e.shiftKey || e.ctrlKey || e.metaKey) {
                      e.preventDefault();
                      handleSelectClick(idx, item.id, { shift: e.shiftKey, multi: e.ctrlKey || e.metaKey });
                      return;
                    }
                    openItem(item);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openContextMenu(e.clientX, e.clientY, item);
                  }}
                  onTouchStart={(e) => {
                    longPressFiredRef.current = false;
                    const t = e.touches[0];
                    longPressTimerRef.current = setTimeout(() => {
                      longPressFiredRef.current = true;
                      openContextMenu(t.clientX, t.clientY, item);
                    }, 500);
                  }}
                  onTouchEnd={() => { if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current); }}
                  onTouchMove={() => { if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current); }}
                  className={cn(
                    "group relative rounded-xl border bg-[hsl(var(--card))] overflow-hidden cursor-pointer hover:border-[hsl(var(--primary)/0.5)] transition-all select-none",
                    isSel && "ring-2 ring-[hsl(var(--primary))]",
                    isBusy && "opacity-60 pointer-events-none"
                  )}
                >
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectClick(idx, item.id, { shift: e.shiftKey, multi: true });
                    }}
                    className={cn(
                      "absolute top-2 left-2 z-10 w-5 h-5 rounded border flex items-center justify-center transition-opacity bg-[hsl(var(--card)/0.9)]",
                      isSel ? "opacity-100 bg-[hsl(var(--primary))] border-[hsl(var(--primary))] text-white" : "opacity-0 group-hover:opacity-100 sm:opacity-0"
                    )}
                    aria-label="Select item"
                  >
                    {isSel && <Check size={12} />}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      openContextMenu(r.right, r.bottom, item);
                    }}
                    className="absolute top-2 right-2 z-10 w-6 h-6 rounded-full bg-[hsl(var(--card)/0.9)] border flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                    aria-label="More actions"
                  >
                    {isBusy ? <Loader2 size={12} className="animate-spin" /> : <MoreVertical size={13} />}
                  </button>
                  <div className="aspect-square bg-[hsl(var(--accent)/0.45)] flex items-center justify-center overflow-hidden">
                    {item.type === "FILE" && item.hasThumbnail ? (
                      <img src={`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}/thumbnail?size=400`} alt="" loading="lazy" className="w-full h-full object-cover" />
                    ) : (
                      <FileIcon mimeType={item.mimeType} type={item.type} size={36} name={item.name} />
                    )}
                  </div>
                  <div className="p-2 flex items-center gap-1 min-h-[34px]">
                    {item.name.toLowerCase().endsWith(".lmenc") && <span title="Encrypted on Drive (.lmenc) — decrypted automatically when downloaded or opened in Loom" className="inline-flex shrink-0"><Lock size={11} className="text-emerald-500" aria-label="Encrypted" /></span>}
                    {isRenaming ? (
                      <input
                        autoFocus
                        value={inlineRename.value}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setInlineRename({ id: item.id, value: e.target.value })}
                        onFocus={() => { renameDoneRef.current = false; }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { e.preventDefault(); void commitInlineRename(item, inlineRename.value); }
                          else if (e.key === "Escape") { renameDoneRef.current = true; setInlineRename(null); }
                        }}
                        onBlur={() => void commitInlineRename(item, inlineRename.value)}
                        className="w-full text-xs px-1 py-0.5 rounded bg-[hsl(var(--accent))] border border-[hsl(var(--primary))]"
                      />
                    ) : (
                      <p className="text-xs font-medium truncate flex-1">{item.name}</p>
                    )}
                    {item.starred && !isRenaming && <Star size={11} className="text-amber-500 fill-amber-500 shrink-0" />}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="border rounded-xl divide-y bg-[hsl(var(--card))] overflow-hidden">
            {sortedItems.map((item, idx) => {
              const isSel = selected.has(item.id);
              const isBusy = busyIds.has(item.id);
              const isRenaming = inlineRename?.id === item.id;
              return (
                <div
                  key={item.id}
                  data-drive-id={item.id}
                  onClick={(e) => {
                    if (e.shiftKey || e.ctrlKey || e.metaKey) {
                      e.preventDefault();
                      handleSelectClick(idx, item.id, { shift: e.shiftKey, multi: e.ctrlKey || e.metaKey });
                      return;
                    }
                    openItem(item);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openContextMenu(e.clientX, e.clientY, item);
                  }}
                  onTouchStart={(e) => {
                    longPressFiredRef.current = false;
                    const t = e.touches[0];
                    longPressTimerRef.current = setTimeout(() => {
                      longPressFiredRef.current = true;
                      openContextMenu(t.clientX, t.clientY, item);
                    }, 500);
                  }}
                  onTouchEnd={() => { if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current); }}
                  onTouchMove={() => { if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current); }}
                  className={cn(
                    "flex items-center gap-2.5 sm:gap-3 px-3 py-2.5 cursor-pointer hover:bg-[hsl(var(--accent)/0.6)]",
                    isSel && "bg-[hsl(var(--primary)/0.08)]",
                    isBusy && "opacity-60 pointer-events-none"
                  )}
                >
                  <input
                    type="checkbox"
                    checked={isSel}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectClick(idx, item.id, { shift: e.shiftKey, multi: true });
                    }}
                    onChange={() => {}}
                    aria-label={`Select ${item.name}`}
                  />
                  <FileIcon mimeType={item.mimeType} type={item.type} size={18} name={item.name} />
                  <div className="flex-1 min-w-0">
                    {isRenaming ? (
                      <input
                        autoFocus
                        value={inlineRename.value}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setInlineRename({ id: item.id, value: e.target.value })}
                        onFocus={() => { renameDoneRef.current = false; }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { e.preventDefault(); void commitInlineRename(item, inlineRename.value); }
                          else if (e.key === "Escape") { renameDoneRef.current = true; setInlineRename(null); }
                        }}
                        onBlur={() => void commitInlineRename(item, inlineRename.value)}
                        className="w-full max-w-xs text-sm px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] border border-[hsl(var(--primary))]"
                      />
                    ) : (
                      <p className="text-sm font-medium truncate flex items-center gap-1.5">
                        {item.name.toLowerCase().endsWith(".lmenc") && <span title="Encrypted on Drive (.lmenc) — decrypted automatically when downloaded or opened in Loom" className="inline-flex shrink-0"><Lock size={11} className="text-emerald-500" aria-label="Encrypted" /></span>}
                        <span className="truncate">{item.name}</span>
                        {item.starred && <Star size={11} className="text-amber-500 fill-amber-500 shrink-0" />}
                      </p>
                    )}
                    <p className="text-[11px] text-[hsl(var(--muted-foreground))] truncate">
                      {item.size ? formatBytes(Number(item.size)) : item.type === "DIRECTORY" ? "Folder" : item.isGoogleWorkspace ? "Google Doc" : ""}
                      {item.modifiedAt ? ` · ${new Date(item.modifiedAt).toLocaleDateString()}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                    {item.permissions.canEdit && (
                      <button onClick={() => void toggleStarMany([item], !item.starred)} className="hidden sm:inline-flex p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Star">
                        <Star size={14} className={item.starred ? "text-amber-500 fill-amber-500" : ""} />
                      </button>
                    )}
                    {item.permissions.canDownload && item.type === "FILE" && (
                      item.isGoogleWorkspace && item.exportOptions.length > 0 ? (
                        <button onClick={() => setExportItem(item)} className="hidden sm:inline-flex p-1.5 rounded hover:bg-[hsl(var(--accent))]" title="Export / Download"><Download size={14} /></button>
                      ) : (
                        <a href={`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(item.id)}/serve?download=1`} download={item.name.toLowerCase().endsWith(".lmenc") ? undefined : item.name} data-loom-name={item.name} className="hidden sm:inline-flex p-1.5 rounded hover:bg-[hsl(var(--accent))]" title={item.name.toLowerCase().endsWith(".lmenc") ? "Decrypt & download" : "Download"}><Download size={14} /></a>
                      )
                    )}
                    <button
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        openContextMenu(r.right, r.bottom, item);
                      }}
                      className="p-1.5 rounded hover:bg-[hsl(var(--accent))]"
                      aria-label="More actions"
                    >
                      {isBusy ? <Loader2 size={14} className="animate-spin" /> : <MoreVertical size={15} />}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {nextPageToken && (
          <div className="flex justify-center pt-5">
            <button onClick={() => void loadFiles(nextPageToken)} className="px-4 py-2 text-xs font-medium border rounded-lg hover:bg-[hsl(var(--accent))]">
              Load more
            </button>
          </div>
        )}
      </div>

      {ctxMenu && (
        <Menu
          x={ctxMenu.x}
          y={ctxMenu.y}
          header={selected.has(ctxMenu.item.id) && selectedItems.length > 1 ? `${selectedItems.length} selected items` : ctxMenu.item.name}
          items={buildMenuItems(ctxMenu.item)}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {/* Upload Confirm Dialog */}
      <Dialog
        open={Boolean(pendingConfirm)}
        onClose={() => setPendingConfirm(null)}
        title={pendingConfirm ? `Upload ${pendingConfirm.files.length} item${pendingConfirm.files.length === 1 ? "" : "s"} to ${account?.label}` : "Upload"}
      >
        {pendingConfirm && (
          <div className="space-y-4 text-xs">
            <div>
              <label className="font-medium block mb-1">If a file with the same name exists</label>
              <select
                value={pendingConfirm.conflict}
                onChange={(e) => setPendingConfirm((p) => (p ? { ...p, conflict: e.target.value as "keep" | "replace" | "skip" } : null))}
                className="w-full px-2.5 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
              >
                <option value="keep">Keep both</option>
                <option value="skip">Skip existing</option>
                {account?.permissions.canDelete && <option value="replace">Replace existing</option>}
              </select>
            </div>
            <label className="flex items-start gap-2 cursor-pointer p-2.5 rounded-lg bg-[hsl(var(--accent)/0.45)] border">
              <input
                type="checkbox"
                checked={pendingConfirm.encrypt}
                onChange={(e) => setPendingConfirm((p) => (p ? { ...p, encrypt: e.target.checked } : null))}
                className="mt-0.5"
              />
              <span>
                <span className="font-semibold flex items-center gap-1"><Lock size={11} className="text-emerald-500" /> Encrypt on Drive (.lmenc)</span>
                <span className="text-[11px] text-[hsl(var(--muted-foreground))] block mt-0.5">
                  AES-256-GCM hides contents &amp; filename from Google. Encrypted files can be decrypted via Loom or <code>scripts/loom-decrypt-file.mjs</code> (not viewable on drive.google.com).
                </span>
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => setPendingConfirm(null)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button onClick={() => void startConfirmedUploads()} className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium">Start Upload</button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Workspace Docs Export Picker */}
      <Dialog open={Boolean(exportItem)} onClose={() => setExportItem(null)} title={exportItem ? `Export "${exportItem.name}"` : "Export"}>
        {exportItem && (
          <div className="space-y-3">
            <p className="text-xs text-[hsl(var(--muted-foreground))]">Google limits exported Workspace files to 10 MB.</p>
            <div className="space-y-1.5">
              {exportItem.exportOptions.map((opt) => (
                <a
                  key={opt.mimeType}
                  href={`/api/gdrive/accounts/${encodeURIComponent(accountId)}/files/${encodeURIComponent(exportItem.id)}/serve?download=1&exportMime=${encodeURIComponent(opt.mimeType)}`}
                  download={ensureExportExtension(exportItem.name, opt.ext)}
                  onClick={() => setExportItem(null)}
                  className="block w-full px-3 py-2 text-xs rounded-lg border hover:bg-[hsl(var(--accent))]"
                >
                  {opt.label}
                </a>
              ))}
            </div>
          </div>
        )}
      </Dialog>

      {/* Details Dialog */}
      <Dialog open={Boolean(detailsItem)} onClose={() => setDetailsItem(null)} title={detailsItem?.name ?? "Details"}>
        {detailsItem && (
          <div className="space-y-2 text-xs">
            <div className="grid grid-cols-[110px_1fr] gap-y-1.5 gap-x-2">
              <span className="text-[hsl(var(--muted-foreground))]">Type</span>
              <span className="font-mono break-all">{detailsItem.mimeType}</span>
              <span className="text-[hsl(var(--muted-foreground))]">Size</span>
              <span>{detailsItem.size ? formatBytes(Number(detailsItem.size)) : detailsItem.type === "DIRECTORY" ? "Folder" : "Google Workspace"}</span>
              <span className="text-[hsl(var(--muted-foreground))]">Modified</span>
              <span>{detailsItem.modifiedAt ? new Date(detailsItem.modifiedAt).toLocaleString() : "—"}</span>
              <span className="text-[hsl(var(--muted-foreground))]">Account</span>
              <span>{account?.label}</span>
              <span className="text-[hsl(var(--muted-foreground))]">File ID</span>
              <span className="font-mono break-all text-[11px]">{detailsItem.id}</span>
            </div>
            {detailsItem.webViewLink && (
              <a href={detailsItem.webViewLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-[hsl(var(--primary))] hover:underline pt-2">
                <ExternalLink size={12} /> Open in Google Drive
              </a>
            )}
          </div>
        )}
      </Dialog>

      {/* Cross-storage Transfer Destination Modal */}
      <Dialog open={Boolean(transferModal)} onClose={() => setTransferModal(null)} title={transferModal ? `Transfer ${transferModal.items.length} item${transferModal.items.length === 1 ? "" : "s"}` : "Transfer"}>
        {transferModal && (
          <div className="space-y-3">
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
                onClick={() => void runTransferToLocal(transferModal.items, transferModal.mode)}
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
                  <DriveAvatar accountId={a.id} label={a.label} color={a.color} avatarUrl={a.avatarUrl} size="sm" /> {a.label}…
                </button>
              ))}
            </div>
          </div>
        )}
      </Dialog>

      {pickSameDrive && (
        <DriveFolderPicker
          accountId={accountId}
          title={`${pickSameDrive.mode === "move" ? "Move" : "Copy"} ${pickSameDrive.items.length} item(s) inside ${account?.label ?? "Drive"}`}
          onCancel={() => setPickSameDrive(null)}
          onPick={(fid) => void runSameDriveMoveOrCopy(fid, pickSameDrive.items, pickSameDrive.mode)}
        />
      )}

      {pickDestDrive && (
        <DriveFolderPicker
          accountId={pickDestDrive.accountId}
          title={`${pickDestDrive.mode === "move" ? "Move" : "Copy"} to ${pickDestDrive.label}`}
          onCancel={() => setPickDestDrive(null)}
          onPick={(fid) => void runTransferToDrive(pickDestDrive.accountId, fid, pickDestDrive.items, pickDestDrive.mode)}
        />
      )}

      {viewerIdx !== null && (
        <MediaViewer
          nodes={viewerNodes}
          index={viewerIdx}
          onIndexChange={setViewerIdx}
          onClose={() => setViewerIdx(null)}
          adapter={driveAdapter}
          onShowDetails={(node) => {
            const match = items.find((x) => x.id === node.id);
            if (match) setDetailsItem(match);
          }}
        />
      )}
    </div>
  );
}
