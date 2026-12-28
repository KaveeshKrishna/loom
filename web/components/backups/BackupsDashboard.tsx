"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ArchiveRestore,
  Plus,
  Play,
  ShieldCheck,
  Wrench,
  Trash2,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Pause,
  RotateCcw,
  KeyRound,
  HardDrive,
  RefreshCw,
} from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { useNav } from "@/components/layout/TopBarContext";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";

interface HealthSummary {
  connectedAccounts: number;
  pooledAccounts: number;
  snapshotCount: number;
  activeRuns: number;
  needsReauthCount: number;
  inactivityRiskCount: number;
  healthyStripes: number;
  degradedStripes: number;
  unrecoverableStripes: number;
  totalLimitBytes: string;
  totalUsedOtherBytes: string;
  totalBackupUsedBytes: string;
  totalReservedBytes: string;
  totalAvailableBackupBytes: string;
}

interface DriveAccountOpt {
  id: string;
  label: string;
  email: string | null;
  status: string;
  quotaLimitBytes: string | null;
  quotaUsedBytes: string | null;
}

interface Repo {
  id: string;
  name: string;
  description: string | null;
  redundancyMode: "NONE" | "XOR_PARITY" | "REED_SOLOMON" | "MIRROR_2X";
  dataShards: number;
  parityShards: number;
  compressionCodec: string;
  encryptionEnabled: boolean;
  encryptionKeyMode: string;
  poolMembers: {
    id: string;
    driveAccountId: string;
    state: "ACTIVE" | "DRAINING" | "OFFLINE";
    keepFreeBytes: string;
    maxBackupBytes: string | null;
    maxBackupPercent: number | null;
    usedByBackupBytes: string;
    driveAccount: DriveAccountOpt;
  }[];
  _count: { snapshots: number; policies: number; packs: number; stripes: number };
}

interface Policy {
  id: string;
  repositoryId: string;
  name: string;
  scopeMode: "FULL_LIBRARY" | "SELECTED_FOLDERS";
  scheduleMode: "MANUAL" | "INTERVAL" | "CRON";
  intervalHours: number | null;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  repository: { id: string; name: string };
}

interface Snapshot {
  id: string;
  repositoryId: string;
  status: string;
  fileCount: number;
  rawBytes: string;
  dedupedBytes: string;
  compressedBytes: string;
  uploadedBytes: string;
  addedCount: number;
  modifiedCount: number;
  unchangedCount: number;
  deletedCount: number;
  createdAt: string;
  repository: { id: string; name: string };
}

interface BackupRunRow {
  id: string;
  kind: string;
  status: string;
  progress: number;
  error: string | null;
  stats: Record<string, unknown>;
  createdAt: string;
  repository: { name: string };
}

export function BackupsDashboard() {
  const { setBreadcrumbs } = useNav();
  const [tab, setTab] = useState<"overview" | "repos" | "policies" | "snapshots" | "runs">("overview");
  const [health, setHealth] = useState<HealthSummary | null>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [runs, setRuns] = useState<BackupRunRow[]>([]);
  const [driveAccounts, setDriveAccounts] = useState<DriveAccountOpt[]>([]);
  const [loading, setLoading] = useState(true);

  // New repo modal
  const [showRepoForm, setShowRepoForm] = useState(false);
  const [repoForm, setRepoForm] = useState({
    name: "Main Backup Vault",
    redundancyMode: "XOR_PARITY" as Repo["redundancyMode"],
    dataShards: 4,
    parityShards: 1,
    keepFreeGb: 3,
    maxBackupGb: "",
    maxBackupPercent: 75,
    compressionCodec: "zstd",
    encryptionEnabled: true,
    encryptionKeyMode: "SERVER_MANAGED_WRAPPED" as "SERVER_MANAGED_WRAPPED" | "PASSPHRASE_ONLY",
    passphrase: "",
    driveAccountIds: [] as string[],
  });
  const [recoveryKeyModal, setRecoveryKeyModal] = useState<string | null>(null);

  // New policy form
  const [showPolicyForm, setShowPolicyForm] = useState(false);
  const [policyForm, setPolicyForm] = useState({
    repositoryId: "",
    name: "Full Library Weekly",
    scopeMode: "FULL_LIBRARY" as "FULL_LIBRARY" | "SELECTED_FOLDERS",
    includePathsText: "",
    scheduleMode: "INTERVAL" as "MANUAL" | "INTERVAL" | "CRON",
    intervalHours: 168,
    bandwidthLimitMbps: "",
  });

  // Snapshot browser modal
  const [openSnap, setOpenSnap] = useState<Snapshot | null>(null);
  const [snapEntries, setSnapEntries] = useState<{ id: string; relativePath: string; name: string; type: string; size: string; changeKind: string }[]>([]);
  const [snapParent, setSnapParent] = useState("");

  useEffect(() => {
    setBreadcrumbs([{ label: "Backups", href: "/backups" }]);
  }, [setBreadcrumbs]);

  const load = useCallback(async () => {
    try {
      const [h, r, p, s, rn, da] = await Promise.all([
        fetch("/api/backups/health").then((x) => x.ok ? x.json() : null),
        fetch("/api/backups/repos").then((x) => x.ok ? x.json() : { repos: [] }),
        fetch("/api/backups/policies").then((x) => x.ok ? x.json() : { policies: [] }),
        fetch("/api/backups/snapshots").then((x) => x.ok ? x.json() : { snapshots: [] }),
        fetch("/api/backups/runs").then((x) => x.ok ? x.json() : { runs: [] }),
        fetch("/api/gdrive/accounts").then((x) => x.ok ? x.json() : { accounts: [] }),
      ]);
      setHealth(h?.summary ?? null);
      setRepos(r.repos ?? []);
      setPolicies(p.policies ?? []);
      setSnapshots(s.snapshots ?? []);
      setRuns(rn.runs ?? []);
      setDriveAccounts(da.accounts ?? []);
      if (r.repos?.length && !policyForm.repositoryId) {
        setPolicyForm((f) => ({ ...f, repositoryId: r.repos[0].id }));
      }
    } finally {
      setLoading(false);
    }
  }, [policyForm.repositoryId]);

  useEffect(() => {
    load();
  }, [load]);

  const createRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch("/api/backups/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...repoForm,
        maxBackupGb: repoForm.maxBackupGb ? Number(repoForm.maxBackupGb) : undefined,
      }),
    });
    const d = await res.json();
    if (!res.ok) {
      toast.error(d.error ?? "Failed to create backup vault");
      return;
    }
    setShowRepoForm(false);
    if (d.recoveryKey) setRecoveryKeyModal(d.recoveryKey);
    toast.success("Backup repository created");
    load();
  };

  const createPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch("/api/backups/policies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repositoryId: policyForm.repositoryId || repos[0]?.id,
        name: policyForm.name,
        scopeMode: policyForm.scopeMode,
        includePaths: policyForm.includePathsText.split("\n").map((s) => s.trim()).filter(Boolean),
        scheduleMode: policyForm.scheduleMode,
        intervalHours: Number(policyForm.intervalHours),
        bandwidthLimitMbps: policyForm.bandwidthLimitMbps ? Number(policyForm.bandwidthLimitMbps) : null,
      }),
    });
    const d = await res.json();
    if (!res.ok) toast.error(d.error ?? "Could not create policy");
    else {
      setShowPolicyForm(false);
      toast.success("Backup policy created");
      load();
    }
  };

  const runPolicyNow = async (p: Policy) => {
    const res = await fetch(`/api/backups/policies/${p.id}/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
    if (res.ok) {
      toast.success(`Backup started for "${p.name}"`);
      setTab("runs");
      load();
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Failed to queue backup");
    }
  };

  const runMaintenance = async (repositoryId: string, kind: "VERIFY" | "SCRUB" | "REPAIR" | "GC" | "DRAIN", driveAccountId?: string) => {
    const res = await fetch("/api/backups/maintenance", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryId, kind, driveAccountId, applyRetention: kind === "GC" }),
    });
    if (res.ok) {
      toast.success(`${kind} job queued`);
      setTab("runs");
      load();
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? `${kind} failed`);
    }
  };

  const controlRun = async (id: string, action: "pause" | "resume" | "cancel") => {
    await fetch(`/api/backups/runs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
    load();
  };

  const showImpact = async (repoId: string, accountId: string, label: string) => {
    const res = await fetch(`/api/backups/repos/${repoId}/impact?accountId=${encodeURIComponent(accountId)}`);
    if (!res.ok) return;
    const d = await res.json();
    await dialogs.confirm({
      title: `Loss Impact if "${label}" vanished`,
      message: `Packs on account: ${d.totalPacks} (${formatBytes(Number(d.totalBytes))})\nRecoverable via mirror/parity: ${d.degradedOnlyPacks}\nUnrecoverable packs: ${d.unrecoverablePacks}\nAffected files in latest snapshot: ${d.affectedFileCount}`,
      confirmLabel: "Got it",
    });
  };

  const browseSnapshot = async (snap: Snapshot, parentPath = "") => {
    setOpenSnap(snap);
    setSnapParent(parentPath);
    const res = await fetch(`/api/backups/snapshots/${snap.id}/files?parentPath=${encodeURIComponent(parentPath)}`);
    if (res.ok) {
      const d = await res.json();
      setSnapEntries(d.entries ?? []);
    }
  };

  const restoreEntry = async (snap: Snapshot, relativePath = "") => {
    const ok = await dialogs.confirm({
      title: relativePath ? `Restore "${relativePath}"?` : "Restore entire snapshot?",
      message: "Files are SHA-256 verified before replacing anything (replaced files go to Loom Trash).",
      confirmLabel: "Start Restore",
    });
    if (!ok) return;
    const res = await fetch("/api/backups/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: snap.id, relativePath, replaceExisting: true }),
    });
    if (res.ok) {
      toast.success("Restore job queued");
      setOpenSnap(null);
      setTab("runs");
      load();
    }
  };

  if (loading) {
    return <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>;
  }

  const totalLim = Number(health?.totalLimitBytes ?? 0);
  const pct = (v?: string) => (totalLim > 0 ? Math.min(100, (Number(v ?? 0) / totalLim) * 100) : 0);

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 space-y-6 pb-24 md:pb-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <ArchiveRestore size={22} className="text-[hsl(var(--primary))]" /> LoomVault Backups
          </h1>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            FastCDC deduplicated, losslessly compressed (zstd), encrypted, versioned backups across your Google Drives with per-account Gmail free-space reserves.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={load} className="p-2 rounded-lg border hover:bg-[hsl(var(--accent))]" title="Refresh"><RefreshCw size={14} /></button>
          <button onClick={() => setShowRepoForm(true)} className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90">
            <Plus size={14} /> New Backup Vault
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b overflow-x-auto no-scrollbar">
        {([
          ["overview", "Pool Health"],
          ["repos", `Vaults (${repos.length})`],
          ["policies", `Policies (${policies.length})`],
          ["snapshots", `Snapshots (${snapshots.length})`],
          ["runs", `Runs (${runs.length})`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={cn(
              "px-3.5 py-2 text-xs font-medium border-b-2 whitespace-nowrap shrink-0 transition-colors",
              tab === id ? "border-[hsl(var(--primary))] text-[hsl(var(--foreground))]" : "border-transparent text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {/* OVERVIEW */}
      {tab === "overview" && health && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">Pooled Drives</p>
              <p className="text-2xl font-semibold mt-1">{health.pooledAccounts} <span className="text-xs font-normal text-[hsl(var(--muted-foreground))]">/ {health.connectedAccounts}</span></p>
            </div>
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">Backup Space Available</p>
              <p className="text-2xl font-semibold mt-1 text-emerald-600 dark:text-emerald-400">{formatBytes(Number(health.totalAvailableBackupBytes))}</p>
            </div>
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">Stored Backups</p>
              <p className="text-2xl font-semibold mt-1">{formatBytes(Number(health.totalBackupUsedBytes))}</p>
            </div>
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">Snapshots</p>
              <p className="text-2xl font-semibold mt-1">{health.snapshotCount}</p>
            </div>
          </div>

          {totalLim > 0 && (
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between text-xs font-medium">
                <span>Combined Pool Allocation</span>
                <span className="tabular-nums text-[hsl(var(--muted-foreground))]">{formatBytes(totalLim)} total</span>
              </div>
              <div className="h-4 rounded-full bg-[hsl(var(--muted))] overflow-hidden flex">
                <div className="bg-slate-400 dark:bg-slate-600 h-full" style={{ width: `${pct(health.totalUsedOtherBytes)}%` }} title="Gmail, Photos & personal Drive files" />
                <div className="bg-[hsl(var(--primary))] h-full" style={{ width: `${pct(health.totalBackupUsedBytes)}%` }} title="LoomVault backups" />
                <div className="bg-amber-400/70 h-full" style={{ width: `${pct(health.totalReservedBytes)}%` }} title="Protected free reserve for Gmail" />
                <div className="bg-emerald-500/80 h-full" style={{ width: `${pct(health.totalAvailableBackupBytes)}%` }} title="Available backup budget" />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-slate-400" /> Personal Gmail/Photos/Drive ({formatBytes(Number(health.totalUsedOtherBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-[hsl(var(--primary))]" /> Loom Backups ({formatBytes(Number(health.totalBackupUsedBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-amber-400" /> Protected Gmail Reserve ({formatBytes(Number(health.totalReservedBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Available Budget ({formatBytes(Number(health.totalAvailableBackupBytes))})</span>
              </div>
            </div>
          )}

          {(health.needsReauthCount > 0 || health.inactivityRiskCount > 0 || health.degradedStripes > 0 || health.unrecoverableStripes > 0) && (
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 space-y-1 text-xs">
              <p className="font-semibold flex items-center gap-1.5 text-amber-700 dark:text-amber-400"><AlertTriangle size={14} /> Attention needed</p>
              {health.needsReauthCount > 0 && <p>{health.needsReauthCount} Google Drive account(s) need reconnection.</p>}
              {health.inactivityRiskCount > 0 && <p>{health.inactivityRiskCount} account(s) are approaching Google&apos;s 6-month token inactivity limit.</p>}
              {health.degradedStripes > 0 && <p>{health.degradedStripes} stripe(s) are degraded — run <strong>Repair</strong> from the Vaults tab.</p>}
              {health.unrecoverableStripes > 0 && <p className="text-rose-600">{health.unrecoverableStripes} stripe(s) are unrecoverable.</p>}
            </div>
          )}
        </div>
      )}

      {/* REPOS */}
      {tab === "repos" && (
        <div className="space-y-4">
          {repos.length === 0 ? (
            <p className="py-12 text-center text-sm text-[hsl(var(--muted-foreground))]">No backup vaults created yet.</p>
          ) : (
            repos.map((r) => (
              <div key={r.id} className="bg-[hsl(var(--card))] border rounded-2xl p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-sm flex items-center gap-2">
                      {r.name}
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))]">
                        {r.redundancyMode === "REED_SOLOMON" ? `RS ${r.dataShards}+${r.parityShards}` : r.redundancyMode === "XOR_PARITY" ? `XOR ${r.dataShards}+1` : r.redundancyMode}
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))]">{r.compressionCodec}</span>
                      {r.encryptionEnabled && <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">AES-256-GCM</span>}
                    </h3>
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">{r.poolMembers.length} pooled drives · {r._count.packs} packs · {r._count.snapshots} snapshots</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button onClick={() => runMaintenance(r.id, "VERIFY")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><ShieldCheck size={12} /> Verify</button>
                    <button onClick={() => runMaintenance(r.id, "SCRUB")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))]">Deep Scrub</button>
                    <button onClick={() => runMaintenance(r.id, "REPAIR")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><Wrench size={12} /> Repair</button>
                    <button onClick={() => runMaintenance(r.id, "GC")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><Trash2 size={12} /> Prune &amp; GC</button>
                  </div>
                </div>
                <div className="divide-y border rounded-xl overflow-hidden">
                  {r.poolMembers.map((m) => (
                    <div key={m.id} className="px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium truncate">{m.driveAccount.label} <span className="font-normal text-[hsl(var(--muted-foreground))]">({m.driveAccount.email})</span></p>
                        <p className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                          Backup used: {formatBytes(Number(m.usedByBackupBytes))} · Reserve free: {formatBytes(Number(m.keepFreeBytes))}
                          {m.maxBackupPercent ? ` · Max ${m.maxBackupPercent}%` : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button onClick={() => showImpact(r.id, m.driveAccountId, m.driveAccount.label)} className="px-2 py-1 text-[11px] rounded border hover:bg-[hsl(var(--accent))]">Loss Impact</button>
                        <button onClick={() => runMaintenance(r.id, "DRAIN", m.driveAccountId)} className="px-2 py-1 text-[11px] rounded border hover:bg-[hsl(var(--accent))]">Drain</button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* POLICIES */}
      {tab === "policies" && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button onClick={() => setShowPolicyForm((v) => !v)} disabled={repos.length === 0} className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg disabled:opacity-50">
              <Plus size={13} /> New Policy
            </button>
          </div>
          {showPolicyForm && (
            <form onSubmit={createPolicy} className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="font-medium mb-1 block">Policy name</label>
                  <input value={policyForm.name} onChange={(e) => setPolicyForm((f) => ({ ...f, name: e.target.value }))} required className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
                </div>
                <div>
                  <label className="font-medium mb-1 block">Repository</label>
                  <select value={policyForm.repositoryId} onChange={(e) => setPolicyForm((f) => ({ ...f, repositoryId: e.target.value }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                    {repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="font-medium mb-1 block">Scope</label>
                  <select value={policyForm.scopeMode} onChange={(e) => setPolicyForm((f) => ({ ...f, scopeMode: e.target.value as "FULL_LIBRARY" | "SELECTED_FOLDERS" }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                    <option value="FULL_LIBRARY">Entire local library</option>
                    <option value="SELECTED_FOLDERS">Specific folder(s)</option>
                  </select>
                </div>
                <div>
                  <label className="font-medium mb-1 block">Schedule</label>
                  <select value={policyForm.scheduleMode} onChange={(e) => setPolicyForm((f) => ({ ...f, scheduleMode: e.target.value as "MANUAL" | "INTERVAL" | "CRON" }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                    <option value="MANUAL">Manual only</option>
                    <option value="INTERVAL">Every N hours</option>
                    <option value="CRON">Cron schedule</option>
                  </select>
                </div>
              </div>
              {policyForm.scopeMode === "SELECTED_FOLDERS" && (
                <textarea
                  value={policyForm.includePathsText}
                  onChange={(e) => setPolicyForm((f) => ({ ...f, includePathsText: e.target.value }))}
                  placeholder="One relative folder path per line, e.g. Photos&#10;Documents/Tax"
                  className="w-full px-3 py-2 text-xs bg-[hsl(var(--accent))] border rounded-lg"
                  rows={3}
                />
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setShowPolicyForm(false)} className="px-3 py-1.5 text-xs rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
                <button type="submit" className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg">Create Policy</button>
              </div>
            </form>
          )}
          <div className="divide-y border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
            {policies.length === 0 ? (
              <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No backup policies yet.</p>
            ) : (
              policies.map((p) => (
                <div key={p.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div>
                    <p className="font-semibold text-sm">{p.name}</p>
                    <p className="text-[hsl(var(--muted-foreground))]">
                      Vault: {p.repository.name} · {p.scopeMode === "FULL_LIBRARY" ? "Full library" : "Selected folders"} · {p.scheduleMode}
                      {p.nextRunAt ? ` · Next: ${new Date(p.nextRunAt).toLocaleString()}` : ""}
                    </p>
                  </div>
                  <button onClick={() => runPolicyNow(p)} className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5 self-start sm:self-center">
                    <Play size={12} /> Back up now
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SNAPSHOTS */}
      {tab === "snapshots" && (
        <div className="divide-y border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
          {snapshots.length === 0 ? (
            <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No snapshots created yet.</p>
          ) : (
            snapshots.map((s) => (
              <div key={s.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="space-y-0.5">
                  <p className="font-semibold text-sm flex items-center gap-2">
                    {new Date(s.createdAt).toLocaleString()}
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))]">{s.status}</span>
                  </p>
                  <p className="text-[hsl(var(--muted-foreground))] tabular-nums">
                    {s.repository.name} · {s.fileCount} files · Raw {formatBytes(Number(s.rawBytes))} · Deduped {formatBytes(Number(s.dedupedBytes))} · Uploaded {formatBytes(Number(s.uploadedBytes))} (+{s.addedCount} / ~{s.modifiedCount} / ={s.unchangedCount} / -{s.deletedCount})
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button onClick={() => browseSnapshot(s, "")} className="px-2.5 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]">Browse</button>
                  <button onClick={() => restoreEntry(s, "")} className="px-2.5 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1"><RotateCcw size={12} /> Restore</button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* RUNS */}
      {tab === "runs" && (
        <div className="divide-y border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
          {runs.length === 0 ? (
            <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No backup runs recorded yet.</p>
          ) : (
            runs.map((r) => (
              <div key={r.id} className="px-4 py-3 space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold flex items-center gap-2">
                    {r.status === "COMPLETED" && <CheckCircle2 size={14} className="text-emerald-500" />}
                    {r.kind} · {r.repository.name}
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))]">{r.status}</span>
                  </span>
                  <div className="flex items-center gap-1">
                    {r.status === "RUNNING" && <button onClick={() => controlRun(r.id, "pause")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause"><Pause size={13} /></button>}
                    {r.status === "PAUSED" && <button onClick={() => controlRun(r.id, "resume")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume"><Play size={13} /></button>}
                    {(r.status === "RUNNING" || r.status === "PENDING") && <button onClick={() => controlRun(r.id, "cancel")} className="px-2 py-0.5 rounded text-rose-500 hover:bg-rose-500/10">Cancel</button>}
                  </div>
                </div>
                {(r.status === "RUNNING" || r.status === "PAUSED") && (
                  <div className="h-1.5 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                    <div className="h-full bg-[hsl(var(--primary))]" style={{ width: `${r.progress}%` }} />
                  </div>
                )}
                {r.error && <p className="text-rose-500">{r.error}</p>}
              </div>
            ))
          )}
        </div>
      )}

      {/* New Repo Modal */}
      {showRepoForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 overflow-y-auto" onClick={(e) => e.target === e.currentTarget && setShowRepoForm(false)}>
          <form onSubmit={createRepo} className="bg-[hsl(var(--card))] border rounded-2xl p-5 w-full max-w-lg shadow-2xl space-y-4 my-auto text-xs">
            <h3 className="text-sm font-semibold">Create Backup Vault</h3>
            <div>
              <label className="font-medium mb-1 block">Vault name</label>
              <input value={repoForm.name} onChange={(e) => setRepoForm((f) => ({ ...f, name: e.target.value }))} required className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg text-sm" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="font-medium mb-1 block">Redundancy</label>
                <select value={repoForm.redundancyMode} onChange={(e) => setRepoForm((f) => ({ ...f, redundancyMode: e.target.value as Repo["redundancyMode"] }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                  <option value="XOR_PARITY">XOR Parity (k+1 — recommended)</option>
                  <option value="REED_SOLOMON">Reed-Solomon (k+m — max safety)</option>
                  <option value="MIRROR_2X">Mirror 2× (2 distinct accounts)</option>
                  <option value="NONE">None (1× — max capacity)</option>
                </select>
              </div>
              <div>
                <label className="font-medium mb-1 block">Compression (100% lossless)</label>
                <select value={repoForm.compressionCodec} onChange={(e) => setRepoForm((f) => ({ ...f, compressionCodec: e.target.value }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                  <option value="zstd">Zstandard (smart bypass for media)</option>
                  <option value="none">None</option>
                </select>
              </div>
              <div>
                <label className="font-medium mb-1 block">Keep free for Gmail (GB / account)</label>
                <input type="number" min={0} step={0.5} value={repoForm.keepFreeGb} onChange={(e) => setRepoForm((f) => ({ ...f, keepFreeGb: Number(e.target.value) }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
              <div>
                <label className="font-medium mb-1 block">Max backup % per account</label>
                <input type="number" min={10} max={100} value={repoForm.maxBackupPercent} onChange={(e) => setRepoForm((f) => ({ ...f, maxBackupPercent: Number(e.target.value) }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
            </div>
            <div>
              <label className="font-medium mb-1 block">Select Google Drive accounts for pool ({repoForm.driveAccountIds.length} selected)</label>
              <div className="max-h-36 overflow-y-auto border rounded-lg divide-y">
                {driveAccounts.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 px-3 py-1.5 cursor-pointer hover:bg-[hsl(var(--accent))]">
                    <input
                      type="checkbox"
                      checked={repoForm.driveAccountIds.includes(a.id)}
                      onChange={(e) => setRepoForm((f) => ({ ...f, driveAccountIds: e.target.checked ? [...f.driveAccountIds, a.id] : f.driveAccountIds.filter((x) => x !== a.id) }))}
                    />
                    <span className="truncate">{a.label} ({a.email})</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowRepoForm(false)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button type="submit" className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium">Create Vault</button>
            </div>
          </form>
        </div>
      )}

      {/* One-time Recovery Key Modal */}
      {recoveryKeyModal && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-4">
          <div className="bg-[hsl(var(--card))] border rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-4">
            <h3 className="text-base font-semibold flex items-center gap-2"><KeyRound size={18} className="text-amber-500" /> Save Your Recovery Key</h3>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">Store this key somewhere safe outside your server. If your server SSD and database are ever lost, this key lets you restore all backups directly from Google Drive using <code>scripts/loom-backup-restore.mjs</code>.</p>
            <code className="block p-3 rounded-lg bg-[hsl(var(--accent))] border font-mono text-xs break-all select-all">{recoveryKeyModal}</code>
            <button onClick={() => setRecoveryKeyModal(null)} className="w-full py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg">I have saved this key</button>
          </div>
        </div>
      )}

      {/* Snapshot Browser Modal */}
      {openSnap && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => e.target === e.currentTarget && setOpenSnap(null)}>
          <div className="bg-[hsl(var(--card))] border rounded-2xl w-full max-w-2xl max-h-[80vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-4 py-3 border-b flex items-center justify-between text-sm">
              <span className="font-semibold flex items-center gap-2"><HardDrive size={15} /> Snapshot {new Date(openSnap.createdAt).toLocaleString()}</span>
              <button onClick={() => setOpenSnap(null)} className="text-xs px-2 py-1 rounded hover:bg-[hsl(var(--accent))]">Close</button>
            </div>
            {snapParent && (
              <button onClick={() => browseSnapshot(openSnap, snapParent.includes("/") ? snapParent.slice(0, snapParent.lastIndexOf("/")) : "")} className="text-left px-4 py-2 text-xs border-b text-[hsl(var(--primary))] hover:bg-[hsl(var(--accent))]">
                ← Up one level
              </button>
            )}
            <div className="flex-1 overflow-y-auto divide-y text-xs">
              {snapEntries.map((e) => (
                <div key={e.id} className="px-4 py-2 flex items-center justify-between gap-2">
                  <button
                    onClick={() => e.type === "DIRECTORY" && browseSnapshot(openSnap, e.relativePath)}
                    className="truncate text-left flex-1 hover:underline"
                  >
                    {e.type === "DIRECTORY" ? "📁 " : ""}{e.name}
                  </button>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] shrink-0">{e.changeKind}</span>
                  <button onClick={() => restoreEntry(openSnap, e.relativePath)} className="px-2 py-1 rounded border hover:bg-[hsl(var(--accent))] shrink-0">Restore</button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
