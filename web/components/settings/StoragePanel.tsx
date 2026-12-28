"use client";

/** Settings → Storage: drive usage and what the library is made of. */

import { useEffect, useState } from "react";
import { HardDrive, Loader2, ShieldAlert, CheckCircle2, AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { api } from "@/lib/client/api";
import { toast } from "@/components/ui/Toaster";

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
  safeToUnmount: boolean;
  activeWriters: { uploads: number; copyJobs: number; driveTransfers: number; backupRuns: number; scannerJobs: number; total: number };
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
    <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex items-start gap-3">
      <div className="flex-1">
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
            onChange();
          } catch (e) {
            toast.error((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
        className="shrink-0 text-sm px-3 py-1.5 rounded-md border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
      >
        Clean up
      </button>
    </div>
  );
}

function MaintenanceCard({ ms, onChange }: { ms: MountStatus; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      await api("/api/storage/maintenance", { method: "POST", json: { enabled: !ms.maintenanceMode } });
      toast.success(!ms.maintenanceMode ? "Storage maintenance mode enabled" : "Storage maintenance mode disabled");
      window.dispatchEvent(new Event("loom-refresh"));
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
          <div>
            <p className="font-semibold">Media drive looks unmounted or empty</p>
            <p className="mt-0.5">{ms.warningReason}</p>
          </div>
        </div>
      )}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1 text-xs">
          <p className="text-sm font-medium flex items-center gap-2">
            {ms.safeToUnmount ? <CheckCircle2 size={15} className="text-emerald-500" /> : <ShieldAlert size={15} className="text-amber-500" />}
            Safe-to-Unmount Maintenance Mode
          </p>
          <p className="text-[hsl(var(--muted-foreground))]">
            {ms.maintenanceMode
              ? ms.safeToUnmount
                ? "Active — 0 writers running. Safe for Sentinel (or you) to sync and unmount the SSD."
                : `Active — waiting for ${ms.activeWriters.total} active writer(s) to stop (uploads ${ms.activeWriters.uploads}, jobs ${ms.activeWriters.copyJobs + ms.activeWriters.driveTransfers}, backups ${ms.activeWriters.backupRuns}, scanner ${ms.activeWriters.scannerJobs}).`
              : "Pause scanning, backups, and new SSD writes before Sentinel unmounts your external SSD."}
          </p>
        </div>
        <button
          disabled={busy}
          onClick={toggle}
          className="shrink-0 text-xs font-medium px-3.5 py-2 rounded-lg border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
        >
          {busy ? "Working…" : ms.maintenanceMode ? "Resume Normal Mode" : "Prepare to Unmount"}
        </button>
      </div>
    </div>
  );
}

export function StoragePanel() {
  const [s, setS] = useState<Storage | null>(null);
  const load = () => {
    fetch("/api/storage", { cache: "no-store" })
      .then((r) => r.json())
      .then(setS)
      .catch(() => {});
  };
  useEffect(load, []);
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
                <span className={`w-2.5 h-2.5 rounded-full ${LABELS[k]?.color ?? "bg-slate-400"}`} />
                <span className="flex-1">{LABELS[k]?.label ?? k}</span>
                <span className="text-[hsl(var(--muted-foreground))] text-xs">{v.files.toLocaleString()} files</span>
                <span className="w-20 text-right">{formatBytes(v.bytes)}</span>
              </li>
            ))}
            {s.trashBytes && Number(s.trashBytes) > 0 && (
              <li className="flex items-center gap-2 text-sm pt-1.5 border-t">
                <span className="w-2.5 h-2.5 rounded-full bg-transparent border" />
                <span className="flex-1">In Trash</span>
                <span className="w-20 text-right">{formatBytes(s.trashBytes)}</span>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
