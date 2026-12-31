"use client";

/** Settings → Google Drive Hygiene card: cache usage & unfinished upload sessions. */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Trash2, RefreshCw } from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";

export function DriveHygieneCard() {
  const [info, setInfo] = useState<{ cacheBytes: string; sessionCount: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(() => {
    setRefreshing(true);
    const t0 = Date.now();
    fetch("/api/gdrive/hygiene", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then(setInfo)
      .catch(() => {})
      .finally(() => {
        const remain = Math.max(0, 350 - (Date.now() - t0));
        window.setTimeout(() => setRefreshing(false), remain);
      });
  }, []);

  useEffect(load, [load]);

  const purge = async (target: "sessions" | "cache") => {
    const ok = await dialogs.confirm({
      title: target === "cache" ? "Clear Google Drive cache?" : "Purge stale Drive upload sessions?",
      message:
        target === "cache"
          ? "Stops active Drive video transcodes and deletes cached Drive thumbnails & HLS segments (they regenerate on demand)."
          : "Aborts FAILED, CANCELLED, and idle (>1h) upload sessions on Google Drive and clears their DB rows. Active uploads are left untouched.",
      confirmLabel: target === "cache" ? "Clear Cache" : "Purge Sessions",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/gdrive/hygiene?target=${target}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "Cleanup failed");
      toast.success(target === "cache" ? "Google Drive cache cleared" : `Aborted ${d.aborted ?? 0} unfinished session(s)`);
      load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!info) return null;
  return (
    <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Drive Cache &amp; Unfinished Sessions</h3>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            Aborted sessions automatically call Google&apos;s <code>DELETE</code> endpoint so zero hidden buffers linger on Drive. Unfinished sessions expire automatically after 24 hours.{" "}
            <Link href="/settings?tab=storage" className="underline hover:text-[hsl(var(--foreground))]">Local SSD storage</Link>
          </p>
        </div>
        <button onClick={load} disabled={refreshing} className="p-1.5 rounded border hover:bg-[hsl(var(--accent))] shrink-0 disabled:opacity-50" title="Refresh" aria-label="Refresh">
          <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
        </button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div className="p-3 rounded-lg bg-[hsl(var(--accent)/0.4)] border flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Drive Cache</p>
            <p className="text-[hsl(var(--muted-foreground))]">{formatBytes(Number(info.cacheBytes))}</p>
          </div>
          <button disabled={busy} onClick={() => purge("cache")} className="px-2.5 py-1.5 rounded border hover:bg-[hsl(var(--accent))] flex items-center gap-1 disabled:opacity-50">
            <Trash2 size={12} /> Clear
          </button>
        </div>
        <div className="p-3 rounded-lg bg-[hsl(var(--accent)/0.4)] border flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Unfinished Sessions</p>
            <p className="text-[hsl(var(--muted-foreground))]">{info.sessionCount} tracked</p>
          </div>
          <button disabled={busy || info.sessionCount === 0} onClick={() => purge("sessions")} className="px-2.5 py-1.5 rounded border hover:bg-[hsl(var(--accent))] flex items-center gap-1 disabled:opacity-50">
            <Trash2 size={12} /> Purge
          </button>
        </div>
      </div>
    </div>
  );
}
