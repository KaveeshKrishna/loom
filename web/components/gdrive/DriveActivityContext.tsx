"use client";

/**
 * DriveActivityContext — global provider mounted in MainShell keeping direct
 * Google Drive resumable uploads AND server-side GDRIVE_* transfer jobs alive
 * across page/tab/account switches (matching UploadProvider for local SSD).
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Pause, Play, RotateCcw, Trash2, X, ChevronDown, ChevronUp, Lock, ArrowRightLeft, AlertTriangle, CheckCircle2, Cloud } from "lucide-react";
import { cn, formatBytes, formatDurationMs } from "@/lib/utils";
import { onJobEvent, type JobEvent } from "@/lib/client/live";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";

export interface GlobalDriveUploadItem {
  id: string;
  accountId: string;
  accountLabel: string;
  batchId: string;
  sessionId?: string;
  name: string;
  relPath: string;
  parentId: string;
  size: number;
  received: number;
  pct: number;
  speedBps: number;
  encrypted: boolean;
  conflict: "keep" | "replace" | "skip";
  status: "queued" | "uploading" | "paused" | "waiting_offline" | "done" | "error" | "skipped";
  error?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
}

export interface GlobalDriveJob {
  id: string;
  kind: string;
  status: string;
  progress: number;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  activeMs?: number;
  durationMs?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  paused?: boolean;
  error?: string;
}

interface CtxValue {
  uploads: GlobalDriveUploadItem[];
  jobs: GlobalDriveJob[];
  enqueueDriveUploads: (opts: {
    accountId: string;
    accountLabel: string;
    parentId: string;
    files: { file: File; relPath: string }[];
    conflict: "keep" | "replace" | "skip";
    encrypt: boolean;
    onBatchDone?: () => void;
  }) => Promise<void>;
  pauseAll: () => void;
  resumeAll: () => void;
  togglePause: (id: string) => void;
  retry: (id: string) => void;
  cancelBatch: (batchId: string) => Promise<void>;
  controlJob: (id: string, action: "pause" | "resume" | "cancel") => Promise<void>;
  clearDone: () => void;
}

const DriveActivityCtx = createContext<CtxValue | null>(null);

export function useDriveActivity(): CtxValue {
  const c = useContext(DriveActivityCtx);
  if (!c) throw new Error("useDriveActivity must be used inside DriveActivityProvider");
  return c;
}

export function DriveActivityProvider({ children }: { children: ReactNode }) {
  const [uploads, setUploads] = useState<GlobalDriveUploadItem[]>([]);
  const [jobs, setJobs] = useState<GlobalDriveJob[]>([]);

  const sourcesRef = useRef(new Map<string, { file: File; item: GlobalDriveUploadItem; onBatchDone?: () => void; retriedMissing?: boolean }>());
  const batchDoneFiredRef = useRef(new Set<string>());
  const pausedRef = useRef(new Set<string>());
  const cancelledBatchesRef = useRef(new Set<string>());
  const initCtrlsRef = useRef(new Map<string, AbortController>());
  const activeWorkersRef = useRef(0);
  const pumpRef = useRef<() => void>(() => {});

  // Hydrate running Drive transfer jobs from server on mount & listen for SSE updates.
  useEffect(() => {
    fetch("/api/fs/jobs", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!Array.isArray(d?.jobs)) return;
        const active = (d.jobs as GlobalDriveJob[]).filter((j) => j.kind?.startsWith("GDRIVE_") && j.status === "RUNNING");
        if (active.length > 0) setJobs(active);
      })
      .catch(() => {});
  }, []);

  useEffect(
    () =>
      onJobEvent((j: JobEvent) => {
        if (!j.kind?.startsWith("GDRIVE_")) return;
        setJobs((prev) => {
          const idx = prev.findIndex((x) => x.id === j.id);
          const next: GlobalDriveJob = {
            id: j.id,
            kind: j.kind,
            status: j.status,
            progress: j.progress ?? 0,
            bytesDone: j.bytesDone ?? 0,
            bytesTotal: j.bytesTotal ?? 0,
            filesDone: j.filesDone ?? 0,
            activeMs: (j as JobEvent & { activeMs?: number }).activeMs,
            durationMs: (j as JobEvent & { durationMs?: number }).durationMs,
            error: j.error,
            paused: idx >= 0 ? prev[idx].paused : false,
          };
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = next;
            return copy;
          }
          return [...prev, next];
        });
        if (j.status === "COMPLETED") {
          toast.success(`${j.kind.replace("GDRIVE_", "").replace(/_/g, " ")} completed`);
          window.dispatchEvent(new Event("loom-refresh"));
        } else if (j.status === "FAILED") {
          toast.error(j.error || "Google Drive transfer failed");
        }
      }),
    []
  );

  // Show instant feedback toast on pure-web Google Drive downloads (native app intercepts in capture phase for Transfers).
  useEffect(() => {
    const onDownloadClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.dataset.loomBrowser != null) return;
      try {
        const u = new URL(a.href, window.location.href);
        if (u.origin !== window.location.origin) return;
        if (!/^\/api\/gdrive\/accounts\/[^/]+\/files\/[^/]+\/serve$/.test(u.pathname)) return;
        if (u.searchParams.get("download") !== "1") return;
        const isExport = u.searchParams.has("exportMime");
        const isEnc = (a.dataset.loomName || a.getAttribute("download") || "").toLowerCase().endsWith(".lmenc");
        toast.info(
          isExport
            ? "Preparing Google Workspace export download…"
            : isEnc
              ? "Decrypting & downloading from Google Drive… (first byte waits for Google Drive)"
              : "Starting Google Drive download… (first byte waits for Google Drive)"
        );
      } catch {
        /* ignore malformed href */
      }
    };
    document.addEventListener("click", onDownloadClick, false);
    return () => document.removeEventListener("click", onDownloadClick, false);
  }, []);

  // Resume waiting_offline uploads when connectivity returns (sync sourcesRef too!).
  useEffect(() => {
    const onOnline = () => {
      for (const s of sourcesRef.current.values()) {
        if (s.item.status === "waiting_offline") {
          s.item = { ...s.item, status: "queued", error: undefined };
        }
      }
      setUploads((prev) => prev.map((u) => (u.status === "waiting_offline" ? { ...u, status: "queued", error: undefined } : u)));
      setTimeout(() => pumpRef.current(), 300);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  const updateItem = useCallback((id: string, patch: Partial<GlobalDriveUploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
    const s = sourcesRef.current.get(id);
    if (s) {
      s.item = { ...s.item, ...patch };
      if (patch.status === "done" || patch.status === "skipped" || patch.status === "error") {
        const bid = s.item.batchId;
        if (s.onBatchDone && !batchDoneFiredRef.current.has(bid)) {
          const allInBatch = [...sourcesRef.current.values()].filter((x) => x.item.batchId === bid);
          if (allInBatch.every((x) => x.item.status === "done" || x.item.status === "skipped" || x.item.status === "error")) {
            batchDoneFiredRef.current.add(bid);
            s.onBatchDone();
          }
        }
      }
    }
  }, []);

  const runOne = useCallback(
    async (id: string) => {
      const entry = sourcesRef.current.get(id);
      if (!entry) return;
      const { file } = entry;
      let item = entry.item;
      if (cancelledBatchesRef.current.has(item.batchId)) {
        updateItem(id, { status: "error", error: "Cancelled" });
        return;
      }

      const startedAt = item.startedAt ?? Date.now();
      try {
        updateItem(id, { status: "uploading", error: undefined, startedAt });
        let sessionId = item.sessionId;
        let chunkSize = item.encrypted ? 4 * 1024 * 1024 - 28 : 8 * 1024 * 1024;
        let offset = item.received;

        if (!sessionId) {
          const ctrl = new AbortController();
          initCtrlsRef.current.set(id, ctrl);
          const initRes = await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: ctrl.signal,
            body: JSON.stringify({
              parentId: item.parentId,
              name: item.name,
              size: file.size,
              mimeType: file.type || undefined,
              lastModified: file.lastModified,
              conflictAction: item.conflict,
              batchId: item.batchId,
              encrypt: item.encrypted,
            }),
          }).finally(() => initCtrlsRef.current.delete(id));

          const initData = await initRes.json().catch(() => ({}));
          if (!initRes.ok) throw new Error(initData.error || `Failed to start upload (${initRes.status})`);
          if (initData.skipped) {
            updateItem(id, { status: "skipped", pct: 100 });
            return;
          }
          sessionId = initData.sessionId as string;
          chunkSize = Number(initData.chunkSize) || chunkSize;
          offset = Number(initData.received) || 0;
          if (cancelledBatchesRef.current.has(item.batchId)) {
            await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
            return;
          }
          updateItem(id, { sessionId, received: offset, pct: file.size > 0 ? Math.floor((offset / file.size) * 100) : 0 });
          item = { ...item, sessionId };
        } else {
          const stRes = await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}`);
          if (stRes.ok) {
            const st = await stRes.json();
            if (st.status === "COMPLETED") {
              updateItem(id, { status: "done", pct: 100, received: file.size, speedBps: 0 });
              entry.onBatchDone?.();
              return;
            }
            if (st.status === "ACTIVE") {
              offset = Number(st.received) || 0;
              if (st.chunkSize) chunkSize = Number(st.chunkSize);
            }
          } else if ((stRes.status === 404 || stRes.status === 410) && !entry.retriedMissing) {
            entry.retriedMissing = true;
            updateItem(id, { sessionId: undefined, received: 0, pct: 0 });
            entry.item.sessionId = undefined;
            return runOne(id);
          } else if (stRes.status === 404 || stRes.status === 410) {
            throw new Error("Upload session expired on Google Drive. Please retry.");
          }
        }

        if (file.size === 0) {
          const r = await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}?offset=0`, {
            method: "PUT",
            body: new Blob([]),
          });
          if (!r.ok) {
            const d = await r.json().catch(() => ({}));
            throw new Error(d.error || "Failed to upload empty file");
          }
          const completedAt = Date.now();
          updateItem(id, { status: "done", pct: 100, received: 0, speedBps: 0, completedAt, durationMs: Math.max(0, completedAt - startedAt) });
          window.dispatchEvent(new Event("loom-refresh"));
          return;
        }

        while (offset < file.size) {
          if (cancelledBatchesRef.current.has(item.batchId)) {
            await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
            return;
          }
          if (pausedRef.current.has(id)) {
            updateItem(id, { status: "paused", speedBps: 0 });
            return;
          }
          if (!navigator.onLine) {
            updateItem(id, { status: "waiting_offline", speedBps: 0, error: "Waiting for internet connection…" });
            return;
          }
          const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
          const t0 = Date.now();
          let ok = false;
          for (let attempt = 0; attempt < 4; attempt++) {
            if (cancelledBatchesRef.current.has(item.batchId)) {
              await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
              return;
            }
            try {
              const ctrl = new AbortController();
              initCtrlsRef.current.set(id, ctrl);
              const r = await fetch(`/api/gdrive/accounts/${item.accountId}/upload/sessions/${sessionId}?offset=${offset}`, {
                method: "PUT",
                headers: { "Content-Type": "application/octet-stream" },
                signal: ctrl.signal,
                body: slice,
              }).finally(() => initCtrlsRef.current.delete(id));
              const d = await r.json().catch(() => ({}));
              if (!r.ok) {
                if (r.status === 429 || r.status >= 500) {
                  await new Promise((res) => setTimeout(res, 700 * 2 ** attempt));
                  continue;
                }
                throw new Error(d.error || `Chunk failed (${r.status})`);
              }
              const elapsedSec = Math.max(0.05, (Date.now() - t0) / 1000);
              offset = d.done ? file.size : Number(d.received) || offset + slice.size;
              const completedAt = d.done ? Date.now() : undefined;
              updateItem(id, {
                received: offset,
                pct: Math.min(100, Math.floor((offset / file.size) * 100)),
                speedBps: Math.round(slice.size / elapsedSec),
                ...(d.done ? { status: "done", pct: 100, speedBps: 0, completedAt, durationMs: Math.max(0, completedAt! - startedAt) } : {}),
              });
              ok = true;
              if (d.done) {
                window.dispatchEvent(new Event("loom-refresh"));
                return;
              }
              break;
            } catch (err) {
              if (pausedRef.current.has(id)) {
                updateItem(id, { status: "paused", speedBps: 0 });
                return;
              }
              if ((err as Error)?.name === "AbortError" || cancelledBatchesRef.current.has(item.batchId)) return;
              if (!navigator.onLine) {
                updateItem(id, { status: "waiting_offline", speedBps: 0, error: "Waiting for internet connection…" });
                return;
              }
              if (attempt === 3) throw err;
              await new Promise((res) => setTimeout(res, 700 * 2 ** attempt));
            }
          }
          if (!ok) throw new Error("Chunk retry limit reached");
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || cancelledBatchesRef.current.has(item.batchId)) return;
        updateItem(id, { status: "error", speedBps: 0, error: (err as Error).message || "Upload failed" });
      }
    },
    [updateItem]
  );

  const pump = useCallback(() => {
    const MAX_CONCURRENT = 2;
    while (activeWorkersRef.current < MAX_CONCURRENT) {
      const next = [...sourcesRef.current.values()].find(
        (s) => s.item.status === "queued" && !pausedRef.current.has(s.item.id) && !cancelledBatchesRef.current.has(s.item.batchId)
      );
      if (!next) break;
      activeWorkersRef.current++;
      void runOne(next.item.id).finally(() => {
        activeWorkersRef.current--;
        pumpRef.current();
      });
    }
  }, [runOne]);
  pumpRef.current = pump;

  const ensureFolderPath = async (accountId: string, rootParentId: string, relDir: string, batchId: string, cache: Map<string, string>): Promise<string> => {
    if (!relDir) return rootParentId;
    if (cache.has(relDir)) return cache.get(relDir)!;
    const parts = relDir.split("/").filter(Boolean);
    let cur = rootParentId;
    let built = "";
    for (const part of parts) {
      built = built ? `${built}/${part}` : part;
      if (cache.has(built)) {
        cur = cache.get(built)!;
        continue;
      }
      const res = await fetch(`/api/gdrive/accounts/${accountId}/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId: cur, name: part, ifExists: "reuse", batchId }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.folder?.id) throw new Error(d.error || `Could not create folder "${part}"`);
      cur = d.folder.id;
      cache.set(built, cur);
    }
    return cur;
  };

  const enqueueDriveUploads: CtxValue["enqueueDriveUploads"] = useCallback(
    async ({ accountId, accountLabel, parentId, files, conflict, encrypt, onBatchDone }) => {
      const batchId = `gd_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const dirCache = new Map<string, string>([["", parentId]]);
      const placeholderItems: GlobalDriveUploadItem[] = [];

      // Create nested folder structure cleanly while showing immediate visual activity.
      const toastId = files.some((f) => f.relPath.includes("/")) ? toast.loading?.(`Preparing ${files.length} file(s) for ${accountLabel}…`) : null;
      try {
        for (const f of files) {
          const relDir = f.relPath.includes("/") ? f.relPath.slice(0, f.relPath.lastIndexOf("/")) : "";
          const targetParent = relDir ? await ensureFolderPath(accountId, parentId, relDir, batchId, dirCache) : parentId;
          const id = `${batchId}_${Math.random().toString(16).slice(2, 8)}`;
          const item: GlobalDriveUploadItem = {
            id,
            accountId,
            accountLabel,
            batchId,
            name: f.file.name,
            relPath: f.relPath,
            parentId: targetParent,
            size: f.file.size,
            received: 0,
            pct: 0,
            speedBps: 0,
            encrypted: encrypt,
            conflict,
            status: "queued",
          };
          sourcesRef.current.set(id, { file: f.file, item, onBatchDone });
          placeholderItems.push(item);
        }
      } catch (err) {
        if (toastId) toast.dismiss(toastId);
        toast.error((err as Error).message || "Failed to prepare Drive folders");
        return;
      }
      if (toastId) toast.dismiss(toastId);
      setUploads((prev) => [...prev, ...placeholderItems]);
      pump();
    },
    [pump]
  );

  const pauseAll = useCallback(() => {
    for (const s of sourcesRef.current.values()) {
      if (s.item.status === "uploading" || s.item.status === "queued" || s.item.status === "waiting_offline") {
        pausedRef.current.add(s.item.id);
        initCtrlsRef.current.get(s.item.id)?.abort();
        updateItem(s.item.id, { status: "paused", speedBps: 0 });
      }
    }
  }, [updateItem]);

  const resumeAll = useCallback(() => {
    for (const s of sourcesRef.current.values()) {
      if (s.item.status === "paused") {
        pausedRef.current.delete(s.item.id);
        updateItem(s.item.id, { status: "queued", error: undefined });
      }
    }
    pump();
  }, [pump, updateItem]);

  const togglePause = useCallback(
    (id: string) => {
      const s = sourcesRef.current.get(id);
      if (!s) return;
      if (s.item.status === "paused") {
        pausedRef.current.delete(id);
        updateItem(id, { status: "queued", error: undefined });
        pump();
      } else {
        pausedRef.current.add(id);
        initCtrlsRef.current.get(id)?.abort();
        updateItem(id, { status: "paused", speedBps: 0 });
      }
    },
    [pump, updateItem]
  );

  const retry = useCallback(
    (id: string) => {
      pausedRef.current.delete(id);
      updateItem(id, { status: "queued", error: undefined });
      pump();
    },
    [pump, updateItem]
  );

  const cancelBatch = useCallback(async (batchId: string) => {
    const batchItems = [...sourcesRef.current.values()].filter((s) => s.item.batchId === batchId);
    if (batchItems.length === 0) return;
    const accountId = batchItems[0].item.accountId;
    const wipe = await dialogs.confirm({
      title: "Cancel & wipe partial uploads?",
      message: "OK wipes unfinished sessions and newly created files/folders from this batch on Google Drive (pre-existing files are untouched). Cancel keeps finished files and stops only remaining chunks.",
      confirmLabel: "Wipe Batch",
      danger: true,
    });
    cancelledBatchesRef.current.add(batchId);
    for (const s of batchItems) {
      initCtrlsRef.current.get(s.item.id)?.abort();
      if (s.item.sessionId && s.item.status !== "done") {
        await fetch(`/api/gdrive/accounts/${accountId}/upload/sessions/${s.item.sessionId}`, { method: "DELETE" }).catch(() => {});
      }
    }
    if (wipe) {
      await fetch(`/api/gdrive/accounts/${accountId}/upload/wipe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId }),
      }).catch(() => {});
      toast.success("Batch wiped from Google Drive");
      window.dispatchEvent(new Event("loom-refresh"));
    } else {
      toast.success("Upload batch stopped");
    }
    setUploads((prev) => prev.filter((u) => u.batchId !== batchId));
    for (const s of batchItems) sourcesRef.current.delete(s.item.id);
  }, []);

  const clearDone = useCallback(() => {
    setUploads((prev) => prev.filter((u) => u.status !== "done" && u.status !== "skipped"));
    setJobs((prev) => prev.filter((j) => j.status === "RUNNING"));
    for (const [id, s] of sourcesRef.current) {
      if (s.item.status === "done" || s.item.status === "skipped") sourcesRef.current.delete(id);
    }
  }, []);

  const controlJob = async (id: string, action: "pause" | "resume" | "cancel") => {
    if (action === "cancel") {
      await fetch(`/api/fs/jobs/${id}`, { method: "DELETE" }).catch(() => {});
      return;
    }
    const r = await fetch(`/api/fs/jobs/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      toast.error(d.error || "Could not update transfer job");
      return;
    }
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, paused: action === "pause" } : j)));
  };

  return (
    <DriveActivityCtx.Provider value={{ uploads, jobs, enqueueDriveUploads, pauseAll, resumeAll, togglePause, retry, cancelBatch, controlJob, clearDone }}>
      {children}
    </DriveActivityCtx.Provider>
  );
}

/** Floating card rendered inside MainShell's unified bottom-right Activity Stack. */
export function DriveActivityWidget() {
  const { uploads, jobs, pauseAll, resumeAll, togglePause, retry, cancelBatch, controlJob, clearDone } = useDriveActivity();
  const [collapsed, setCollapsed] = useState(false);

  const activeUploads = uploads.filter((u) => u.status === "uploading" || u.status === "queued" || u.status === "waiting_offline");
  const pausedUploads = uploads.filter((u) => u.status === "paused");
  const activeJobs = jobs.filter((j) => j.status === "RUNNING");
  const totalSpeed = activeUploads.reduce((s, u) => s + (u.speedBps || 0), 0);
  const activeBatchIds = [...new Set(uploads.filter((u) => u.status !== "done" && u.status !== "skipped").map((u) => u.batchId))];
  const visible = uploads.length > 0 || jobs.length > 0;
  if (!visible) return null;

  return (
    <div className="pointer-events-auto w-[min(20rem,calc(100vw-2rem))] bg-[hsl(var(--card))] border rounded-2xl shadow-2xl overflow-hidden text-xs">
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b bg-[hsl(var(--accent)/0.4)]">
        <button onClick={() => setCollapsed((v) => !v)} className="flex items-center gap-1.5 font-semibold min-w-0 flex-1 text-left">
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <Cloud size={12} className="text-sky-500 shrink-0" />
          <span className="truncate">Drive Activity ({activeUploads.length + activeJobs.length})</span>
          {totalSpeed > 0 && <span className="text-[10px] font-normal text-[hsl(var(--muted-foreground))] tabular-nums shrink-0">{formatBytes(totalSpeed)}/s</span>}
        </button>
        <div className="flex items-center gap-1 shrink-0">
          {activeUploads.length > 0 && (
            <button onClick={pauseAll} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause all" aria-label="Pause all"><Pause size={12} /></button>
          )}
          {pausedUploads.length > 0 && (
            <button onClick={resumeAll} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume all" aria-label="Resume all"><Play size={12} /></button>
          )}
          {activeBatchIds.length === 1 && (
            <button onClick={() => void cancelBatch(activeBatchIds[0])} className="p-1 rounded text-rose-500 hover:bg-rose-500/10" title="Cancel / Wipe batch" aria-label="Cancel and wipe batch"><Trash2 size={12} /></button>
          )}
          {activeBatchIds.length > 1 && (
            <button
              onClick={async () => {
                for (const bid of activeBatchIds) await cancelBatch(bid);
              }}
              className="p-1 rounded text-rose-500 hover:bg-rose-500/10"
              title="Cancel all active batches"
              aria-label="Cancel all active batches"
            >
              <Trash2 size={12} />
            </button>
          )}
          <button onClick={clearDone} className="text-[10px] text-[hsl(var(--muted-foreground))] hover:underline px-1">Clear</button>
        </div>
      </div>

      {!collapsed && (
        <div className="max-h-72 overflow-y-auto divide-y">
          {jobs.map((j) => {
            const dur = j.durationMs ?? j.activeMs ?? (j.startedAt && j.completedAt ? Math.max(0, new Date(j.completedAt).getTime() - new Date(j.startedAt).getTime()) : undefined);
            return (
              <div key={j.id} className="px-3.5 py-2 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium truncate">
                    <ArrowRightLeft size={12} className="text-sky-500 shrink-0" />
                    {j.kind.replace("GDRIVE_", "").replace(/_/g, " ")}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {j.status === "RUNNING" && (
                      <>
                        <button onClick={() => void controlJob(j.id, j.paused ? "resume" : "pause")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title={j.paused ? "Resume" : "Pause"}>
                          {j.paused ? <Play size={11} /> : <Pause size={11} />}
                        </button>
                        <button onClick={() => void controlJob(j.id, "cancel")} className="p-1 rounded text-rose-500 hover:bg-rose-500/10" title="Cancel"><X size={11} /></button>
                      </>
                    )}
                    <span className="text-[10px] tabular-nums">{j.status === "RUNNING" ? (j.paused ? "Paused" : `${j.progress}%`) : j.status}</span>
                  </div>
                </div>
                <div className="h-1 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                  <div className={cn("h-full", j.status === "FAILED" ? "bg-rose-500" : j.status === "COMPLETED" ? "bg-emerald-500" : "bg-sky-500")} style={{ width: `${j.progress}%` }} />
                </div>
                {dur !== undefined && j.status !== "RUNNING" && (
                  <p className="text-[10px] text-[hsl(var(--muted-foreground))] tabular-nums">Took {formatDurationMs(dur)}</p>
                )}
                {j.error && <p className="text-[10px] text-rose-500 truncate">{j.error}</p>}
              </div>
            );
          })}
          {uploads.map((u) => {
            const etaSec = u.speedBps > 0 && u.size > u.received ? Math.ceil((u.size - u.received) / u.speedBps) : null;
            return (
              <div key={u.id} className="px-3.5 py-2 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1 truncate min-w-0">
                    {u.encrypted && <Lock size={10} className="text-emerald-500 shrink-0" />}
                    {u.status === "done" && <CheckCircle2 size={11} className="text-emerald-500 shrink-0" />}
                    {u.status === "error" && <AlertTriangle size={11} className="text-rose-500 shrink-0" />}
                    <span className="truncate">{u.name}</span>
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {(u.status === "uploading" || u.status === "queued" || u.status === "waiting_offline") && (
                      <button onClick={() => togglePause(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause"><Pause size={11} /></button>
                    )}
                    {u.status === "paused" && (
                      <button onClick={() => togglePause(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume"><Play size={11} /></button>
                    )}
                    {u.status === "error" && (
                      <button onClick={() => retry(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Retry" aria-label="Retry"><RotateCcw size={11} /></button>
                    )}
                    {u.status !== "done" && u.status !== "skipped" && (
                      <button onClick={() => void cancelBatch(u.batchId)} className="p-1 rounded text-rose-500 hover:bg-rose-500/10" title="Cancel this upload batch" aria-label="Cancel upload batch"><X size={11} /></button>
                    )}
                    <span className="text-[10px] tabular-nums text-[hsl(var(--muted-foreground))]">
                      {u.status === "waiting_offline" ? "Offline" : u.status === "paused" ? "Paused" : u.status === "error" ? "Failed" : u.status === "skipped" ? "Skipped" : `${u.pct}%`}
                    </span>
                  </div>
                </div>
                <div className="h-1 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                  <div
                    className={cn(
                      "h-full transition-all",
                      u.status === "error" ? "bg-rose-500" : u.status === "done" ? "bg-emerald-500" : u.status === "paused" || u.status === "waiting_offline" ? "bg-amber-500" : "bg-[hsl(var(--primary))]"
                    )}
                    style={{ width: `${u.pct}%` }}
                  />
                </div>
                <p className="text-[10px] text-[hsl(var(--muted-foreground))] truncate tabular-nums">
                  {u.error
                    ? u.error
                    : `${u.accountLabel} · ${formatBytes(u.received)} / ${formatBytes(u.size)}${u.status === "done" && u.durationMs !== undefined ? ` · Took ${formatDurationMs(u.durationMs)}` : etaSec !== null ? ` · ~${etaSec}s left` : ""}`}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
