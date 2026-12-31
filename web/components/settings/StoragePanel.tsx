"use client";

/** Settings → Storage: drive usage and what the library is made of. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { HardDrive, Loader2, ShieldAlert, CheckCircle2, AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { api } from "@/lib/client/api";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";
import { useStorageEvents } from "@/lib/client/live";

interface Disk {
  total: number;
  free: number;
  used: number;
}
interface MountStatus {
  mounted: boolean;
  mediaMountWarning: boolean;
  warningReason: string | null;
  entryCount: number;
  indexedFileCount: number;
  maintenanceMode: boolean;
  deviceChanged?: boolean;
  hostUnmountConfigured?: boolean;
  hostMountConfigured?: boolean;
  mountPropagation?: string;
  zeroDowntimeUnmountReady?: boolean;
  safeToUnmount: boolean;
  activeWriters: {
    uploads: number;
    copyJobs: number;
    driveTransfers: number;
    backupRuns: number;
    backupMaintenance?: number;
    backupPausedNotAcked?: number;
    scannerJobs: number;
    total: number;
  };
}
interface Storage {
  media: Disk | null;
  cache: Disk | null;
  breakdown?: Record<string, { bytes: string; files: number }>;
  trashBytes?: string;
  unfinishedUploads?: { count: number; bytes: string };
  mountStatus?: MountStatus;
}

const LABELS: Record<string, { label: string; color: string }> = {
  image: { label: "Photos", color: "bg-violet-500" },
  video: { label: "Videos", color: "bg-rose-500" },
  audio: { label: "Audio", color: "bg-amber-500" },
  document: { label: "Documents", color: "bg-blue-500" },
  other: { label: "Other", color: "bg-slate-400" },
};

function DiskCard({ title, disk, note }: { title: string; disk: Disk | null; note: string }) {
  if (!disk) return null;
  const pct = disk.total ? Math.round((disk.used / disk.total) * 100) : 0;
  return (
    <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium flex items-center gap-2">
          <HardDrive size={15} /> {title}
        </p>
        <p className="text-xs text-[hsl(var(--muted-foreground))]">{formatBytes(disk.free)} free</p>
      </div>
      <div className="mt-3 h-2 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
        <div className={pct > 90 ? "h-full bg-red-500" : pct > 75 ? "h-full bg-amber-500" : "h-full bg-[hsl(var(--primary))]"} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-[hsl(var(--muted-foreground))] mt-2">
        {formatBytes(disk.used)} of {formatBytes(disk.total)} used ({pct}%) · {note}
      </p>
    </div>
  );
}

function UnfinishedUploads({ info, onChange }: { info: { count: number; bytes: string }; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!info.count) return null;
  return (
    <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-start gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium">
          Unfinished uploads · {info.count} ({formatBytes(info.bytes)})
        </p>
        <p className="text-xs text-[hsl(var(--muted-foreground))] mt-1">
          Partial data from uploads that stopped (closed tab, lost connection, power cut). It&apos;s kept hidden so uploads can resume, never shown in
          your folders, and deleted automatically after 24 hours. Clean up removes the ones nobody has touched for 10 minutes.
        </p>
      </div>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await api<{ removed: number; bytes: number }>("/api/upload/sessions?stale=1", { method: "DELETE" });
            toast.success(`Removed ${r.removed} unfinished upload${r.removed === 1 ? "" : "s"} (${formatBytes(r.bytes)})`);
            window.dispatchEvent(new Event("loom-storage-changed"));
            onChange();
          } catch (e) {
            toast.error((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
        className="shrink-0 self-start text-sm px-3 py-1.5 rounded-md border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
      >
        Clean up
      </button>
    </div>
  );
}

function MaintenanceCard({ ms, onChange }: { ms: MountStatus; onChange: () => void }) {
  const [busy, setBusy] = useState(false);

  const unmountSsd = async () => {
    const ok = await dialogs.confirm({
      title: ms.hostUnmountConfigured ? "Unmount external SSD now?" : "Pause Loom and prepare SSD for unmount?",
      message: ms.hostUnmountConfigured
        ? "Loom will block new SSD writes, pause running backups/rescans, wait for active writers to finish, and ask your host manager (Sentinel) to sync and physically unmount the SSD."
        : "Loom will block new SSD writes, pause running backups/rescans, and wait for active writers to finish. (To perform the physical unmount directly from this button, configure LOOM_HOST_UNMOUNT_URL in .env for Sentinel.)",
      confirmLabel: "Unmount SSD",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api<{ ok?: boolean; unmounted?: boolean; message?: string }>("/api/storage/unmount", {
        method: "POST",
      });
      toast.success(r.message ?? (r.unmounted ? "SSD unmounted safely" : "SSD ready to unmount"));
      window.dispatchEvent(new Event("loom-refresh"));
      onChange();
    } catch (e) {
      toast.error((e as Error).message);
      onChange();
    } finally {
      setBusy(false);
    }
  };

  const remountSsd = async () => {
    setBusy(true);
    try {
      const r = await api<{ ok?: boolean; mounted?: boolean; message?: string }>("/api/storage/mount", {
        method: "POST",
        json: { resumePaused: true },
      });
      if (r.mounted) toast.success(r.message ?? "SSD remounted and Loom resumed");
      else toast.error(r.message ?? "SSD could not be mounted");
      window.dispatchEvent(new Event("loom-refresh"));
      onChange();
    } catch (e) {
      toast.error((e as Error).message);
      onChange();
    } finally {
      setBusy(false);
    }
  };

  const resumeNormal = async () => {
    const ok = await dialogs.confirm({
      title: "Resume Normal Storage Mode?",
      message: "Loom will resume normal SSD writes, background scanning, and any jobs paused by maintenance.",
      confirmLabel: "Resume Normal Mode",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api("/api/storage/maintenance", { method: "POST", json: { enabled: false, resumePaused: true } });
      toast.success("Storage maintenance mode disabled");
      window.dispatchEvent(new Event("loom-refresh"));
      onChange();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const ackChange = async () => {
    setBusy(true);
    try {
      await api("/api/storage/maintenance", { method: "POST", json: { acknowledgeDeviceChange: true } });
      toast.success("Device change acknowledged");
      onChange();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3">
      {ms.mediaMountWarning && (
        <div className="bg-rose-500/12 border border-rose-500/30 rounded-xl p-4 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2.5">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">Media drive looks unmounted or empty</p>
            <p>{ms.warningReason}</p>
            <p><Link href="/backups" className="underline font-medium">View Backups</Link> · Scheduled backups remain paused until the drive is remounted.</p>
          </div>
        </div>
      )}
      {ms.deviceChanged && !ms.mediaMountWarning && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 text-xs text-amber-800 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span>The media mount device ID changed since the last check (normal after a reboot when Linux renumbers USB drives like <code>/dev/sdb1</code> ↔ <code>/dev/sda1</code>, or after unplug/replug). If this is the same SSD and your files look healthy, click Acknowledge.</span>
          <button disabled={busy} onClick={ackChange} className="shrink-0 px-2.5 py-1.5 rounded border border-amber-500/40 hover:bg-amber-500/10 font-medium">
            Acknowledge
          </button>
        </div>
      )}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1 text-xs">
          <p className="text-sm font-medium flex items-center gap-2">
            {ms.mediaMountWarning ? <ShieldAlert size={15} className="text-rose-500" /> : ms.safeToUnmount ? <CheckCircle2 size={15} className="text-emerald-500" /> : <ShieldAlert size={15} className="text-amber-500" />}
            External SSD Mount &amp; Safety
          </p>
          <p className="text-[hsl(var(--muted-foreground))]">
            {ms.mediaMountWarning
              ? "SSD is unmounted/detached. Loom stays online for Google Drive, Backups & Settings while blocking SSD writes."
              : ms.maintenanceMode
                ? ms.safeToUnmount
                  ? ms.hostUnmountConfigured
                    ? "Paused — 0 writers running. Click Unmount SSD again to ask Sentinel to unmount it, or Resume Normal Mode."
                    : "Paused — 0 writers running. Safe to unmount on the host or via Sentinel (set LOOM_HOST_UNMOUNT_URL for 1-click physical unmount)."
                  : `Active — waiting for ${ms.activeWriters.total} active job(s) to flush and pause (uploads ${ms.activeWriters.uploads}, jobs ${ms.activeWriters.copyJobs + ms.activeWriters.driveTransfers}, backups ${ms.activeWriters.backupRuns + (ms.activeWriters.backupMaintenance ?? 0) + (ms.activeWriters.backupPausedNotAcked ?? 0)}, scanner ${ms.activeWriters.scannerJobs}).`
                : ms.hostUnmountConfigured
                  ? "Pauses scanning, backups, and writes, waits for active jobs to drain, then asks Sentinel to physically unmount the SSD."
                  : "Pauses scanning, backups, and writes and drains active jobs so the SSD can be unmounted safely (add LOOM_HOST_UNMOUNT_URL for 1-click physical unmount)."}
          </p>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
            <Link href="/backups" className="underline hover:text-[hsl(var(--foreground))]">Backups</Link> · <Link href="/settings?tab=gdrive" className="underline hover:text-[hsl(var(--foreground))]">Google Drive cache &amp; sessions</Link>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
          {ms.mediaMountWarning && ms.hostMountConfigured ? (
            <button
              disabled={busy}
              onClick={remountSsd}
              className="text-xs font-medium px-3.5 py-2 rounded-lg bg-[hsl(var(--primary))] text-white hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Mounting…" : "Remount SSD"}
            </button>
          ) : ms.maintenanceMode ? (
            <>
              {!ms.mediaMountWarning && ms.hostUnmountConfigured && (
                <button
                  disabled={busy}
                  onClick={unmountSsd}
                  className="text-xs font-medium px-3.5 py-2 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50"
                >
                  {busy ? "Unmounting…" : "Unmount SSD"}
                </button>
              )}
              <button
                disabled={busy}
                onClick={resumeNormal}
                className="text-xs font-medium px-3.5 py-2 rounded-lg border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              >
                {busy ? "Working…" : "Resume Normal Mode"}
              </button>
            </>
          ) : (
            <button
              disabled={busy}
              onClick={unmountSsd}
              className="text-xs font-medium px-3.5 py-2 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50"
            >
              {busy ? "Unmounting…" : "Unmount SSD"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function StoragePanel() {
  const [s, setS] = useState<Storage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    fetch("/api/storage", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : r.json().then((d) => Promise.reject(new Error(d.error || "Could not load storage info")))))
      .then(setS)
      .catch((e) => setError((e as Error).message));
  };
  useEffect(load, []);
  useStorageEvents(load);
  if (error) {
    return (
      <div className="max-w-2xl bg-rose-500/10 border border-rose-500/30 rounded-xl p-4 text-sm text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
        <span>{error}</span>
        <button onClick={load} className="px-3 py-1.5 text-xs border rounded-lg hover:bg-rose-500/10">Retry</button>
      </div>
    );
  }
  if (!s) return <Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" />;
  const entries = Object.entries(s.breakdown ?? {}).sort((a, b) => Number(b[1].bytes) - Number(a[1].bytes));
  const total = entries.reduce((acc, [, v]) => acc + Number(v.bytes), 0);
  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="text-base font-semibold">Storage</h2>
        <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">How full your drives are and what your library is made of.</p>
      </div>
      <DiskCard title="Media drive" disk={s.media} note="your files (LOOM_MEDIA_PATH)" />
      <DiskCard title="Cache drive" disk={s.cache} note="thumbnails, previews and converted video (LOOM_CACHE_PATH)" />
      {s.mountStatus && <MaintenanceCard ms={s.mountStatus} onChange={load} />}
      {s.unfinishedUploads && <UnfinishedUploads info={s.unfinishedUploads} onChange={load} />}
      {entries.length > 0 && (
        <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
          <p className="text-sm font-medium mb-3">Library by type · {formatBytes(total)}</p>
          <div className="flex h-3 rounded-full overflow-hidden bg-[hsl(var(--muted))]">
            {entries.map(([k, v]) => (
              <div key={k} className={LABELS[k]?.color ?? "bg-slate-400"} style={{ width: `${total ? (Number(v.bytes) / total) * 100 : 0}%` }} title={LABELS[k]?.label ?? k} />
            ))}
          </div>
          <ul className="mt-3 space-y-1.5">
            {entries.map(([k, v]) => (
              <li key={k} className="flex items-center gap-2 text-sm">
                <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${LABELS[k]?.color ?? "bg-slate-400"}`} />
                <span className="flex-1 min-w-0 truncate">{LABELS[k]?.label ?? k}</span>
                <span className="text-[hsl(var(--muted-foreground))] text-xs shrink-0 tabular-nums">{v.files.toLocaleString()} files</span>
                <span className="w-20 text-right shrink-0 tabular-nums">{formatBytes(v.bytes)}</span>
              </li>
            ))}
            {s.trashBytes && Number(s.trashBytes) > 0 && (
              <li className="flex items-center gap-2 text-sm pt-1.5 border-t">
                <span className="w-2.5 h-2.5 rounded-full bg-transparent border shrink-0" />
                <Link href="/trash" className="flex-1 underline hover:text-[hsl(var(--primary))]">In Trash</Link>
                <span className="w-20 text-right shrink-0 tabular-nums">{formatBytes(s.trashBytes)}</span>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
