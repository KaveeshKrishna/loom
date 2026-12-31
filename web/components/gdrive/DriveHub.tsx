"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Cloud,
  Plus,
  Search,
  Loader2,
  RefreshCw,
  AlertTriangle,
  Settings,
  Shield,
  FolderLock,
  Trash2,
  ExternalLink,
  ArchiveRestore,
} from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { useNav, useUserCaps } from "@/components/layout/TopBarContext";
import { toast } from "@/components/ui/Toaster";
import { dialogs, Dialog } from "@/components/ui/Dialog";
import { FileIcon } from "@/components/files/FileIcon";
import { DriveFolderPicker } from "./DriveFolderPicker";
import { DriveAvatar } from "./DriveAvatar";
import { HelpTriggerButton } from "@/components/help/HelpGuide";
import { useDirChanges } from "@/lib/client/live";
import { pollGoogleOAuthRef, readPendingOAuthRef, startGoogleOAuthFlow } from "@/lib/gdrive/client-oauth";

interface DriveAccountCard {
  id: string;
  label: string;
  color: string;
  avatarUrl?: string | null;
  email: string | null;
  scopeMode: "FULL" | "READONLY";
  status: "CONNECTED" | "NEEDS_REAUTH" | "DISABLED" | "ERROR";
  quotaLimitBytes: string | null;
  quotaUsedBytes: string | null;
  scopedFolder: { id: string; name: string } | null;
  permissions: {
    isOwner: boolean;
    isCreator: boolean;
    canView: boolean;
    canDownload: boolean;
    canUpload: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canTransfer: boolean;
    canManage: boolean;
    canShare: boolean;
  };
}

interface SearchResult {
  id: string;
  driveAccountId: string;
  driveAccountLabel?: string;
  name: string;
  type: "FILE" | "DIRECTORY";
  mimeType: string;
  size: string | null;
}

const ACCENT_DOT: Record<string, string> = {
  sky: "bg-sky-500",
  indigo: "bg-indigo-500",
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  violet: "bg-violet-500",
  slate: "bg-slate-500",
};

export function DriveHub() {
  const router = useRouter();
  const caps = useUserCaps();
  const { setBreadcrumbs } = useNav();
  const [accounts, setAccounts] = useState<DriveAccountCard[]>([]);
  const [configured, setConfigured] = useState(true);
  const [canAdd, setCanAdd] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQ, setSearchQ] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);

  // Connect modal
  const [showConnect, setShowConnect] = useState(false);
  const [connectForm, setConnectForm] = useState({ label: "", color: "sky", scopeMode: "FULL" as "FULL" | "READONLY" });
  const [connecting, setConnecting] = useState(false);
  const cancelOAuthPollRef = useRef<(() => void) | null>(null);

  // Creator/Owner quick share modal
  const [shareAcc, setShareAcc] = useState<DriveAccountCard | null>(null);
  const [shareEligible, setShareEligible] = useState<{ id: string; name: string; email: string }[]>([]);
  const [shareGrants, setShareGrants] = useState<{ id: string; userId: string; rootFolderId?: string | null; rootFolderName: string | null; user: { name: string; email: string }; canView: boolean; canDownload: boolean; canUpload: boolean; canEdit: boolean; canDelete: boolean; canTransfer: boolean }[]>([]);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareTargetId, setShareTargetId] = useState("");
  const [shareDraft, setShareDraft] = useState({ canView: true, canDownload: true, canUpload: false, canEdit: false, canDelete: false, canTransfer: false, rootFolderId: null as string | null, rootFolderName: null as string | null });
  const [pickingFolder, setPickingFolder] = useState(false);

  useEffect(() => {
    setBreadcrumbs([{ label: "Google Drive", href: "/drive" }]);
  }, [setBreadcrumbs]);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [stRes, accRes] = await Promise.all([
        fetch("/api/gdrive/status", { cache: "no-store" }),
        fetch("/api/gdrive/accounts", { cache: "no-store" }),
      ]);
      if (!stRes.ok || !accRes.ok) {
        setLoadError("Could not load Google Drive accounts. Please try again.");
        return;
      }
      const s = await stRes.json();
      setConfigured(Boolean(s.configured));
      setCanAdd(Boolean(s.canAdd));
      const a = await accRes.json();
      setAccounts(a.accounts ?? []);
    } catch {
      setLoadError("Network error loading Google Drive accounts.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const sp = new URLSearchParams(window.location.search);
    const ok = sp.get("gdSuccess");
    const err = sp.get("gdError");
    if (ok) toast.success(ok === "reconnected" ? "Google Drive reconnected" : "Google Drive connected!");
    if (err) toast.error(err);
    if (ok || err) {
      sp.delete("gdSuccess");
      sp.delete("gdError");
      const qs = sp.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
    const pendingRef = readPendingOAuthRef();
    if (pendingRef) {
      setConnecting(true);
      cancelOAuthPollRef.current = pollGoogleOAuthRef(pendingRef, {
        onComplete: () => {
          cancelOAuthPollRef.current = null;
          setConnecting(false);
          setShowConnect(false);
          void load();
        },
        onError: () => {
          cancelOAuthPollRef.current = null;
          setConnecting(false);
        },
      });
    }
    const onRefresh = () => void load();
    window.addEventListener("loom-refresh", onRefresh);
    return () => {
      window.removeEventListener("loom-refresh", onRefresh);
      cancelOAuthPollRef.current?.();
      cancelOAuthPollRef.current = null;
    };
  }, [load]);

  useDirChanges("__gdrive__", () => void load(), 400);

  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);

  const refreshAccountQuota = async (acc: DriveAccountCard) => {
    setRefreshingQuotaId(acc.id);
    try {
      const res = await fetch(`/api/gdrive/accounts/${encodeURIComponent(acc.id)}/refresh-quota`, { method: "POST" });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Could not refresh Drive storage");
        return;
      }
      await load();
      toast.success(`Updated storage for ${acc.label}`);
    } catch {
      toast.error("Network error refreshing Drive storage");
    } finally {
      setRefreshingQuotaId(null);
    }
  };

  const refreshAllQuotas = async () => {
    setRefreshingAll(true);
    try {
      const res = await fetch("/api/gdrive/accounts/refresh-all", { method: "POST" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not refresh Google Drives");
        return;
      }
      await load();
      if ((d.failed ?? 0) > 0) {
        toast.error(`Refreshed ${d.refreshed ?? 0}/${d.total ?? 0} Google Drive(s) (${d.failed} failed)`);
      } else if ((d.total ?? 0) === 0) {
        toast.info("No connected Google Drives to refresh");
      } else {
        toast.success(`Refreshed storage for all ${d.refreshed} connected Google Drive${d.refreshed === 1 ? "" : "s"}`);
      }
    } catch {
      toast.error("Network error refreshing Google Drives");
    } finally {
      setRefreshingAll(false);
    }
  };

  const cancelConnectWait = () => {
    cancelOAuthPollRef.current?.();
    cancelOAuthPollRef.current = null;
    setConnecting(false);
    setShowConnect(false);
  };

  const startConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnecting(true);
    try {
      const res = await startGoogleOAuthFlow({
        payload: { ...connectForm, returnTo: "/drive" },
        onComplete: () => {
          cancelOAuthPollRef.current = null;
          setConnecting(false);
          setShowConnect(false);
          setConnectForm({ label: "", color: "sky", scopeMode: "FULL" });
          void load();
        },
        onError: () => {
          cancelOAuthPollRef.current = null;
          setConnecting(false);
        },
      });
      if (res.waiting && res.cancel) {
        cancelOAuthPollRef.current = res.cancel;
      } else if (!res.ok) {
        setConnecting(false);
      }
    } catch {
      setConnecting(false);
    }
  };

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQ.trim()) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch(`/api/gdrive/search?q=${encodeURIComponent(searchQ.trim())}`);
      if (res.ok) {
        const d = await res.json();
        setSearchResults(d.results ?? []);
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Search failed across Google Drives");
      }
    } catch {
      toast.error("Network error while searching Google Drives");
    } finally {
      setSearching(false);
    }
  };

  const openShare = async (acc: DriveAccountCard) => {
    setShareAcc(acc);
    setShareTargetId("");
    setShareDraft({ canView: true, canDownload: true, canUpload: false, canEdit: false, canDelete: false, canTransfer: false, rootFolderId: null, rootFolderName: null });
    const res = await fetch(`/api/gdrive/accounts/${acc.id}/permissions`);
    if (res.ok) {
      const d = await res.json();
      setShareEligible(d.eligibleUsers ?? []);
      setShareGrants(d.grants ?? []);
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Could not load sharing settings");
    }
  };

  const saveShare = async () => {
    if (!shareAcc || !shareTargetId || shareBusy) return;
    setShareBusy(true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${shareAcc.id}/permissions`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: shareTargetId, ...shareDraft }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(d.error ?? "Could not share Drive");
      else {
        toast.success("Sharing updated");
        await openShare(shareAcc);
      }
    } catch {
      toast.error("Network error updating sharing");
    } finally {
      setShareBusy(false);
    }
  };

  const removeShare = async (userId: string) => {
    if (!shareAcc || shareBusy) return;
    setShareBusy(true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${shareAcc.id}/permissions`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      if (res.ok) await openShare(shareAcc);
      else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Could not remove share");
      }
    } catch {
      toast.error("Network error removing share");
    } finally {
      setShareBusy(false);
    }
  };

  const disconnect = async (acc: DriveAccountCard) => {
    const ok = await dialogs.confirm({
      title: `Disconnect "${acc.label}"?`,
      message: "Access token will be revoked and cached previews removed.",
      confirmLabel: "Disconnect",
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/gdrive/accounts/${acc.id}`, { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(d.error ?? "Could not disconnect");
      else await load();
    } catch {
      toast.error("Network error disconnecting Drive");
    }
  };

  const reconnect = async (acc: DriveAccountCard) => {
    const res = await startGoogleOAuthFlow({
      payload: { reconnectAccountId: acc.id, returnTo: "/drive" },
      onComplete: () => {
        cancelOAuthPollRef.current = null;
        void load();
      },
      onError: () => {
        cancelOAuthPollRef.current = null;
      },
    });
    if (res.waiting && res.cancel) cancelOAuthPollRef.current = res.cancel;
  };

  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" />
      </div>
    );
  }

  if (!caps.isOwner && !caps.canAccessGoogleDrive && !caps.canAddGoogleDrive && accounts.length === 0) {
    return (
      <div className="max-w-lg mx-auto my-20 p-6 border rounded-2xl bg-[hsl(var(--card))] text-center space-y-2">
        <Cloud size={32} className="mx-auto text-[hsl(var(--muted-foreground))]" />
        <p className="font-semibold">Google Drive access is disabled</p>
        <p className="text-xs text-[hsl(var(--muted-foreground))]">Ask the server Owner if you need access to Google Drive accounts.</p>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Cloud size={22} className="text-[hsl(var(--primary))]" /> Google Drive
          </h1>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            Browse, stream, edit, upload, and transfer across all authorized Google Drive accounts in one place.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <HelpTriggerButton guideId="gdrive" label="Google Drive help" className="sm:hidden" />
          {accounts.some((a) => a.status === "CONNECTED" && !a.scopedFolder) && (
            <button
              onClick={() => void refreshAllQuotas()}
              disabled={refreshingAll}
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              title="Refresh live storage usage across all connected Google Drives"
              aria-label="Refresh all Google Drives"
            >
              <RefreshCw size={14} className={refreshingAll ? "animate-spin" : ""} />
              <span>{refreshingAll ? "Refreshing…" : "Refresh All"}</span>
            </button>
          )}
          {caps.isOwner && (
            <>
              <Link href="/backups" className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))]">
                <ArchiveRestore size={14} /> Backups
              </Link>
              <Link href="/settings?tab=gdrive" className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))]">
                <Settings size={14} /> Settings
              </Link>
            </>
          )}
          {canAdd && configured && (
            <button onClick={() => setShowConnect(true)} className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90">
              <Plus size={14} /> Connect Google Drive
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl p-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button onClick={load} className="px-2.5 py-1 rounded border border-rose-500/30 hover:bg-rose-500/10 shrink-0">Retry</button>
        </div>
      )}

      {!configured && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle size={18} className="text-amber-500 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-medium">Google OAuth is not configured yet</p>
              <p className="text-xs text-[hsl(var(--muted-foreground))]">
                {caps.isOwner
                  ? "Add your Google Cloud OAuth Client ID and Secret once in Settings → Google Drive to connect your Gmail accounts."
                  : "Ask the server Owner to configure Google Drive OAuth credentials."}
              </p>
            </div>
          </div>
          {caps.isOwner && (
            <Link href="/settings?tab=gdrive" className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg shrink-0">
              Configure now
            </Link>
          )}
        </div>
      )}

      {/* Unified Cross-Drive Search */}
      {accounts.length > 0 && (
        <form onSubmit={runSearch} className="flex gap-2">
          <div className="relative flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
            <input
              value={searchQ}
              onChange={(e) => {
                setSearchQ(e.target.value);
                if (!e.target.value) setSearchResults(null);
              }}
              placeholder="Search across all authorized Google Drives…"
              className="w-full pl-9 pr-3 py-2 text-sm bg-[hsl(var(--card))] border rounded-xl focus:outline-none focus:border-[hsl(var(--primary)/0.5)]"
            />
          </div>
          <button type="submit" disabled={searching} className="px-4 py-2 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-xl hover:opacity-90">
            {searching ? <Loader2 size={15} className="animate-spin" /> : "Search"}
          </button>
        </form>
      )}

      {/* Search Results */}
      {searchResults !== null && (
        <div className="bg-[hsl(var(--card))] border rounded-xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 border-b bg-[hsl(var(--accent)/0.4)]">
            <span className="text-xs font-medium">{searchResults.length} result{searchResults.length === 1 ? "" : "s"} across your Drives</span>
            <button onClick={() => setSearchResults(null)} className="text-xs text-[hsl(var(--muted-foreground))] hover:underline">Clear</button>
          </div>
          {searchResults.length === 0 ? (
            <p className="py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">No matching files found.</p>
          ) : (
            <div className="divide-y">
              {searchResults.map((r) => (
                <button
                  key={`${r.driveAccountId}:${r.id}`}
                  onClick={() => router.push(r.type === "DIRECTORY" ? `/drive/${r.driveAccountId}?folder=${encodeURIComponent(r.id)}` : `/drive/${r.driveAccountId}?highlight=${encodeURIComponent(r.id)}`)}
                  className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-[hsl(var(--accent))] text-left"
                >
                  <FileIcon mimeType={r.mimeType} type={r.type} size={18} name={r.name} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{r.name}</p>
                    <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
                      {r.driveAccountLabel} {r.size ? `· ${formatBytes(Number(r.size))}` : ""}
                    </p>
                  </div>
                  <ExternalLink size={14} className="text-[hsl(var(--muted-foreground))] shrink-0" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Account Cards */}
      {accounts.length === 0 ? (
        <div className="border rounded-2xl py-16 px-4 text-center space-y-2 bg-[hsl(var(--card))]">
          <Cloud size={36} className="mx-auto text-[hsl(var(--muted-foreground))] opacity-60" />
          <p className="font-medium">No Google Drive accounts available</p>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            {canAdd && configured ? "Click \"Connect Google Drive\" above to link your first Gmail account." : "No Google Drive accounts have been shared with you yet."}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {accounts.map((acc) => {
            const used = Number(acc.quotaUsedBytes ?? 0);
            const limit = acc.quotaLimitBytes ? Number(acc.quotaLimitBytes) : null;
            const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
            return (
              <div key={acc.id} className="bg-[hsl(var(--card))] border rounded-2xl p-4 flex flex-col gap-3 hover:border-[hsl(var(--primary)/0.4)] transition-colors">
                <div className="flex items-start justify-between gap-2">
                  <Link href={`/drive/${acc.id}`} className="flex items-center gap-2.5 min-w-0 flex-1">
                    <DriveAvatar accountId={acc.id} label={acc.label} color={acc.color} avatarUrl={acc.avatarUrl} size="lg" />
                    <div className="min-w-0">
                      <p className="font-semibold text-sm truncate">{acc.label}</p>
                      <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">
                        {acc.scopedFolder ? (
                          <span className="inline-flex items-center gap-1"><FolderLock size={11} /> {acc.scopedFolder.name}</span>
                        ) : (
                          acc.email
                        )}
                      </p>
                    </div>
                  </Link>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium shrink-0 ${acc.status === "CONNECTED" ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400" : "bg-amber-500/15 text-amber-700 dark:text-amber-400"}`}>
                    {acc.status === "NEEDS_REAUTH" ? "Reconnect" : acc.status}
                  </span>
                </div>

                {limit !== null && (
                  <div className="space-y-1">
                    <div className="h-2 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                      <div className={pct > 90 ? "h-full bg-red-500" : pct > 75 ? "h-full bg-amber-500" : "h-full bg-[hsl(var(--primary))]"} style={{ width: `${pct}%` }} />
                    </div>
                    <p className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                      {formatBytes(used)} of {formatBytes(limit)} used ({pct}%)
                    </p>
                  </div>
                )}

                <div className="flex flex-wrap gap-1 mt-auto">
                  {acc.permissions.canUpload && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))]">Upload</span>}
                  {acc.permissions.canEdit && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))]">Edit</span>}
                  {acc.permissions.canDelete && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))]">Delete</span>}
                  {acc.permissions.canTransfer && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))]">Transfer</span>}
                  {acc.scopeMode === "READONLY" && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/12 text-amber-700 dark:text-amber-400">Read-only</span>}
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t">
                  <Link href={`/drive/${acc.id}`} className="text-xs font-medium text-[hsl(var(--primary))] hover:underline">
                    Browse files →
                  </Link>
                  <div className="flex items-center gap-1">
                    {acc.status === "CONNECTED" && acc.permissions.canView && !acc.scopedFolder && (
                      <button
                        onClick={() => void refreshAccountQuota(acc)}
                        disabled={refreshingQuotaId === acc.id}
                        className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] disabled:opacity-50"
                        title="Refresh live storage usage from Google Drive"
                        aria-label="Refresh storage quota"
                      >
                        <RefreshCw size={14} className={refreshingQuotaId === acc.id ? "animate-spin" : ""} />
                      </button>
                    )}
                    {acc.status === "NEEDS_REAUTH" && acc.permissions.canManage && (
                      <button onClick={() => reconnect(acc)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-amber-500" title="Reconnect">
                        <RefreshCw size={14} />
                      </button>
                    )}
                    {acc.permissions.canShare && (
                      <button onClick={() => openShare(acc)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]" title="Share with Loom users">
                        <Shield size={14} />
                      </button>
                    )}
                    {acc.permissions.canManage && (
                      <button onClick={() => disconnect(acc)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))]" title="Disconnect">
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Connect Modal */}
      <Dialog open={showConnect} onClose={() => { if (!connecting) setShowConnect(false); }} title="Connect Google Drive">
        <form onSubmit={startConnect} className="space-y-4">
          <div>
            <label className="text-xs font-medium mb-1 block">Friendly name</label>
            <input value={connectForm.label} onChange={(e) => setConnectForm((f) => ({ ...f, label: e.target.value }))} required placeholder="e.g. Personal Drive, Archive 1" className="w-full px-3 py-2 text-sm bg-[hsl(var(--accent))] border rounded-lg" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium mb-1 block">Color badge</label>
              <select value={connectForm.color} onChange={(e) => setConnectForm((f) => ({ ...f, color: e.target.value }))} className="w-full px-3 py-2 text-sm bg-[hsl(var(--accent))] border rounded-lg">
                {Object.keys(ACCENT_DOT).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs font-medium mb-1 block">Access scope</label>
              <select value={connectForm.scopeMode} onChange={(e) => setConnectForm((f) => ({ ...f, scopeMode: e.target.value as "FULL" | "READONLY" }))} className="w-full px-3 py-2 text-sm bg-[hsl(var(--accent))] border rounded-lg">
                <option value="FULL">Full (read &amp; write)</option>
                <option value="READONLY">Read-only</option>
              </select>
            </div>
          </div>
          {!caps.isOwner && (
            <p className="text-[11px] text-[hsl(var(--muted-foreground))] bg-[hsl(var(--accent)/0.6)] p-2.5 rounded-lg border">
              By connecting this Google Drive account, you acknowledge that the Loom server Owner has permanent oversight and can view, manage permissions for, or disconnect any connected Drive.
            </p>
          )}
          <div className="flex justify-end gap-2">
            {connecting ? (
              <button type="button" onClick={cancelConnectWait} className="px-3 py-2 text-xs rounded-lg border hover:bg-[hsl(var(--accent))]">Cancel waiting</button>
            ) : (
              <button type="button" onClick={() => setShowConnect(false)} className="px-3 py-2 text-xs rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
            )}
            <button type="submit" disabled={connecting} className="px-4 py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5 disabled:opacity-70">
              {connecting && <Loader2 size={13} className="animate-spin" />} {connecting ? "Waiting for browser…" : "Continue to Google"}
            </button>
          </div>
        </form>
      </Dialog>

      {/* Peer Share Modal (for creator or Owner) */}
      <Dialog open={Boolean(shareAcc)} onClose={() => setShareAcc(null)} title={shareAcc ? `Share "${shareAcc.label}"` : "Share Drive"}>
        {shareAcc && (
          <div className="space-y-4">
            {shareGrants.length > 0 && (
              <div className="divide-y border rounded-lg">
                {shareGrants.map((g) => (
                  <div key={g.id} className="px-3 py-2 flex items-center justify-between text-xs">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{g.user.name}</p>
                      <p className="text-[11px] text-[hsl(var(--muted-foreground))]">{g.rootFolderName ? `Folder: ${g.rootFolderName}` : "Whole Drive"}</p>
                    </div>
                    <button onClick={() => removeShare(g.userId)} className="p-1 hover:text-[hsl(var(--destructive))]" aria-label="Remove share"><Trash2 size={13} /></button>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-2 border-t pt-3">
              <p className="text-xs font-medium">Share with eligible Loom user</p>
              <select
                value={shareTargetId}
                onChange={(e) => {
                  const uid = e.target.value;
                  setShareTargetId(uid);
                  const existing = shareGrants.find((g) => g.userId === uid);
                  if (existing) {
                    setShareDraft({
                      canView: existing.canView,
                      canDownload: existing.canDownload,
                      canUpload: existing.canUpload,
                      canEdit: existing.canEdit,
                      canDelete: existing.canDelete,
                      canTransfer: existing.canTransfer,
                      rootFolderId: existing.rootFolderId ?? null,
                      rootFolderName: existing.rootFolderName,
                    });
                  } else {
                    setShareDraft({ canView: true, canDownload: true, canUpload: false, canEdit: false, canDelete: false, canTransfer: false, rootFolderId: null, rootFolderName: null });
                  }
                }}
                className="w-full px-3 py-2 text-xs bg-[hsl(var(--accent))] border rounded-lg"
              >
                <option value="">Select user…</option>
                {shareEligible.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.email})</option>)}
              </select>
              {shareTargetId && (
                <>
                  <div className="grid grid-cols-2 gap-1.5 text-xs">
                    {(["canView", "canDownload", "canUpload", "canEdit", "canDelete", "canTransfer"] as const).map((k) => (
                      <label key={k} className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={shareDraft[k]}
                          onChange={(e) =>
                            setShareDraft((d) => ({
                              ...d,
                              [k]: e.target.checked,
                              ...(k === "canView" && !e.target.checked ? { canDownload: false, canUpload: false, canEdit: false, canDelete: false, canTransfer: false } : {}),
                            }))
                          }
                        />
                        {k.replace(/^can/, "")}
                      </label>
                    ))}
                  </div>
                  <button type="button" onClick={() => setPickingFolder(true)} className="w-full py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))]">
                    {shareDraft.rootFolderName ? `Restricted to: ${shareDraft.rootFolderName}` : "Scope to specific folder (optional)"}
                  </button>
                  <button onClick={() => void saveShare()} disabled={shareBusy} className="w-full py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg disabled:opacity-50">{shareBusy ? "Saving…" : "Save Share"}</button>
                </>
              )}
            </div>
          </div>
        )}
      </Dialog>

      {pickingFolder && shareAcc && (
        <DriveFolderPicker
          accountId={shareAcc.id}
          onCancel={() => setPickingFolder(false)}
          onPick={(fid, name) => {
            setShareDraft((d) => ({ ...d, rootFolderId: fid === "root" ? null : fid, rootFolderName: fid === "root" ? null : name }));
            setPickingFolder(false);
          }}
        />
      )}
    </div>
  );
}
