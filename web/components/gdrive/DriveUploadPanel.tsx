"use client";

/**
 * DriveUploadPanel — docked queue showing direct Google Drive resumable uploads
 * (Pause/Resume/Retry/Cancel Keep-vs-Wipe, MB/s, ETA) AND live server-side
 * cross-storage transfer jobs (`Local ↔ Drive`, `Drive ↔ Drive`) via SSE.
 */

import { useEffect, useState } from "react";
import { Pause, Play, RotateCcw, Trash2, X, ChevronDown, ChevronUp, Lock, ArrowRightLeft, AlertTriangle, CheckCircle2 } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { onJobEvent, type JobEvent } from "@/lib/client/live";

export interface DriveUploadItem {
  id: string;
  batchId: string;
  sessionId?: string;
  name: string;
  relPath: string;
  size: number;
  received: number;
  pct: number;
  speedBps: number;
  encrypted: boolean;
  status: "queued" | "uploading" | "paused" | "waiting_offline" | "done" | "error" | "skipped";
  error?: string;
}

interface LiveTransferJob {
  id: string;
  kind: string;
  status: string;
  progress: number;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  paused?: boolean;
  error?: string;
}

export function DriveUploadPanel({
  uploads,
  onPauseAll,
  onResumeAll,
  onTogglePause,
  onRetry,
  onCancelBatch,
  onClearDone,
}: {
  uploads: DriveUploadItem[];
  onPauseAll: () => void;
  onResumeAll: () => void;
  onTogglePause: (id: string) => void;
  onRetry: (id: string) => void;
  onCancelBatch: (batchId: string) => void;
  onClearDone: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [jobs, setJobs] = useState<LiveTransferJob[]>([]);

  useEffect(
    () =>
      onJobEvent((j: JobEvent) => {
        if (!j.kind?.startsWith("GDRIVE_")) return;
        setJobs((prev) => {
          const idx = prev.findIndex((x) => x.id === j.id);
          const next: LiveTransferJob = {
            id: j.id,
            kind: j.kind,
            status: j.status,
            progress: j.progress ?? 0,
            bytesDone: j.bytesDone ?? 0,
            bytesTotal: j.bytesTotal ?? 0,
            filesDone: j.filesDone ?? 0,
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
      }),
    []
  );

  const activeUploads = uploads.filter((u) => u.status === "uploading" || u.status === "queued" || u.status === "waiting_offline");
  const pausedUploads = uploads.filter((u) => u.status === "paused");
  const activeJobs = jobs.filter((j) => j.status === "RUNNING");
  const visible = uploads.length > 0 || jobs.length > 0;
  if (!visible) return null;

  const totalSpeed = activeUploads.reduce((s, u) => s + (u.speedBps || 0), 0);
  const activeBatchIds = [...new Set(uploads.filter((u) => u.status !== "done" && u.status !== "skipped").map((u) => u.batchId))];

  const controlJob = async (id: string, action: "pause" | "resume" | "cancel") => {
    if (action === "cancel") {
      await fetch(`/api/fs/jobs/${id}`, { method: "DELETE" });
    } else {
      await fetch(`/api/fs/jobs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, paused: action === "pause" } : j)));
    }
  };

  return (
    <div className="fixed bottom-4 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] bg-[hsl(var(--card))] border rounded-2xl shadow-2xl overflow-hidden text-xs">
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b bg-[hsl(var(--accent)/0.4)]">
        <button onClick={() => setCollapsed((v) => !v)} className="flex items-center gap-1.5 font-semibold min-w-0 flex-1 text-left">
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <span className="truncate">
            Drive Activity ({activeUploads.length + activeJobs.length} active)
          </span>
          {totalSpeed > 0 && <span className="text-[10px] font-normal text-[hsl(var(--muted-foreground))] tabular-nums shrink-0">{formatBytes(totalSpeed)}/s</span>}
        </button>
        <div className="flex items-center gap-1 shrink-0">
          {activeUploads.length > 0 && (
            <button onClick={onPauseAll} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause all uploads"><Pause size={12} /></button>
          )}
          {pausedUploads.length > 0 && (
            <button onClick={onResumeAll} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume all paused uploads"><Play size={12} /></button>
          )}
          {activeBatchIds.length > 0 && (
            <button onClick={() => onCancelBatch(activeBatchIds[0])} className="p-1 rounded text-rose-500 hover:bg-rose-500/10" title="Cancel batch (Keep or Wipe)"><Trash2 size={12} /></button>
          )}
          <button
            onClick={() => {
              onClearDone();
              setJobs((prev) => prev.filter((j) => j.status === "RUNNING"));
            }}
            className="text-[10px] text-[hsl(var(--muted-foreground))] hover:underline px-1"
          >
            Clear
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="max-h-64 overflow-y-auto divide-y">
          {jobs.map((j) => (
            <div key={j.id} className="px-3.5 py-2 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium truncate">
                  <ArrowRightLeft size={12} className="text-sky-500 shrink-0" />
                  {j.kind.replace("GDRIVE_", "").replace(/_/g, " ")}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {j.status === "RUNNING" && (
                    <>
                      <button onClick={() => controlJob(j.id, j.paused ? "resume" : "pause")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title={j.paused ? "Resume" : "Pause"}>
                        {j.paused ? <Play size={11} /> : <Pause size={11} />}
                      </button>
                      <button onClick={() => controlJob(j.id, "cancel")} className="p-1 rounded text-rose-500 hover:bg-rose-500/10" title="Cancel"><X size={11} /></button>
                    </>
                  )}
                  <span className="text-[10px] tabular-nums">{j.status === "RUNNING" ? (j.paused ? "Paused" : `${j.progress}%`) : j.status}</span>
                </div>
              </div>
              <div className="h-1 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                <div className={cn("h-full", j.status === "FAILED" ? "bg-rose-500" : j.status === "COMPLETED" ? "bg-emerald-500" : "bg-sky-500")} style={{ width: `${j.progress}%` }} />
              </div>
              {j.error && <p className="text-[10px] text-rose-500 truncate">{j.error}</p>}
            </div>
          ))}

          {uploads.slice(-8).map((u) => {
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
                      <button onClick={() => onTogglePause(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause"><Pause size={11} /></button>
                    )}
                    {u.status === "paused" && (
                      <button onClick={() => onTogglePause(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume"><Play size={11} /></button>
                    )}
                    {u.status === "error" && (
                      <button onClick={() => onRetry(u.id)} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Retry"><RotateCcw size={11} /></button>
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
                    : `${formatBytes(u.received)} / ${formatBytes(u.size)}${etaSec !== null ? ` · ~${etaSec}s left` : ""}`}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
