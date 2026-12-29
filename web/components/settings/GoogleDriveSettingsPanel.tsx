"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Cloud,
  Plus,
  Trash2,
  Loader2,
  Copy,
  Check,
  Shield,
  RefreshCw,
  FolderLock,
  AlertTriangle,
  ExternalLink,
  Search,
  Lock,
  Pencil,
  Pause,
  Play,
} from "lucide-react";
import Link from "next/link";
import { formatBytes } from "@/lib/utils";
import { dialogs, Dialog } from "@/components/ui/Dialog";
import { toast } from "@/components/ui/Toaster";
import { DriveFolderPicker } from "@/components/gdrive/DriveFolderPicker";
import { DriveAvatar } from "@/components/gdrive/DriveAvatar";
import { DriveHygieneCard } from "@/components/settings/DriveHygieneCard";
import { HelpTriggerButton } from "@/components/help/HelpGuide";
import { useDirChanges } from "@/lib/client/live";
import { startGoogleOAuthFlow } from "@/lib/gdrive/client-oauth";

interface OAuthClient {
  id: string;
  name: string;
  clientId: string;
  isDefault: boolean;
  source: "db" | "env";
  accountCount: number;
}

interface DriveAccount {
  id: string;
  label: string;
  color: string;
  avatarUrl?: string | null;
  email: string | null;
  scopeMode: "FULL" | "READONLY";
  status: "CONNECTED" | "NEEDS_REAUTH" | "DISABLED" | "ERROR";
  lastError: string | null;
  quotaLimitBytes: string | null;
  quotaUsedBytes: string | null;
  addedByName: string | null;
  oauthClientName?: string;
  sharedCount?: number;
  backupPoolCount?: number;
}

interface Grant {
  id: string;
  userId: string;
  canView: boolean;
  canDownload: boolean;
  canUpload: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canTransfer: boolean;
  rootFolderId: string | null;
  rootFolderName: string | null;
  user: { id: string; name: string; email: string; canAccessGoogleDrive: boolean; category?: { name: string; color: string } | null };
}

interface EligibleUser {
  id: string;
  name: string;
  email: string;
  canAccessGoogleDrive: boolean;
}

const inputCls =
  "w-full px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border focus:outline-none focus:border-[hsl(var(--primary)/0.4)]";

export function GoogleDriveSettingsPanel() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [redirectUri, setRedirectUri] = useState("");
  const [hasDedicatedKey, setHasDedicatedKey] = useState(false);
  const [clients, setClients] = useState<OAuthClient[]>([]);
  const [accounts, setAccounts] = useState<DriveAccount[]>([]);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);

  // Add OAuth client form
  const [showAddClient, setShowAddClient] = useState(false);
  const [clientForm, setClientForm] = useState({ name: "Primary Google Cloud App", clientId: "", clientSecret: "", isDefault: true });
  const [savingClient, setSavingClient] = useState(false);
  // Edit / rotate secret modal
  const [editClient, setEditClient] = useState<OAuthClient | null>(null);
  const [editClientForm, setEditClientForm] = useState({ name: "", clientId: "", clientSecret: "", isDefault: false });
  const [updatingClient, setUpdatingClient] = useState(false);

  // Permissions modal
  const [permAccount, setPermAccount] = useState<DriveAccount | null>(null);
  const [permLoading, setPermLoading] = useState(false);
  const [permError, setPermError] = useState<string | null>(null);
  const [permBusy, setPermBusy] = useState(false);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [eligibleUsers, setEligibleUsers] = useState<EligibleUser[]>([]);
  const [permUserId, setPermUserId] = useState("");
  const [permDraft, setPermDraft] = useState({
    canView: false,
    canDownload: false,
    canUpload: false,
    canEdit: false,
    canDelete: false,
    canTransfer: false,
    enableUserDriveAccess: true,
    rootFolderId: null as string | null,
    rootFolderName: null as string | null,
  });
  const [pickingRoot, setPickingRoot] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [sRes, aRes] = await Promise.all([fetch("/api/gdrive/settings"), fetch("/api/gdrive/accounts")]);
      if (!sRes.ok || !aRes.ok) {
        setLoadError("Could not load Google Drive settings. Please try again.");
        return;
      }
      const s = await sRes.json();
      setEnabled(Boolean(s.enabled));
      setRedirectUri(s.redirectUri || "");
      setClients(s.oauthClients ?? []);
      setHasDedicatedKey(Boolean(s.hasDedicatedEncryptionKey));
      const a = await aRes.json();
      setAccounts(a.accounts ?? []);
    } catch {
      setLoadError("Network error loading Google Drive settings.");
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
    const onRefresh = () => void load();
    window.addEventListener("loom-refresh", onRefresh);
    return () => window.removeEventListener("loom-refresh", onRefresh);
  }, [load]);

  useDirChanges("__gdrive__", () => void load(), 400);

  const toggleEnabled = async () => {
    const next = !enabled;
    const res = await fetch("/api/gdrive/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: next }),
    });
    if (res.ok) {
      setEnabled(next);
      toast.success(next ? "Google Drive integration enabled" : "Google Drive paused for non-Owner accounts");
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Failed to update setting");
    }
  };

  const addClient = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingClient(true);
    try {
      const res = await fetch("/api/gdrive/oauth-clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(clientForm),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? "Failed to save OAuth client");
        return;
      }
      setShowAddClient(false);
      setClientForm({ name: "", clientId: "", clientSecret: "", isDefault: false });
      toast.success("OAuth Client saved and encrypted");
      load();
    } finally {
      setSavingClient(false);
    }
  };

  const deleteClient = async (c: OAuthClient) => {
    const ok = await dialogs.confirm({
      title: `Remove OAuth client "${c.name}"?`,
      message: "You can only delete profiles with zero connected Drive accounts.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/gdrive/oauth-clients/${c.id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(data.error ?? "Could not delete OAuth client");
    else load();
  };

  const openEditClient = (c: OAuthClient) => {
    setEditClient(c);
    setEditClientForm({ name: c.name, clientId: c.clientId, clientSecret: "", isDefault: c.isDefault });
  };

  const saveEditClient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editClient) return;
    setUpdatingClient(true);
    try {
      const payload: Record<string, unknown> = {
        name: editClientForm.name,
        isDefault: editClientForm.isDefault,
      };
      if (editClient.accountCount === 0 && editClientForm.clientId.trim() !== editClient.clientId) {
        payload.clientId = editClientForm.clientId.trim();
      }
      if (editClientForm.clientSecret.trim()) {
        payload.clientSecret = editClientForm.clientSecret.trim();
      }
      const res = await fetch(`/api/gdrive/oauth-clients/${editClient.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? "Could not update OAuth client");
        return;
      }
      toast.success("OAuth Client updated");
      setEditClient(null);
      await load();
    } finally {
      setUpdatingClient(false);
    }
  };

  const toggleAccountPaused = async (acc: DriveAccount) => {
    const pausing = acc.status !== "DISABLED";
    if (pausing) {
      const ok = await dialogs.confirm({
        title: `Pause "${acc.label}"?`,
        message:
          (acc.backupPoolCount ?? 0) > 0
            ? `This Drive belongs to ${acc.backupPoolCount} backup vault(s). Pausing it stops new writes, restores, and browsing for this Drive until you re-enable it.`
            : "Browsing and uploads to this Google Drive will be paused until re-enabled.",
        confirmLabel: "Pause Drive",
      });
      if (!ok) return;
    }
    const res = await fetch(`/api/gdrive/accounts/${acc.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: pausing ? "DISABLED" : "CONNECTED" }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Failed to update Drive status");
    else {
      toast.success(pausing ? `Paused "${acc.label}"` : `Enabled "${acc.label}"`);
      await load();
    }
  };

  const openPermissions = async (acc: DriveAccount) => {
    setPermAccount(acc);
    setPermUserId("");
    setPermError(null);
    setPermLoading(true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${acc.id}/permissions`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPermError(d.error ?? "Could not load permissions");
        return;
      }
      setGrants(d.grants ?? []);
      setEligibleUsers(d.eligibleUsers ?? []);
    } catch {
      setPermError("Network error loading permissions");
    } finally {
      setPermLoading(false);
    }
  };

  const saveGrant = async () => {
    if (!permAccount || !permUserId) return;
    setPermBusy(true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${permAccount.id}/permissions`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: permUserId, ...permDraft }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not save permissions");
        return;
      }
      toast.success("Permissions updated");
      await openPermissions(permAccount);
      await load();
    } finally {
      setPermBusy(false);
    }
  };

  const revokeGrant = async (userId: string) => {
    if (!permAccount) return;
    setPermBusy(true);
    try {
      const res = await fetch(`/api/gdrive/accounts/${permAccount.id}/permissions`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      if (res.ok) {
        toast.success("Access revoked");
        await openPermissions(permAccount);
        await load();
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Could not revoke access");
      }
    } finally {
      setPermBusy(false);
    }
  };

  const copyRedirectUri = async () => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(redirectUri);
      } else {
        const ta = document.createElement("textarea");
        ta.value = redirectUri;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Could not copy automatically — please select and copy the URL.");
    }
  };

  const disconnectAccount = async (acc: DriveAccount) => {
    const ok = await dialogs.confirm({
      title: `Disconnect "${acc.label}"?`,
      message: "Loom will revoke the Google OAuth token and clear cached thumbnails/transcodes. Accounts holding backup packs must be drained first.",
      confirmLabel: "Disconnect",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/gdrive/accounts/${acc.id}`, { method: "DELETE" });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Failed to disconnect");
    else {
      toast.success("Google Drive disconnected");
      load();
    }
  };

  const reconnectAccount = async (acc: DriveAccount) => {
    await startGoogleOAuthFlow({
      payload: { reconnectAccountId: acc.id, returnTo: "/settings?tab=gdrive" },
      onComplete: () => load(),
    });
  };

  const filteredAccounts = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        (a.email ?? "").toLowerCase().includes(q) ||
        (a.addedByName ?? "").toLowerCase().includes(q)
    );
  }, [accounts, filter]);

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" />
      </div>
    );
  }

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Cloud size={18} className="text-[hsl(var(--primary))]" /> Google Drive
          </h2>
          <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">
            Configure OAuth once here, then connect accounts from{" "}
            <Link href="/drive" className="text-[hsl(var(--primary))] hover:underline">
              Google Drive
            </Link>{" "}
            or pool them for encrypted backups in{" "}
            <Link href="/backups" className="text-[hsl(var(--primary))] hover:underline">
              LoomVault Backups
            </Link>
            . Every non-Owner starts with zero Drive access.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <HelpTriggerButton guideId="settings" label="Settings help" className="sm:hidden" />
          <button
            onClick={toggleEnabled}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border shrink-0 transition-colors ${
              enabled
                ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-700 dark:text-emerald-400"
                : "bg-amber-500/12 border-amber-500/30 text-amber-700 dark:text-amber-400"
            }`}
          >
            {enabled ? "Integration Enabled" : "Paused for non-Owners"}
          </button>
        </div>
      </div>

      {loadError && (
        <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl p-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button onClick={load} className="px-2.5 py-1 rounded border border-rose-500/30 hover:bg-rose-500/10 shrink-0">Retry</button>
        </div>
      )}

      {/* Callback URL & Security Note */}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold">Authorized Redirect URI</p>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
              Add this exact URL in Google Cloud Console → Google Auth Platform → Clients → Web application.
            </p>
          </div>
          {!hasDedicatedKey && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/12 text-amber-700 dark:text-amber-400">
              Using derived secret key (set LOOM_GDRIVE_ENCRYPTION_KEY optionally)
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <code className="flex-1 px-3 py-2 text-xs font-mono bg-[hsl(var(--accent))] rounded-lg border truncate">
            {redirectUri}
          </code>
          <button
            onClick={() => void copyRedirectUri()}
            className="px-3 py-2 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))] flex items-center gap-1.5 shrink-0"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      {/* OAuth Client Profiles */}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">OAuth Client Profiles</h3>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              One OAuth client lets you connect dozens of Google accounts (remember to set Google Auth Platform → Audience to <strong>In production</strong> to prevent 7-day token expiry).
            </p>
          </div>
          <button
            onClick={() => setShowAddClient((v) => !v)}
            className="flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 shrink-0 self-start sm:self-center"
          >
            <Plus size={14} /> Add Client
          </button>
        </div>

        {showAddClient && (
          <form onSubmit={addClient} className="p-3 rounded-lg bg-[hsl(var(--accent)/0.5)] border space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium mb-1 block">Profile Name</label>
                <input
                  value={clientForm.name}
                  onChange={(e) => setClientForm((f) => ({ ...f, name: e.target.value }))}
                  required
                  className={inputCls}
                  placeholder="Personal Google Cloud App"
                />
              </div>
              <div className="flex items-end pb-1.5">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={clientForm.isDefault}
                    onChange={(e) => setClientForm((f) => ({ ...f, isDefault: e.target.checked }))}
                  />
                  Set as default client
                </label>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium mb-1 block">Client ID</label>
              <input
                value={clientForm.clientId}
                onChange={(e) => setClientForm((f) => ({ ...f, clientId: e.target.value }))}
                required
                className={inputCls + " font-mono text-xs"}
                placeholder="1234567890-abc.apps.googleusercontent.com"
              />
            </div>
            <div>
              <label className="text-xs font-medium mb-1 block">Client Secret (encrypted with AES-256-GCM at rest)</label>
              <input
                type="password"
                value={clientForm.clientSecret}
                onChange={(e) => setClientForm((f) => ({ ...f, clientSecret: e.target.value }))}
                required
                className={inputCls + " font-mono text-xs"}
                placeholder="GOCSPX-..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowAddClient(false)} className="px-3 py-1.5 text-xs rounded-lg hover:bg-[hsl(var(--accent))]">
                Cancel
              </button>
              <button type="submit" disabled={savingClient} className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5">
                {savingClient && <Loader2 size={12} className="animate-spin" />} Save Encrypted
              </button>
            </div>
          </form>
        )}

        {clients.length === 0 ? (
          <p className="text-xs text-[hsl(var(--muted-foreground))] py-2">No OAuth client configured yet. Click <strong>Add Client</strong> above to get started.</p>
        ) : (
          <div className="divide-y border rounded-lg overflow-hidden">
            {clients.map((c) => (
              <div key={c.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold">{c.name}</span>
                    {c.isDefault && <span className="px-1.5 py-0.5 rounded bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))] text-[10px] font-medium">Default</span>}
                    <span className="px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] text-[10px]">
                      {c.source === "env" ? ".env" : "Encrypted DB"}
                    </span>
                    {c.source === "db" && c.accountCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] text-[10px]" title="Client ID cannot be changed while accounts are linked (prevents token refresh failure)">
                        <Lock size={9} /> Client ID locked
                      </span>
                    )}
                  </div>
                  <p className="font-mono text-[11px] text-[hsl(var(--muted-foreground))] truncate mt-0.5">{c.clientId}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[hsl(var(--muted-foreground))]">{c.accountCount} account{c.accountCount === 1 ? "" : "s"}</span>
                  {c.source === "db" && (
                    <>
                      <button onClick={() => openEditClient(c)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]" title="Edit / rotate secret" aria-label="Edit OAuth profile">
                        <Pencil size={13} />
                      </button>
                      <button onClick={() => deleteClient(c)} className="p-1.5 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))]" title="Delete OAuth profile" aria-label="Delete OAuth profile">
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Connected Accounts Table */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Connected Google Drives ({accounts.length})</h3>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 sm:w-60">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter accounts…"
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-[hsl(var(--accent))] rounded-lg border focus:outline-none"
              />
            </div>
            <Link
              href="/drive"
              className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 shrink-0"
            >
              <ExternalLink size={12} /> Open Drive Hub
            </Link>
          </div>
        </div>

        <div className="border rounded-xl divide-y overflow-hidden bg-[hsl(var(--card))]">
          {filteredAccounts.length === 0 ? (
            <div className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
              {accounts.length === 0 ? "No Google Drive accounts connected yet." : "No matching accounts."}
            </div>
          ) : (
            filteredAccounts.map((acc) => {
              const used = Number(acc.quotaUsedBytes ?? 0);
              const limit = acc.quotaLimitBytes ? Number(acc.quotaLimitBytes) : null;
              const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
              return (
                <div key={acc.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3">
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <DriveAvatar accountId={acc.id} label={acc.label} color={acc.color} avatarUrl={acc.avatarUrl} size="lg" className="mt-0.5" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">{acc.label}</span>
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${acc.status === "CONNECTED" ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400" : acc.status === "NEEDS_REAUTH" ? "bg-amber-500/15 text-amber-700 dark:text-amber-400" : "bg-rose-500/12 text-rose-600"}`}>
                          {acc.status === "NEEDS_REAUTH" ? "Needs reconnect" : acc.status}
                        </span>
                        {acc.scopeMode === "READONLY" && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))]">Read-only</span>}
                        {(acc.backupPoolCount ?? 0) > 0 && (
                          <Link href="/backups" className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/12 text-indigo-600 dark:text-indigo-400 hover:underline">
                            Backup pool ({acc.backupPoolCount})
                          </Link>
                        )}
                      </div>
                      <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">
                        {acc.email} {acc.addedByName ? `· Added by ${acc.addedByName}` : ""} · Shared with {acc.sharedCount ?? 0} user{acc.sharedCount === 1 ? "" : "s"}
                      </p>
                      {limit !== null && (
                        <div className="flex items-center gap-2 max-w-xs">
                          <div className="h-1.5 flex-1 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                            <div className={pct > 90 ? "h-full bg-red-500" : pct > 75 ? "h-full bg-amber-500" : "h-full bg-[hsl(var(--primary))]"} style={{ width: `${pct}%` }} />
                          </div>
                          <span className="text-[10px] text-[hsl(var(--muted-foreground))] tabular-nums">
                            {formatBytes(used)} / {formatBytes(limit)}
                          </span>
                        </div>
                      )}
                      {acc.lastError && (
                        <p className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1">
                          <AlertTriangle size={11} /> {acc.lastError}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {acc.status === "NEEDS_REAUTH" && (
                      <button onClick={() => reconnectAccount(acc)} className="px-2.5 py-1.5 text-xs font-medium rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-400 hover:bg-amber-500/25 flex items-center gap-1">
                        <RefreshCw size={12} /> Reconnect
                      </button>
                    )}
                    <button onClick={() => void toggleAccountPaused(acc)} className="p-1.5 rounded-lg border hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]" title={acc.status === "DISABLED" ? "Enable Drive" : "Pause Drive"} aria-label={acc.status === "DISABLED" ? "Enable Drive" : "Pause Drive"}>
                      {acc.status === "DISABLED" ? <Play size={13} /> : <Pause size={13} />}
                    </button>
                    <button onClick={() => openPermissions(acc)} className="px-2.5 py-1.5 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))] flex items-center gap-1">
                      <Shield size={12} /> Permissions
                    </button>
                    <button onClick={() => disconnectAccount(acc)} className="p-1.5 rounded-lg text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))] hover:bg-[hsl(var(--accent))]" title="Disconnect">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Edit / Rotate Secret OAuth Client Dialog */}
      <Dialog open={Boolean(editClient)} onClose={() => { if (!updatingClient) setEditClient(null); }} title={editClient ? `Edit OAuth Profile — ${editClient.name}` : "Edit OAuth Profile"}>
        {editClient && (
          <form onSubmit={saveEditClient} className="space-y-3 text-xs">
            <div>
              <label className="font-medium mb-1 block">Profile Name</label>
              <input value={editClientForm.name} onChange={(e) => setEditClientForm((f) => ({ ...f, name: e.target.value }))} required className={inputCls} />
            </div>
            <div>
              <label className="font-medium mb-1 block">Client ID {editClient.accountCount > 0 && <span className="text-[hsl(var(--muted-foreground))] font-normal">(locked while accounts are linked)</span>}</label>
              <input value={editClientForm.clientId} onChange={(e) => setEditClientForm((f) => ({ ...f, clientId: e.target.value }))} disabled={editClient.accountCount > 0} className={inputCls + " font-mono text-xs disabled:opacity-60"} />
            </div>
            <div>
              <label className="font-medium mb-1 block">Rotate Client Secret (leave blank to keep current)</label>
              <input type="password" value={editClientForm.clientSecret} onChange={(e) => setEditClientForm((f) => ({ ...f, clientSecret: e.target.value }))} placeholder="GOCSPX-..." className={inputCls + " font-mono text-xs"} />
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={editClientForm.isDefault} onChange={(e) => setEditClientForm((f) => ({ ...f, isDefault: e.target.checked }))} />
              Set as default client
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setEditClient(null)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button type="submit" disabled={updatingClient} className="px-4 py-1.5 font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5">
                {updatingClient && <Loader2 size={12} className="animate-spin" />} Save Changes
              </button>
            </div>
          </form>
        )}
      </Dialog>

      {/* Permissions Modal (shared Dialog — immune to drag-out backdrop close) */}
      <Dialog
        open={Boolean(permAccount)}
        onClose={() => setPermAccount(null)}
        title={permAccount ? `Permissions — ${permAccount.label}` : "Permissions"}
      >
        {permAccount && (
          <div className="space-y-4">
            <p className="text-[11px] text-[hsl(var(--muted-foreground))] flex items-center gap-1 -mt-1">
              <Lock size={10} /> All Owner accounts have irrevocable access (cannot be disabled).
            </p>
            {permLoading && <div className="py-4 flex justify-center"><Loader2 size={16} className="animate-spin" /></div>}
            {permError && <p className="text-xs text-rose-500">{permError}</p>}

            {/* Existing grants */}
            {grants.length > 0 && (
              <div className="border rounded-lg divide-y">
                {grants.map((g) => (
                  <div key={g.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{g.user.name} <span className="text-[hsl(var(--muted-foreground))] font-normal">({g.user.email})</span></p>
                      <p className="text-[11px] text-[hsl(var(--muted-foreground))] flex flex-wrap gap-x-2">
                        {g.canView && <span>View</span>}
                        {g.canDownload && <span>Download</span>}
                        {g.canUpload && <span>Upload</span>}
                        {g.canEdit && <span>Edit</span>}
                        {g.canDelete && <span>Delete</span>}
                        {g.canTransfer && <span>Transfer</span>}
                        {g.rootFolderId && (
                          <span className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400">
                            <FolderLock size={10} /> Folder: {g.rootFolderName}
                          </span>
                        )}
                      </p>
                    </div>
                    <button disabled={permBusy} onClick={() => revokeGrant(g.userId)} className="p-1 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))] disabled:opacity-50" title="Revoke access">
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Add / Edit grant */}
            <div className="space-y-3 border-t pt-3">
              <p className="text-xs font-semibold">Grant or update access (all flags default OFF)</p>
              <select
                value={permUserId}
                onChange={(e) => {
                  const uid = e.target.value;
                  setPermUserId(uid);
                  const existing = grants.find((g) => g.userId === uid);
                  if (existing) {
                    setPermDraft({
                      canView: existing.canView,
                      canDownload: existing.canDownload,
                      canUpload: existing.canUpload,
                      canEdit: existing.canEdit,
                      canDelete: existing.canDelete,
                      canTransfer: existing.canTransfer,
                      enableUserDriveAccess: true,
                      rootFolderId: existing.rootFolderId,
                      rootFolderName: existing.rootFolderName,
                    });
                  } else {
                    setPermDraft({
                      canView: false,
                      canDownload: false,
                      canUpload: false,
                      canEdit: false,
                      canDelete: false,
                      canTransfer: false,
                      enableUserDriveAccess: true,
                      rootFolderId: null,
                      rootFolderName: null,
                    });
                  }
                }}
                className={inputCls}
              >
                <option value="">Select user…</option>
                {eligibleUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} ({u.email}){!u.canAccessGoogleDrive ? " — Drive switch off" : ""}
                  </option>
                ))}
              </select>

              {permUserId && (
                <>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    {([
                      ["canView", "View & stream inline"],
                      ["canDownload", "Download & ZIP export"],
                      ["canUpload", "Upload & create folders"],
                      ["canEdit", "Rename, move & edit"],
                      ["canDelete", "Trash & delete"],
                      ["canTransfer", "SSD ↔ Drive transfers"],
                    ] as const).map(([k, label]) => (
                      <label key={k} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={permDraft[k]}
                          onChange={(e) => setPermDraft((d) => ({ ...d, [k]: e.target.checked, ...(k === "canView" && !e.target.checked ? { canDownload: false, canUpload: false, canEdit: false, canDelete: false, canTransfer: false } : {}) }))}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-medium">Optional folder scope (Virtual Root inside this Drive)</p>
                    <div className="flex items-center gap-2">
                      <span className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-[hsl(var(--accent))] rounded border truncate">
                        {permDraft.rootFolderId ? permDraft.rootFolderName || permDraft.rootFolderId : "/ (Whole Drive)"}
                      </span>
                      <button type="button" onClick={() => setPickingRoot(true)} className="px-2.5 py-1.5 text-xs border rounded hover:bg-[hsl(var(--accent))]">
                        Choose…
                      </button>
                      {permDraft.rootFolderId && (
                        <button type="button" onClick={() => setPermDraft((d) => ({ ...d, rootFolderId: null, rootFolderName: null }))} className="px-2 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] rounded">
                          Reset
                        </button>
                      )}
                    </div>
                  </div>
                  <button disabled={permBusy} onClick={saveGrant} className="w-full py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5">
                    {permBusy && <Loader2 size={12} className="animate-spin" />} Save Permissions
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </Dialog>

      <DriveHygieneCard />

      {pickingRoot && permAccount && (
        <DriveFolderPicker
          accountId={permAccount.id}
          title="Restrict user to folder"
          onCancel={() => setPickingRoot(false)}
          onPick={(folderId, folderName) => {
            setPermDraft((d) => ({ ...d, rootFolderId: folderId === "root" ? null : folderId, rootFolderName: folderId === "root" ? null : folderName }));
            setPickingRoot(false);
          }}
        />
      )}
    </div>
  );
}
