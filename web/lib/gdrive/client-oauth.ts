"use client";

/**
 * startGoogleOAuthFlow — starts Google OAuth on web OR native Windows/Android.
 * Returns `{ ok, cancel }` so callers can abort polling cleanly on unmount or
 * modal close, and persists the active `ref` in `sessionStorage` so Android
 * WebView reloads while Chrome is open still detect completion.
 */
import { nativeApp } from "@/lib/client/native";
import { toast } from "@/components/ui/Toaster";

const PENDING_KEY = "loom_pending_gd_oauth_ref";

export function readPendingOAuthRef(): string | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(PENDING_KEY) : null;
  } catch {
    return null;
  }
}

function savePendingOAuthRef(ref: string | null) {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (ref) sessionStorage.setItem(PENDING_KEY, ref);
    else sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* ignore quota/storage errors */
  }
}

export function pollGoogleOAuthRef(
  ref: string,
  opts: {
    onComplete?: (kind: "connected" | "reconnected") => void;
    onError?: (message: string) => void;
  }
): () => void {
  let stopped = false;
  let inFlight = false;
  const startedAt = Date.now();
  const MAX_WAIT_MS = 5 * 60 * 1000;
  let timer: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    window.removeEventListener("focus", checkNow);
    document.removeEventListener("visibilitychange", onVis);
    savePendingOAuthRef(null);
  };

  const checkNow = async () => {
    if (stopped || inFlight) return;
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      cleanup();
      opts.onError?.("Google sign-in timed out. Please try again.");
      return;
    }
    inFlight = true;
    try {
      const sRes = await fetch(`/api/gdrive/oauth/status?ref=${encodeURIComponent(ref)}`, { cache: "no-store" });
      if (!sRes.ok) return;
      const s = (await sRes.json()) as { status?: string; error?: string };
      if (s.status === "connected" || s.status === "reconnected") {
        cleanup();
        toast.success(s.status === "reconnected" ? "Google Drive reconnected!" : "Google Drive connected!");
        opts.onComplete?.(s.status);
      } else if (s.status === "cancelled" || s.status === "failed" || s.status === "expired") {
        cleanup();
        const msg =
          s.error ||
          (s.status === "expired"
            ? "Google sign-in expired. Please try again."
            : s.status === "cancelled"
              ? "Google sign-in was cancelled."
              : "Google sign-in failed.");
        toast.error(msg);
        opts.onError?.(msg);
      }
    } catch {
      /* app may be backgrounded or briefly offline */
    } finally {
      inFlight = false;
    }
  };

  const onVis = () => {
    if (document.visibilityState === "visible") void checkNow();
  };
  window.addEventListener("focus", checkNow);
  document.addEventListener("visibilitychange", onVis);
  timer = setInterval(() => void checkNow(), 2000);
  return cleanup;
}

export async function startGoogleOAuthFlow(opts: {
  payload: Record<string, unknown>;
  onComplete?: (kind: "connected" | "reconnected") => void;
  onError?: (message: string) => void;
}): Promise<{ ok: boolean; waiting?: boolean; cancel?: () => void }> {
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
    return { ok: false };
  }

  if (!isNative || !d.ref) {
    window.location.href = d.url;
    return { ok: true, waiting: false };
  }

  const ref = String(d.ref);
  savePendingOAuthRef(ref);
  toast.info("Confirm Google sign-in in your browser — Loom will refresh automatically.");
  window.location.href = d.url;
  const cancel = pollGoogleOAuthRef(ref, opts);
  return { ok: true, waiting: true, cancel };
}
