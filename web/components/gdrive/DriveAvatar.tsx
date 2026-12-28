"use client";

/**
 * DriveAvatar — displays a connected Google account's profile photo via Loom's
 * safe cached proxy (`/api/gdrive/accounts/:id/avatar`), falling back smoothly
 * to the account's accent color dot if unavailable, masked (folder-scoped user),
 * or offline.
 */
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

const ACCENT_BG: Record<string, string> = {
  sky: "bg-sky-500",
  indigo: "bg-indigo-500",
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  violet: "bg-violet-500",
  slate: "bg-slate-500",
};

export function DriveAvatar({
  accountId,
  label,
  color,
  avatarUrl,
  size = "md",
  className,
}: {
  accountId: string;
  label: string;
  color: string;
  avatarUrl?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [accountId, avatarUrl]);

  const dim = size === "sm" ? "w-5 h-5 text-[10px]" : size === "lg" ? "w-9 h-9 text-sm" : "w-7 h-7 text-xs";
  const initial = (label.trim()[0] || "G").toUpperCase();
  const bg = ACCENT_BG[color] ?? ACCENT_BG.sky;

  if (!avatarUrl || failed) {
    return (
      <span
        className={cn("rounded-full text-white font-semibold inline-flex items-center justify-center shrink-0 select-none", dim, bg, className)}
        aria-hidden="true"
      >
        {initial}
      </span>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`/api/gdrive/accounts/${encodeURIComponent(accountId)}/avatar?v=${encodeURIComponent(avatarUrl.slice(-16))}`}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn("rounded-full object-cover shrink-0 border border-[hsl(var(--border))]", dim, className)}
    />
  );
}
