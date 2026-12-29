"use client";

import { useEffect, useState } from "react";
import { Loader2, Play, Pause, CheckCircle2, XCircle, Clock, Trash2, Square, ListX, Cpu, Zap } from "lucide-react";
import { dialogs } from "@/components/ui/Dialog";
import { formatDurationMs } from "@/lib/utils";

interface ScanJob {
  id: string; type: string; status: string;
  requestedAt: string; startedAt: string | null; completedAt: string | null; error: string | null;
  processedFiles?: number;
  totalFiles?: number;
  durationMs?: number | null;
}

interface HardwareReport {
  cpuCount: number;
  ramMb: number;
  detectedTier: "low" | "medium" | "high";
  selectedProfile: "auto" | "eco" | "balanced" | "fast";
  effectiveProfile: "eco" | "balanced" | "fast";
  envPinned: boolean;
  limits: {
    workerConcurrency: number;
    sharpThreads: number;
    ffmpegThreads: number;
    maxTranscodes: number;
    uploadSettleMs: number;
  };
}

interface UploadActivity {
  activeUploads: number;
  pausedByUser: boolean;
  forced: boolean;
  waitingForUploads: boolean;
}

function StatusIcon({ status }: { status: string }) {
  if (status === "COMPLETED") return <CheckCircle2 size={14} className="text-emerald-500" />;
  if (status === "FAILED") return <XCircle size={14} className="text-rose-500" />;
  if (status === "RUNNING") return <Loader2 size={14} className="animate-spin text-[hsl(var(--primary))]" />;
  return <Clock size={14} className="text-[hsl(var(--muted-foreground))]" />;
}

export function ScanPanel() {
  const [jobs, setJobs] = useState<ScanJob[]>([]);
  const [scannerStatus, setScannerStatus] = useState("idle");
  const [online, setOnline] = useState(true);
  const [queue, setQueue] = useState<{ pending: number; running: number; failedLast24h: number } | null>(null);
  const [hardware, setHardware] = useState<HardwareReport | null>(null);
  const [activity, setActivity] = useState<UploadActivity | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const handleDelete = async (id: string) => {
    await fetch(`/api/scan?id=${id}`, { method: "DELETE" });
    load();
  };

  const load = () => {
    fetch("/api/scan", { cache: "no-store" }).then(r => r.json()).then(d => {
      setJobs(d.jobs ?? []);
      setScannerStatus(d.scannerStatus ?? "idle");
      setOnline(d.scannerOnline !== false);
      setQueue(d.processing ?? null);
      if (d.hardware) setHardware(d.hardware);
      if (d.uploadActivity) setActivity(d.uploadActivity);
      setLoading(false);
    }).catch(() => setLoading(false));
  };

  const setProfile = async (profile: HardwareReport["selectedProfile"]) => {
    setSavingProfile(true);
    try {
      const r = await fetch("/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_profile", profile }),
      });
      if (r.ok) {
        const d = await r.json();
        if (d.hardware) setHardware(d.hardware);
      }
      load();
    } finally {
      setSavingProfile(false);
    }
  };

  const sendAction = async (action: "process_now" | "pause_processing" | "resume_processing") => {
    await fetch("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    load();
  };

  const isRunning = jobs.some(j => j.status === "RUNNING") || !!(queue && queue.pending + queue.running > 0);
  useEffect(() => { load(); const i = setInterval(load, isRunning ? 3000 : 10000); return () => clearInterval(i); }, [isRunning]);

  const trigger = async () => {
    setTriggering(true);
    await fetch("/api/scan", { method: "POST" });
    setTimeout(() => { load(); setTriggering(false); }, 500);
  };

  const [videoCacheStats, setVideoCacheStats] = useState<{ usedBytes: number, cachedVideos: number } | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  const [thumbStats, setThumbStats] = useState<{ thumbCount: number, previewCount: number, physicalFiles: number } | null>(null);
  const [resettingThumbs, setResettingThumbs] = useState(false);

  const loadThumbStats = () => {
    fetch("/api/thumbnail-cache").then(r => r.json()).then(d => {
      if (!d.error) setThumbStats(d);
    }).catch(() => {});
  };

  const loadStats = () => {
    fetch("/api/video-cache").then(r => r.json()).then(d => {
      if (!d.error) setVideoCacheStats(d);
    }).catch(() => {});
  };

  useEffect(() => { loadStats(); loadThumbStats(); }, []);

  const resetThumbnailCache = async () => {
    const ok = await dialogs.confirm({
      title: "Reset Thumbnail & Preview Cache?",
      message: "This deletes all thumbnails and previews and regenerates them in the background. Your original files are not touched.",
      confirmLabel: "Reset Cache",
      danger: true,
    });
    if (!ok) return;
    setResettingThumbs(true);
    await fetch("/api/thumbnail-cache", { method: "DELETE" }); // also queues the rescan
    loadThumbStats();
    load();
    setResettingThumbs(false);
  };

  const clearVideoCache = async () => {
    const ok = await dialogs.confirm({
      title: "Clear Converted-Video Cache?",
      message: "Videos are converted again the next time they're played. Your original files are not touched.",
      confirmLabel: "Clear Cache",
      danger: true,
    });
    if (!ok) return;
    setClearingCache(true);
    await fetch("/api/video-cache", { method: "DELETE" });
    loadStats();
    setClearingCache(false);
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="text-base font-semibold">Scanner</h2>
        <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">
          Files uploaded through Loom are indexed and get thumbnails automatically. Loom doesn&apos;t watch the drive (so it can sleep), so files you add or change outside Loom show up after a scan. Scans only compare file sizes and dates; new photos and videos are then processed in the background.
        </p>
      </div>

      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium flex items-center gap-2">
            Scanner
            <span className={`inline-block w-2 h-2 rounded-full ${online ? "bg-emerald-500" : "bg-red-500"}`} title={online ? "Running" : "Not responding"} />
          </p>
          <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
            {!online
              ? "Not responding — check `docker compose logs loom-scanner`"
              : scannerStatus === "scanning"
                ? "Scanning…"
                : scannerStatus === "waiting_for_uploads"
                  ? "Paused automatically while uploads finish (keeping transfers fast)"
                  : scannerStatus === "paused"
                    ? "Paused by Owner"
                    : scannerStatus === "processing"
                      ? "Generating thumbnails in background…"
                      : "Idle"}
            {queue && (queue.pending + queue.running > 0) && ` · ${queue.running + queue.pending} queued`}
            {queue && queue.failedLast24h > 0 && ` · ${queue.failedLast24h} failed in the last 24h`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {activity?.pausedByUser ? (
            <button onClick={() => sendAction("resume_processing")} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-[hsl(var(--accent))]">
              <Play size={13} /> Resume Background
            </button>
          ) : (
            <button onClick={() => sendAction("pause_processing")} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-[hsl(var(--accent))]">
              <Pause size={13} /> Pause Background
            </button>
          )}
          {queue && queue.pending > 0 && (activity?.waitingForUploads || activity?.pausedByUser) && (
            <button onClick={() => sendAction("process_now")} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-[hsl(var(--accent))]">
              <Zap size={13} /> Process Now
            </button>
          )}
          <button id="scan-full" onClick={() => trigger()} disabled={triggering} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 transition-opacity disabled:opacity-60">
            {triggering ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Scan Now
          </button>
        </div>
      </div>

      {hardware && (
        <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium flex items-center gap-2">
                <Cpu size={15} className="text-[hsl(var(--primary))]" />
                Hardware Auto-Tuning
              </p>
              <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
                Detected {hardware.cpuCount} CPU core{hardware.cpuCount === 1 ? "" : "s"} · {(hardware.ramMb / 1024).toFixed(1)} GB RAM ({hardware.detectedTier} tier).
                Thumbnails defer until active uploads settle so transfers stay responsive.
              </p>
            </div>
            <select
              aria-label="Performance profile"
              disabled={savingProfile}
              value={hardware.selectedProfile}
              onChange={(e) => setProfile(e.target.value as HardwareReport["selectedProfile"])}
              className="px-3 py-1.5 text-sm rounded-lg border bg-[hsl(var(--background))] shrink-0"
            >
              <option value="auto">Auto ({hardware.effectiveProfile})</option>
              <option value="eco">Eco (1 worker, low impact)</option>
              <option value="balanced">Balanced (2 workers)</option>
              <option value="fast">Fast (max concurrency)</option>
            </select>
          </div>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
            Active limits: {hardware.limits.workerConcurrency} background worker{hardware.limits.workerConcurrency === 1 ? "" : "s"} ·{" "}
            {hardware.limits.ffmpegThreads} FFmpeg thread{hardware.limits.ffmpegThreads === 1 ? "" : "s"} ·{" "}
            {hardware.limits.maxTranscodes} max concurrent stream transcode{hardware.limits.maxTranscodes === 1 ? "" : "s"}
            {hardware.envPinned ? " (some values pinned by environment)" : ""}
          </p>
        </div>
      )}

      {/* ── Thumbnail & Preview Cache ──────────────────────────────────── */}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium">Thumbnail &amp; Preview Cache</p>
          <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
            {thumbStats
              ? `${thumbStats.thumbCount} thumbnails · ${thumbStats.previewCount} previews · ${thumbStats.physicalFiles} cached files`
              : "Loading..."}
          </p>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1 max-w-xs">
            Resets all thumbnail/preview data and queues a fresh rescan to regenerate everything.
          </p>
        </div>
        <div className="flex gap-2 shrink-0">
          <button
            id="reset-thumbnail-cache"
            onClick={resetThumbnailCache}
            disabled={resettingThumbs}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--destructive)/0.1)] text-[hsl(var(--destructive))] rounded-lg hover:bg-[hsl(var(--destructive)/0.2)] transition-colors disabled:opacity-60 shrink-0"
          >
            {resettingThumbs ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} Reset Cache
          </button>
        </div>
      </div>

      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium">HLS Video Cache</p>
          <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
            {videoCacheStats ? (
              `${(videoCacheStats.usedBytes / 1e9).toFixed(2)} GB of converted video segments (${videoCacheStats.cachedVideos} videos probed)`
            ) : "Loading..."}
          </p>
        </div>
        <div className="flex gap-2">
          <button id="clear-video-cache" onClick={clearVideoCache} disabled={clearingCache || !videoCacheStats} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--destructive)/0.1)] text-[hsl(var(--destructive))] rounded-lg hover:bg-[hsl(var(--destructive)/0.2)] transition-colors disabled:opacity-60">
            {clearingCache ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} Clear Cache
          </button>
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold">Recent jobs</h3>
          {jobs.length > 0 && (
            <button
              onClick={async () => {
                await fetch("/api/scan", { method: "DELETE" });
                load();
              }}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive)/0.1)] rounded-md transition-colors"
            >
              <ListX size={13} /> Clear All Jobs
            </button>
          )}
        </div>
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
        ) : jobs.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))] text-center py-8">No scan jobs yet.</p>
        ) : (
          <div className="divide-y border rounded-xl overflow-hidden">
            {(showAll ? jobs : jobs.slice(0, 3)).map(job => (
              <div key={job.id} className="flex items-center gap-3 px-4 py-3">
                <StatusIcon status={job.status} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between mb-0.5">
                    <p className="text-sm font-medium">
                      {job.type === "FULL_RESCAN" ? "Rescan Library" : job.type === "INDEX_FILE" ? "Index file" : job.type}
                    </p>
                    {job.status === "RUNNING" && typeof job.processedFiles === 'number' && typeof job.totalFiles === 'number' && job.totalFiles > 0 && (
                      <span className="text-xs font-medium text-[hsl(var(--primary))]">
                        {Math.round((job.processedFiles / job.totalFiles) * 100)}%
                      </span>
                    )}
                  </div>
                  
                  {job.status === "RUNNING" && typeof job.processedFiles === 'number' && typeof job.totalFiles === 'number' && job.totalFiles > 0 ? (
                    <div className="mt-1 mb-1.5">
                      <div className="h-1.5 w-full bg-[hsl(var(--accent))] rounded-full overflow-hidden">
                        <div 
                          className="h-full bg-[hsl(var(--primary))] transition-all duration-500" 
                          style={{ width: `${Math.min(100, Math.max(0, (job.processedFiles / job.totalFiles) * 100))}%` }} 
                        />
                      </div>
                      <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1">
                        Scanning: {job.processedFiles.toLocaleString()} / {job.totalFiles.toLocaleString()} files
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      {new Date(job.requestedAt).toLocaleString()}
                      {job.status === "COMPLETED" && job.processedFiles !== undefined ? ` • Processed ${job.processedFiles.toLocaleString()} files` : ''}
                      {(() => {
                        const dur = job.durationMs ?? (job.startedAt && job.completedAt ? Math.max(0, new Date(job.completedAt).getTime() - new Date(job.startedAt).getTime()) : null);
                        return dur !== null ? ` • Took ${formatDurationMs(dur)}` : "";
                      })()}
                    </p>
                  )}
                  {job.error && <p className="text-xs text-[hsl(var(--destructive))] mt-0.5">{job.error}</p>}
                </div>
                <div className="flex items-center gap-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium capitalize
                    ${job.status === "COMPLETED" ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" :
                      job.status === "FAILED" ? "bg-rose-500/10 text-rose-600 dark:text-rose-400" :
                      job.status === "RUNNING" ? "bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))]" :
                      job.status === "CANCELLED" ? "bg-orange-500/10 text-orange-600 dark:text-orange-400" :
                      "bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]"}`}>
                    {job.status.toLowerCase()}
                  </span>
                  {(job.status === "RUNNING" || job.status === "PENDING") ? (
                    <button onClick={() => handleDelete(job.id)} className="p-1.5 text-[hsl(var(--muted-foreground))] hover:text-rose-500 hover:bg-rose-500/10 rounded-md transition-colors" title="Stop scan">
                      <Square size={14} className="fill-current" />
                    </button>
                  ) : (
                    <button onClick={() => handleDelete(job.id)} className="p-1.5 text-[hsl(var(--muted-foreground))] hover:text-rose-500 hover:bg-rose-500/10 rounded-md transition-colors" title="Delete log">
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
            {jobs.length > 3 && (
              <button 
                onClick={() => setShowAll(!showAll)} 
                className="w-full py-3 text-sm font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent)/0.5)] transition-colors"
              >
                {showAll ? "Show less" : `View all ${jobs.length} jobs`}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
