"use client";

/**
 * startGoogleOAuthFlow — starts Google OAuth on web OR native Windows/Android.
 * Inside native apps, Google OAuth opens in the system browser (no shared WebView
 * cookies), so this helper requests `nativeHandoff: true` and automatically polls
 * status + focus events so the app refreshes the moment sign-in finishes.
 */
import { nativeApp } from "@/lib/client/native";
import { toast } from "@/components/ui/Toaster";

export async function startGoogleOAuthFlow(opts: {
  payload: Record<string, unknown>;
  onComplete?: (kind: "connected" | "reconnected") => void;
  onError?: (message: string) => void;
}): Promise<boolean> {
  const isNative = Boolean(nativeApp());
  const res = await fetch("/api/gdrive/oauth/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...opts.payload, ...(isNative ? { nativeHandoff: true } : {}) }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.url) {
    const msg = d.error ?? "Failed to start Google sign-in";
    toast.error(msg);
    opts.onError?.(msg);
    return false;
  }

  if (!isNative || !d.ref) {
    window.location.href = d.url;
    return true;
  }

  const ref = String(d.ref);
  toast.info("Finish signing in to Google in your browser — Loom will refresh automatically.");
  // Opens externally via Tauri on_navigation / Android shouldOverrideUrlLoading.
  window.location.href = d.url;

  let stopped = false;
  const startedAt = Date.now();
  const MAX_WAIT_MS = 4 * 60 * 1000;
  let timer: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    window.removeEventListener("focus", checkNow);
    document.removeEventListener("visibilitychange", onVis);
  };

  const checkNow = async () => {
    if (stopped) return;
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      cleanup();
      return;
    }
    try {
      const sRes = await fetch(`/api/gdrive/oauth/status?ref=${encodeURIComponent(ref)}`, { cache: "no-store" });
      if (!sRes.ok) return;
      const s = (await sRes.json()) as { status?: string };
      if (s.status === "connected" || s.status === "reconnected") {
        cleanup();
        toast.success(s.status === "reconnected" ? "Google Drive reconnected!" : "Google Drive connected!");
        opts.onComplete?.(s.status);
      } else if (s.status === "failed" || s.status === "expired") {
        cleanup();
        const msg = s.status === "expired" ? "Google sign-in expired. Please try again." : "Google sign-in was cancelled or failed.";
        toast.error(msg);
        opts.onError?.(msg);
      }
    } catch {
      /* app may be backgrounded or briefly offline */
    }
  };

  const onVis = () => {
    if (document.visibilityState === "visible") void checkNow();
  };
  window.addEventListener("focus", checkNow);
  document.addEventListener("visibilitychange", onVis);
  timer = setInterval(() => void checkNow(), 2000);
  return true;
}
