"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Trash2, RotateCcw, X, AlertTriangle, FolderInput, History, Search, Folder, File, EyeOff, Lock, RefreshCw } from "lucide-react";
import { useNav, useUserCaps } from "@/components/layout/TopBarContext";
import { formatBytes, cn } from "@/lib/utils";
import { FileIcon } from "@/components/files/FileIcon";
import { restoreItems } from "@/components/files/actions";
import { pickFolder } from "@/components/files/FolderPicker";
import { dialogs } from "@/components/ui/Dialog";
import { toast } from "@/components/ui/Toaster";
import { api, parentOf } from "@/lib/client/api";
import { useDirChanges } from "@/lib/client/live";
import { thumbUrl, type LNode } from "@/lib/client/types";

interface TrashEntry {
  id: string;
  fileNodeId: string;
  originalPath: string;
  deletedAt: string;
  expiresAt: string;
  kind: string;
  user: { name: string } | null;
  fileNode: LNode;
}

interface WindowsTrashItem {
  id: string;
  relativePath: string;
  metaPath: string | null;
  trashRoot: string;
  name: string;
  originalPath: string | null;
  isDir: boolean;
  sizeBytes: string;
  fileCount: number;
  deletedAt: string | null;
  modifiedAt: string;
}

interface HiddenEntry {
  relativePath: string;
  name: string;
  category: "windows-trash" | "os-trash" | "os-metadata" | "loom-internal" | "hidden-file";
  isDir: boolean;
  sizeBytes: string;
  fileCount: number;
  modifiedAt: string;
  canDelete: boolean;
  note: string | null;
}

const HIDDEN_CAT_LABELS: Record<HiddenEntry["category"], string> = {
  "windows-trash": "Windows Trash",
  "os-trash": "OS Trash",
  "os-metadata": "OS Metadata",
  "loom-internal": "Loom Internal",
  "hidden-file": "Hidden",
};

function daysLeft(expires: string) {
  return Math.max(0, Math.ceil((new Date(expires).getTime() - Date.now()) / 86_400_000));
}

export default function TrashPage() {
  const { setBreadcrumbs } = useNav();
  const { isOwner } = useUserCaps();
  const [tab, setTab] = useState<"loom" | "windows" | "hidden">("loom");
  const [items, setItems] = useState<TrashEntry[]>([]);
  const [caps, setCaps] = useState<{ canWrite: boolean; canDelete: boolean }>({ canWrite: true, canDelete: true });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  // Owner-only Windows Trash ($RECYCLE.BIN / RECYCLER / .Trashes)
  const [winItems, setWinItems] = useState<WindowsTrashItem[]>([]);
  const [winMeta, setWinMeta] = useState<{ totalBytes: string; totalFiles: number; roots: string[]; truncated: boolean; mediaMountWarning: boolean; warningReason?: string }>({
    totalBytes: "0",
    totalFiles: 0,
    roots: [],
    truncated: false,
    mediaMountWarning: false,
  });
  const [winLoading, setWinLoading] = useState(false);
  const [winLoaded, setWinLoaded] = useState(false);

  // Owner-only Hidden & OS Files
  const [hiddenItems, setHiddenItems] = useState<HiddenEntry[]>([]);
  const [hiddenMeta, setHiddenMeta] = useState<{ totalBytes: string; truncated: boolean; mediaMountWarning: boolean; warningReason?: string }>({
    totalBytes: "0",
    truncated: false,
    mediaMountWarning: false,
  });
  const [hiddenCategory, setHiddenCategory] = useState<"all" | "trash" | "os" | "hidden" | "loom">("all");
  const [hiddenLoading, setHiddenLoading] = useState(false);
  const [hiddenLoaded, setHiddenLoaded] = useState(false);

  useEffect(() => setBreadcrumbs([{ label: "Trash", href: "/trash" }]), [setBreadcrumbs]);

  const load = useCallback(async () => {
    try {
      const d = await api<{ trashItems: TrashEntry[]; capabilities?: { canWrite?: boolean; canDelete?: boolean } }>("/api/fs/trash");
      setItems(d.trashItems);
      if (d.capabilities) {
        setCaps({ canWrite: d.capabilities.canWrite !== false, canDelete: d.capabilities.canDelete !== false });
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadWindowsTrash = useCallback(async () => {
    if (!isOwner) return;
    setWinLoading(true);
    try {
      const d = await api<{
        items: WindowsTrashItem[];
        totalBytes: string;
        totalFiles: number;
        roots?: string[];
        truncated?: boolean;
        mediaMountWarning?: boolean;
        warningReason?: string;
      }>("/api/storage/system-files?scope=windows-trash");
      setWinItems(d.items ?? []);
      setWinMeta({
        totalBytes: d.totalBytes ?? "0",
        totalFiles: d.totalFiles ?? 0,
        roots: d.roots ?? [],
        truncated: Boolean(d.truncated),
        mediaMountWarning: Boolean(d.mediaMountWarning),
        warningReason: d.warningReason,
      });
      setWinLoaded(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setWinLoading(false);
    }
  }, [isOwner]);

  const loadHidden = useCallback(async (cat: typeof hiddenCategory = hiddenCategory) => {
    if (!isOwner) return;
    setHiddenLoading(true);
    try {
      const qs = new URLSearchParams({ scope: "hidden", category: cat });
      const d = await api<{
        items: HiddenEntry[];
        totalBytes: string;
        truncated?: boolean;
        mediaMountWarning?: boolean;
        warningReason?: string;
      }>(`/api/storage/system-files?${qs.toString()}`);
      setHiddenItems(d.items ?? []);
      setHiddenMeta({
        totalBytes: d.totalBytes ?? "0",
        truncated: Boolean(d.truncated),
        mediaMountWarning: Boolean(d.mediaMountWarning),
        warningReason: d.warningReason,
      });
      setHiddenLoaded(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setHiddenLoading(false);
    }
  }, [isOwner, hiddenCategory]);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (isOwner && tab === "windows" && !winLoaded) void loadWindowsTrash();
    if (isOwner && tab === "hidden" && !hiddenLoaded) void loadHidden();
  }, [isOwner, tab, winLoaded, hiddenLoaded, loadWindowsTrash, loadHidden]);
  useDirChanges(".LoomTrash", () => load());
  useDirChanges(null, () => load(), 2000);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? items.filter((i) => i.originalPath.toLowerCase().includes(q)) : items;
  }, [items, filter]);

  const shownWin = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? winItems.filter(
          (i) =>
            i.name.toLowerCase().includes(q) ||
            (i.originalPath ?? "").toLowerCase().includes(q) ||
            i.relativePath.toLowerCase().includes(q)
        )
      : winItems;
  }, [winItems, filter]);

  const shownHidden = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? hiddenItems.filter((i) => i.relativePath.toLowerCase().includes(q) || i.name.toLowerCase().includes(q))
      : hiddenItems;
  }, [hiddenItems, filter]);

  const restore = async (item: TrashEntry, dest?: string) => {
    setBusy(item.id);
    await restoreItems([item.fileNodeId], dest);
    setBusy(null);
    load();
  };

  const deleteForever = async (item: TrashEntry) => {
    const ok = await dialogs.confirm({
      title: `Delete "${item.fileNode.name}" forever?`,
      message: "This can't be undone.",
      confirmLabel: "Delete forever",
      danger: true,
    });
    if (!ok) return;
    setBusy(item.id);
    try {
      await api(`/api/fs/trash/${item.id}`, { method: "DELETE" });
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      window.dispatchEvent(new Event("loom-storage-changed"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const emptyTrash = async () => {
    const ok = await dialogs.confirm({
      title: "Empty Trash?",
      message: isOwner
        ? `All ${items.length} item(s) across Loom will be permanently deleted. This can't be undone.`
        : `All ${items.length} item(s) in Trash within your accessible folders will be permanently deleted. This can't be undone.`,
      confirmLabel: "Empty Trash",
      danger: true,
    });
    if (!ok) return;
    setLoading(true);
    try {
      const r = await api<{ deletedCount: number }>("/api/fs/trash", { method: "DELETE" });
      toast.success(`Permanently deleted ${r.deletedCount} item(s)`);
      window.dispatchEvent(new Event("loom-storage-changed"));
    } catch (e) {
      toast.error((e as Error).message);
    }
    await load();
  };

  const emptyWindowsTrash = async () => {
    const ok = await dialogs.confirm({
      title: "Empty Windows / OS Trash on SSD?",
      message: `Permanently deletes ${formatBytes(Number(winMeta.totalBytes))} (${winMeta.totalFiles.toLocaleString()} file(s)) from ${winMeta.roots.join(", ") || "$RECYCLE.BIN"}. This cannot be undone.`,
      confirmLabel: "Empty OS Trash",
      danger: true,
    });
    if (!ok) return;
    setWinLoading(true);
    try {
      const r = await api<{ deletedCount: number; reclaimedBytes: string }>("/api/storage/system-files", {
        method: "DELETE",
        json: { action: "empty_windows_trash" },
      });
      toast.success(`Freed ${formatBytes(Number(r.reclaimedBytes ?? 0))} (${r.deletedCount} entry/entries removed)`);
      window.dispatchEvent(new Event("loom-storage-changed"));
      setHiddenLoaded(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
    await loadWindowsTrash();
  };

  const deleteSystemPath = async (relPath: string, label: string, sizeBytes: string, refresh: "windows" | "hidden") => {
    const ok = await dialogs.confirm({
      title: `Delete "${label}" forever?`,
      message: `Permanently deletes ${relPath} (${formatBytes(Number(sizeBytes))}) directly from your SSD. This cannot be undone.`,
      confirmLabel: "Delete forever",
      danger: true,
    });
    if (!ok) return;
    setBusy(relPath);
    try {
      const r = await api<{ reclaimedBytes: string }>("/api/storage/system-files", {
        method: "DELETE",
        json: { paths: [relPath] },
      });
      toast.success(`Deleted "${label}" (freed ${formatBytes(Number(r.reclaimedBytes ?? 0))})`);
      window.dispatchEvent(new Event("loom-storage-changed"));
      if (refresh === "windows") {
        setHiddenLoaded(false);
        await loadWindowsTrash();
      } else {
        setWinLoaded(false);
        await loadHidden();
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="max-w-5xl mx-auto pb-8">
      <div className="px-4 sm:px-6 pt-5 pb-4 border-b space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-[200px]">
            <h1 className="text-lg font-semibold flex items-center gap-2">
              <Trash2 size={19} /> Trash
            </h1>
            <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">
              {tab === "loom"
                ? isOwner
                  ? "Items in Loom Trash are permanently deleted 15 days after they were moved here."
                  : "Shared across folders you have access to. Items are permanently deleted 15 days after deletion."
                : tab === "windows"
                  ? "Recycle Bin folders left on this SSD by Windows or macOS ($RECYCLE.BIN, RECYCLER, .Trashes)."
                  : "Hidden dotfiles, OS metadata, and temp items on your SSD (excluding Loom Trash)."}
            </p>
          </div>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter"
              className="pl-8 pr-3 py-1.5 text-sm rounded-lg bg-[hsl(var(--accent))] border border-transparent focus:border-[hsl(var(--primary)/0.4)] focus:outline-none w-44"
            />
          </div>
          {isOwner && tab !== "loom" && (
            <button
              onClick={() => (tab === "windows" ? void loadWindowsTrash() : void loadHidden())}
              disabled={tab === "windows" ? winLoading : hiddenLoading}
              className="p-2 rounded-lg border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshCw size={14} className={(tab === "windows" ? winLoading : hiddenLoading) ? "animate-spin" : ""} />
            </button>
          )}
          {tab === "loom" && items.length > 0 && caps.canDelete && (
            <button onClick={emptyTrash} className="px-3 py-1.5 rounded-lg text-sm font-medium text-red-600 border border-red-500/30 hover:bg-red-500/10">
              Empty Trash
            </button>
          )}
          {isOwner && tab === "windows" && winItems.length > 0 && (
            <button
              onClick={emptyWindowsTrash}
              disabled={winLoading}
              className="px-3 py-1.5 rounded-lg text-sm font-medium text-red-600 border border-red-500/30 hover:bg-red-500/10 disabled:opacity-50"
            >
              Empty Windows Trash ({formatBytes(Number(winMeta.totalBytes))})
            </button>
          )}
        </div>

        {isOwner && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {([
              ["loom", `Loom Trash (${items.length})`],
              ["windows", winLoaded ? `Windows Trash (${formatBytes(Number(winMeta.totalBytes))})` : "Windows Trash"],
              ["hidden", hiddenLoaded ? `Hidden & OS Files (${hiddenItems.length})` : "Hidden & OS Files"],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={cn(
                  "px-3 py-1.5 rounded-lg text-xs font-medium transition-colors border",
                  tab === id
                    ? "bg-[hsl(var(--primary))] text-white border-[hsl(var(--primary))]"
                    : "bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* LOOM TRASH */}
      {tab === "loom" &&
        (loading ? (
          <div className="flex justify-center py-20 text-[hsl(var(--muted-foreground))]">
            <Loader2 className="animate-spin" />
          </div>
        ) : shown.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 text-[hsl(var(--muted-foreground))]">
            <Trash2 size={44} strokeWidth={1.2} className="mb-3 opacity-40" />
            <p className="text-sm">{items.length ? "Nothing matches" : "Trash is empty"}</p>
          </div>
        ) : (
          <ul className="divide-y">
            {shown.map((item) => {
              const t = thumbUrl(item.fileNode);
              const left = daysLeft(item.expiresAt);
              return (
                <li key={item.id} className="flex items-center gap-3 px-4 sm:px-6 py-3 hover:bg-[hsl(var(--accent)/0.4)]">
                  <div className="w-10 h-10 rounded-md bg-[hsl(var(--accent))] overflow-hidden flex items-center justify-center shrink-0">
                    {t ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={t} alt="" className="w-full h-full object-cover" loading="lazy" />
                    ) : (
                      <FileIcon mimeType={item.fileNode.mimeType} type={item.fileNode.type} size={20} name={item.fileNode.name} />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate flex items-center gap-2">
                      {item.fileNode.name}
                      {item.kind === "VERSION" && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400">
                          <History size={10} /> previous version
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">
                      {item.kind === "VERSION" ? "Saved from" : "From"} {parentOf(item.originalPath) || "Home"}
                      {item.fileNode.size != null && ` · ${formatBytes(Number(item.fileNode.size))}`}
                      {item.user && ` · deleted by ${item.user.name}`} · {new Date(item.deletedAt).toLocaleString()}
                    </p>
                  </div>
                  <span className={cn("hidden sm:flex items-center gap-1 text-xs shrink-0", left <= 2 ? "text-red-500" : "text-[hsl(var(--muted-foreground))]")}>
                    {left <= 2 && <AlertTriangle size={12} />}
                    {left === 0 ? "Deleting soon" : `${left} day${left === 1 ? "" : "s"} left`}
                  </span>
                  <div className="flex items-center gap-0.5 shrink-0">
                    {busy === item.id ? (
                      <Loader2 size={16} className="animate-spin text-[hsl(var(--muted-foreground))] mx-2" />
                    ) : (
                      <>
                        {caps.canWrite && (
                          <>
                            <button onClick={() => restore(item)} className="p-2 rounded-md hover:bg-[hsl(var(--accent))]" title={item.kind === "VERSION" ? "Restore (asks before replacing the current file)" : "Restore"} aria-label="Restore">
                              <RotateCcw size={16} />
                            </button>
                            <button
                              onClick={async () => {
                                const dest = await pickFolder({ title: `Restore "${item.fileNode.name}" to…`, confirmLabel: "Restore", start: parentOf(item.originalPath) });
                                if (dest !== null) restore(item, dest);
                              }}
                              className="p-2 rounded-md hover:bg-[hsl(var(--accent))]"
                              title="Restore to a different folder"
                              aria-label="Restore to"
                            >
                              <FolderInput size={16} />
                            </button>
                          </>
                        )}
                        {caps.canDelete && (
                          <button onClick={() => deleteForever(item)} className="p-2 rounded-md hover:bg-red-500/10 text-red-500" title="Delete forever" aria-label="Delete forever">
                            <X size={16} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ))}

      {/* WINDOWS / OS TRASH ($RECYCLE.BIN) */}
      {isOwner && tab === "windows" && (
        <div>
          {winMeta.mediaMountWarning && (
            <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300">
              {winMeta.warningReason ?? "Media drive unavailable."}
            </div>
          )}
          {winLoading ? (
            <div className="flex justify-center py-20 text-[hsl(var(--muted-foreground))]">
              <Loader2 className="animate-spin" />
            </div>
          ) : shownWin.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 text-[hsl(var(--muted-foreground))]">
              <Trash2 size={44} strokeWidth={1.2} className="mb-3 opacity-40" />
              <p className="text-sm">{winItems.length ? "Nothing matches" : "No Windows/OS recycle bin items found on this SSD"}</p>
            </div>
          ) : (
            <>
              <div className="px-4 sm:px-6 py-2.5 bg-[hsl(var(--accent)/0.35)] border-b flex flex-wrap items-center justify-between gap-2 text-xs text-[hsl(var(--muted-foreground))] tabular-nums">
                <span>
                  {winItems.length} recycled item(s) · {winMeta.totalFiles.toLocaleString()} file(s) · <strong className="text-[hsl(var(--foreground))]">{formatBytes(Number(winMeta.totalBytes))}</strong> total
                  {winMeta.roots.length > 0 ? ` in ${winMeta.roots.join(", ")}` : ""}
                </span>
                {winMeta.truncated && <span className="text-amber-600 dark:text-amber-400">List truncated (Empty clears everything).</span>}
              </div>
              <ul className="divide-y">
                {shownWin.map((item) => (
                  <li key={item.id} className="flex items-center gap-3 px-4 sm:px-6 py-3 hover:bg-[hsl(var(--accent)/0.4)]">
                    <div className="w-10 h-10 rounded-md bg-[hsl(var(--accent))] flex items-center justify-center shrink-0 text-[hsl(var(--muted-foreground))]">
                      {item.isDir ? <Folder size={18} /> : <File size={18} />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate flex items-center gap-2">
                        <span>{item.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] shrink-0">{item.trashRoot}</span>
                      </p>
                      <p className="text-xs text-[hsl(var(--muted-foreground))] truncate tabular-nums">
                        {formatBytes(Number(item.sizeBytes))}
                        {item.isDir ? ` · ${item.fileCount.toLocaleString()} file(s)` : ""}
                        {item.originalPath ? ` · Was: ${item.originalPath}` : ` · ${item.relativePath}`}
                        {item.deletedAt ? ` · Deleted ${new Date(item.deletedAt).toLocaleString()}` : ""}
                      </p>
                    </div>
                    {busy === item.relativePath ? (
                      <Loader2 size={16} className="animate-spin text-[hsl(var(--muted-foreground))] mx-2 shrink-0" />
                    ) : (
                      <button
                        onClick={() => void deleteSystemPath(item.relativePath, item.name, item.sizeBytes, "windows")}
                        className="p-2 rounded-md hover:bg-red-500/10 text-red-500 shrink-0"
                        title="Delete forever"
                        aria-label="Delete forever"
                      >
                        <X size={16} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      {/* HIDDEN & OS FILES */}
      {isOwner && tab === "hidden" && (
        <div>
          <div className="px-4 sm:px-6 py-2.5 border-b bg-[hsl(var(--accent)/0.25)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ["all", "All"],
                ["trash", "OS Trash"],
                ["os", "OS Metadata"],
                ["hidden", "Hidden"],
                ["loom", "Loom Internal"],
              ] as const).map(([cat, label]) => (
                <button
                  key={cat}
                  onClick={() => {
                    setHiddenCategory(cat);
                    void loadHidden(cat);
                  }}
                  className={cn(
                    "px-2.5 py-1 rounded-md border text-[11px] font-medium transition-colors",
                    hiddenCategory === cat
                      ? "bg-[hsl(var(--card))] border-[hsl(var(--primary)/0.5)] text-[hsl(var(--foreground))]"
                      : "border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="text-[hsl(var(--muted-foreground))] tabular-nums">
              {formatBytes(Number(hiddenMeta.totalBytes))} total{hiddenMeta.truncated ? " (truncated)" : ""}
            </span>
          </div>
          {hiddenMeta.mediaMountWarning && (
            <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300">
              {hiddenMeta.warningReason ?? "Media drive unavailable."}
            </div>
          )}
          {hiddenLoading ? (
            <div className="flex justify-center py-20 text-[hsl(var(--muted-foreground))]">
              <Loader2 className="animate-spin" />
            </div>
          ) : shownHidden.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 text-[hsl(var(--muted-foreground))]">
              <EyeOff size={44} strokeWidth={1.2} className="mb-3 opacity-40" />
              <p className="text-sm">{hiddenItems.length ? "Nothing matches" : "No hidden or OS files found"}</p>
            </div>
          ) : (
            <ul className="divide-y">
              {shownHidden.map((item) => (
                <li key={item.relativePath} className="flex items-center gap-3 px-4 sm:px-6 py-3 hover:bg-[hsl(var(--accent)/0.4)]">
                  <div className="w-10 h-10 rounded-md bg-[hsl(var(--accent))] flex items-center justify-center shrink-0 text-[hsl(var(--muted-foreground))]">
                    {item.isDir ? <Folder size={18} /> : <File size={18} />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate flex flex-wrap items-center gap-2">
                      <span>{item.name}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">{HIDDEN_CAT_LABELS[item.category]}</span>
                      {!item.canDelete && (
                        <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/12 text-amber-700 dark:text-amber-400">
                          <Lock size={10} /> Protected
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-[hsl(var(--muted-foreground))] truncate tabular-nums">
                      {item.relativePath} · {formatBytes(Number(item.sizeBytes))}
                      {item.isDir ? ` · ${item.fileCount.toLocaleString()} file(s)` : ""}
                      {item.note ? ` · ${item.note}` : ""}
                    </p>
                  </div>
                  {item.canDelete && (
                    busy === item.relativePath ? (
                      <Loader2 size={16} className="animate-spin text-[hsl(var(--muted-foreground))] mx-2 shrink-0" />
                    ) : (
                      <button
                        onClick={() => void deleteSystemPath(item.relativePath, item.name, item.sizeBytes, "hidden")}
                        className="p-2 rounded-md hover:bg-red-500/10 text-red-500 shrink-0"
                        title="Delete forever"
                        aria-label="Delete forever"
                      >
                        <X size={16} />
                      </button>
                    )
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
