"use client";

/** Small "x GB of y GB used" meter at the bottom of the sidebar. */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { HardDrive } from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { useStorageEvents } from "@/lib/client/live";

interface Disk {
  total: number | null;
  free: number | null;
  used: number;
}

export function StorageMeter({ isOwner }: { isOwner: boolean }) {
  const [media, setMedia] = useState<Disk | null>(null);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const runRef = useRef<() => void>(() => {});

  const load = useCallback(() => {
    if (inFlightRef.current) {
      dirtyRef.current = true;
      return;
    }
    inFlightRef.current = true;
    dirtyRef.current = false;
    fetch("/api/storage", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (aliveRef.current && d?.media) setMedia(d.media);
      })
      .catch(() => {})
      .finally(() => {
        inFlightRef.current = false;
        if (dirtyRef.current && aliveRef.current) {
          dirtyRef.current = false;
          runRef.current();
        }
      });
  }, []);
  runRef.current = load;

  useEffect(() => {
    aliveRef.current = true;
    load();
    const onRefresh = () => load();
    window.addEventListener("loom-refresh", onRefresh);
    window.addEventListener("loom-storage-changed", onRefresh);
    const t = setInterval(() => document.visibilityState === "visible" && load(), 5 * 60_000);
    return () => {
      aliveRef.current = false;
      window.removeEventListener("loom-refresh", onRefresh);
      window.removeEventListener("loom-storage-changed", onRefresh);
      clearInterval(t);
    };
  }, [load]);

  useStorageEvents(load);
  if (!media) return null;
  if (media.total === 0) return null;
  const hasLimit = typeof media.total === "number" && media.total > 0;
  const pct = hasLimit ? Math.min(100, Math.round((media.used / media.total!) * 100)) : 0;
  const Wrapper = ({ children }: { children: React.ReactNode }) =>
    isOwner ? (
      <Link href="/settings?tab=storage" className="block px-4 py-3 border-t border-[hsl(var(--sidebar-border))] hover:bg-[hsl(var(--sidebar-item-hover))]">
        {children}
      </Link>
    ) : (
      <div className="px-4 py-3 border-t border-[hsl(var(--sidebar-border))]">{children}</div>
    );
  return (
    <Wrapper>
      <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))] mb-1.5">
        <HardDrive size={13} /> Storage
      </div>
      {hasLimit ? (
        <>
          <div className="h-1.5 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
            <div className={pct > 90 ? "h-full bg-red-500" : pct > 75 ? "h-full bg-amber-500" : "h-full bg-[hsl(var(--primary))]"} style={{ width: `${pct}%` }} />
          </div>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1.5">
            {formatBytes(media.used)} of {formatBytes(media.total!)} used
          </p>
        </>
      ) : (
        <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
          {formatBytes(media.used)} used
        </p>
      )}
    </Wrapper>
  );
}
