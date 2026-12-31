"use client";

/**
 * MediaMountBanner — Owner-only top notice when external media storage looks
 * unmounted/empty or when Storage Maintenance ("Safe to Unmount") is enabled.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Moon, ShieldAlert } from "lucide-react";
import { useStorageStatusEvent } from "@/lib/client/live";

interface MountBannerState {
  mediaMountWarning: boolean;
  warningReason: string | null;
  maintenanceMode: boolean;
  isIdleParked: boolean;
  safeToUnmount: boolean;
}

export function MediaMountBanner({ isOwner }: { isOwner: boolean }) {
  const [state, setState] = useState<MountBannerState | null>(null);
  const seqRef = useRef(0);

  const check = useCallback(() => {
    if (!isOwner) return;
    const seq = ++seqRef.current;
    fetch("/api/storage/mount-status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && seq === seqRef.current) {
          setState({
            mediaMountWarning: Boolean(d.mediaMountWarning),
            warningReason: d.warningReason ?? null,
            maintenanceMode: Boolean(d.maintenanceMode),
            isIdleParked: Boolean(d.isIdleParked),
            safeToUnmount: Boolean(d.safeToUnmount),
          });
        }
      })
      .catch(() => {});
  }, [isOwner]);

  useStorageStatusEvent(check, 150);

  useEffect(() => {
    if (!isOwner) return;
    check();
    const id = setInterval(check, 60_000);
    window.addEventListener("loom-refresh", check);
    return () => {
      clearInterval(id);
      window.removeEventListener("loom-refresh", check);
    };
  }, [isOwner, check]);

  if (!isOwner || !state || (!state.mediaMountWarning && !state.maintenanceMode)) return null;

  if (state.isIdleParked) {
    return (
      <div className="bg-sky-500/10 border-b border-sky-500/25 px-4 py-2 text-xs text-sky-800 dark:text-sky-300 flex items-start sm:items-center gap-2 shrink-0">
        <Moon size={14} className="shrink-0 mt-0.5 sm:mt-0" />
        <span className="flex-1 min-w-0 leading-snug">
          SSD is in power-save sleep (idle auto-park) — wakes automatically when someone opens or uploads a file. Click <strong>Unmount SSD</strong> in Storage settings before unplugging physically.
        </span>
        <Link href="/settings?tab=storage" className="underline font-medium shrink-0">Storage</Link>
      </div>
    );
  }

  if (state.mediaMountWarning) {
    return (
      <div className="bg-rose-500/15 border-b border-rose-500/30 px-4 py-2 text-xs text-rose-700 dark:text-rose-300 flex items-start sm:items-center gap-2 shrink-0">
        <AlertTriangle size={14} className="shrink-0 mt-0.5 sm:mt-0" />
        <span className="flex-1 min-w-0 leading-snug">{state.warningReason || "Media storage drive appears unmounted or empty."}</span>
        <div className="flex items-center gap-2 shrink-0">
          <Link href="/backups" className="underline font-medium">Backups</Link>
          <Link href="/settings?tab=storage" className="underline font-medium">Storage</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-start sm:items-center gap-2 shrink-0">
      <ShieldAlert size={14} className="shrink-0 mt-0.5 sm:mt-0" />
      <span className="flex-1 min-w-0 leading-snug">
        Storage maintenance mode is ON — {state.safeToUnmount ? "0 active writers (Safe to unmount)." : "draining active writers…"}
      </span>
      <Link href="/settings?tab=storage" className="underline font-medium shrink-0">Manage</Link>
    </div>
  );
}
