"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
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
  FolderOpen,
  SearchCheck,
  Pencil,
  Lock,
  Unlock,
  Settings2,
  Copy,
  Check,
  Search,
  ExternalLink,
  Cloud,
  ArrowRightLeft,
  X,
  Download,
  Laptop,
  Moon,
} from "lucide-react";
import { cn, formatBytes, formatDurationMs } from "@/lib/utils";
import { useNav } from "@/components/layout/TopBarContext";
import { toast } from "@/components/ui/Toaster";
import { dialogs, Dialog } from "@/components/ui/Dialog";
import { pickFolder } from "@/components/files/FolderPicker";
import { DriveAvatar } from "@/components/gdrive/DriveAvatar";
import { DriveFolderPicker } from "@/components/gdrive/DriveFolderPicker";
import { HelpTriggerButton } from "@/components/help/HelpGuide";
import { BackupMap } from "./BackupMap";
import { RedundancyEstimator } from "./RedundancyEstimator";
import { useStorageStatusEvent } from "@/lib/client/live";

interface HealthSummary {
  connectedAccounts: number;
  pooledAccounts: number;
  snapshotCount: number;
  incompleteSnapshotCount?: number;
  failedSnapshotCount?: number;
  prunedSnapshotCount?: number;
  totalSnapshotCount?: number;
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
  mediaMountWarning?: boolean;
  warningReason?: string | null;
  maintenanceMode?: boolean;
  isIdleParked?: boolean;
}

interface DriveAccountOpt {
  id: string;
  label: string;
  color: string;
  avatarUrl?: string | null;
  email: string | null;
  status: string;
  quotaLimitBytes: string | null;
  quotaUsedBytes: string | null;
}

interface PoolMember {
  id: string;
  driveAccountId: string;
  state: "ACTIVE" | "DRAINING" | "OFFLINE";
  keepFreeBytes: string;
  maxBackupBytes: string | null;
  maxBackupPercent: number | null;
  usedByBackupBytes: string;
  driveAccount: DriveAccountOpt;
}

interface Repo {
  id: string;
  name: string;
  description: string | null;
  redundancyMode: "NONE" | "XOR_PARITY" | "REED_SOLOMON" | "MIRROR_2X";
  dataShards: number;
  parityShards: number;
  placementStrategy?: "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL";
  compressionCodec: string;
  encryptionEnabled: boolean;
  encryptionKeyMode: string;
  poolMembers: PoolMember[];
  healthySnapshotCount?: number;
  _count: { snapshots: number; policies: number; packs: number; stripes: number };
}

interface Policy {
  id: string;
  repositoryId: string;
  name: string;
  scopeMode: "FULL_LIBRARY" | "SELECTED_FOLDERS";
  includePaths: string[];
  excludePatterns: string[];
  scheduleMode: "MANUAL" | "INTERVAL" | "CRON";
  intervalHours: number | null;
  cronExpr: string | null;
  quietHoursStart?: string | null;
  quietHoursEnd?: string | null;
  bandwidthLimitMbps: number | null;
  deferDuringUploads?: boolean;
  retainLast: number | null;
  retainDaily: number | null;
  retainWeekly: number | null;
  retainMonthly: number | null;
  retainYearly: number | null;
  autoPruneAfterBackup: boolean;
  priority?: number;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  repository: { id: string; name: string };
}

interface Snapshot {
  id: string;
  repositoryId: string;
  status: string;
  isLocked?: boolean;
  fileCount: number;
  rawBytes: string;
  dedupedBytes: string;
  compressedBytes: string;
  uploadedBytes: string;
  addedCount: number;
  modifiedCount: number;
  unchangedCount: number;
  deletedCount: number;
  reusableBytes?: string;
  filesDone?: number;
  filesTotal?: number;
  repoHasChunks?: boolean;
  repoBackupBytes?: string;
  durationMs?: number | null;
  canResume?: boolean;
  lastRunId?: string | null;
  lastRunStatus?: string | null;
  lastRunError?: string | null;
  createdAt: string;
  policy?: { id: string; name: string } | null;
  repository: { id: string; name: string };
}

interface BackupRunRow {
  id: string;
  kind: string;
  status: string;
  progress: number;
  error: string | null;
  stats: Record<string, unknown>;
  startedAt?: string | null;
  completedAt?: string | null;
  activeMs?: number | null;
  durationMs?: number | null;
  attemptCount?: number;
  maxAttempts?: number;
  nextAttemptAt?: string | null;
  createdAt: string;
  policy?: { id: string; name: string } | null;
  repository: { name: string };
}

interface PreviewResult {
  mediaMountWarning: boolean;
  warningReason: string | null;
  fileCount: number;
  dirCount: number;
  totalRawBytes: string;
  missingPaths: string[];
  truncated: boolean;
}

const DEFAULT_EXCLUDES = [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];

const statusPillClass = (status: string) => {
  if (status === "COMPLETE" || status === "COMPLETED" || status === "ACTIVE") return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400";
  if (status === "BUILDING" || status === "RUNNING" || status === "PENDING") return "bg-sky-500/12 text-sky-700 dark:text-sky-400";
  if (status === "DEGRADED" || status === "INCOMPLETE" || status === "PAUSED" || status === "DRAINING") return "bg-amber-500/15 text-amber-700 dark:text-amber-400";
  if (status === "FAILED" || status === "OFFLINE" || status === "CANCELLED") return "bg-rose-500/12 text-rose-700 dark:text-rose-400";
  return "bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]";
};

function minDrivesRequired(mode: Repo["redundancyMode"], parityShards: number): number {
  if (mode === "NONE") return 1;
  if (mode === "MIRROR_2X") return 2;
  if (mode === "XOR_PARITY") return 2;
  return 1 + Math.max(1, parityShards);
}

function fullStripeWidth(mode: Repo["redundancyMode"], dataShards: number, parityShards: number): number {
  if (mode === "NONE") return 1;
  if (mode === "MIRROR_2X") return 2;
  if (mode === "XOR_PARITY") return Math.max(2, dataShards) + 1;
  return Math.max(2, dataShards) + Math.max(1, parityShards);
}

function formatRedundancy(r: Pick<Repo, "redundancyMode" | "dataShards" | "parityShards">): string {
  if (r.redundancyMode === "REED_SOLOMON") return `RS ${r.dataShards}+${r.parityShards}`;
  if (r.redundancyMode === "XOR_PARITY") return `XOR ${r.dataShards}+1`;
  if (r.redundancyMode === "MIRROR_2X") return "Mirror 2×";
  return "None (1×)";
}

function formatRetention(p: Pick<Policy, "retainLast" | "retainDaily" | "retainWeekly" | "retainMonthly" | "retainYearly">): string {
  const parts: string[] = [];
  if ((p.retainLast ?? 0) > 0) parts.push(`last ${p.retainLast}`);
  const buckets: string[] = [];
  if ((p.retainDaily ?? 0) > 0) buckets.push(`${p.retainDaily}d`);
  if ((p.retainWeekly ?? 0) > 0) buckets.push(`${p.retainWeekly}w`);
  if ((p.retainMonthly ?? 0) > 0) buckets.push(`${p.retainMonthly}m`);
  if ((p.retainYearly ?? 0) > 0) buckets.push(`${p.retainYearly}y`);
  if (buckets.length > 0) parts.push(buckets.join("/"));
  return parts.length > 0 ? `Keep ${parts.join(" + ")}` : "Keep latest only";
}

const emptyPolicyForm = (repoId = "") => ({
  id: "" as string,
  repositoryId: repoId,
  name: "Weekly Library Backup",
  scopeMode: "FULL_LIBRARY" as "FULL_LIBRARY" | "SELECTED_FOLDERS",
  includePaths: [] as string[],
  manualPathsText: "",
  excludeText: DEFAULT_EXCLUDES.join("\n"),
  scheduleMode: "MANUAL" as "MANUAL" | "INTERVAL" | "CRON",
  intervalHours: 168,
  cronExpr: "0 3 * * 0",
  quietHoursStart: "",
  quietHoursEnd: "",
  bandwidthLimitMbps: "",
  deferDuringUploads: true,
  autoPruneAfterBackup: true,
  priority: 0,
  retainLast: 3,
  retainDaily: 7,
  retainWeekly: 4,
  retainMonthly: 6,
  retainYearly: 2,
  enabled: true,
});

export function BackupsDashboard() {
  const { setBreadcrumbs } = useNav();
  const [tab, setTab] = useState<"overview" | "map" | "repos" | "policies" | "snapshots" | "runs">("overview");
  const [health, setHealth] = useState<HealthSummary | null>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [runs, setRuns] = useState<BackupRunRow[]>([]);
  const [runsMeta, setRunsMeta] = useState<{ totalCount: number; finishedCount: number; maxHistory: number }>({
    totalCount: 0,
    finishedCount: 0,
    maxHistory: 100,
  });
  const [clearingRuns, setClearingRuns] = useState(false);
  const [driveAccounts, setDriveAccounts] = useState<DriveAccountOpt[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // New repo modal
  const [showRepoForm, setShowRepoForm] = useState(false);
  const [creatingRepo, setCreatingRepo] = useState(false);
  const [repoForm, setRepoForm] = useState({
    name: "Main Backup Vault",
    redundancyMode: "XOR_PARITY" as Repo["redundancyMode"],
    dataShards: 4,
    parityShards: 1,
    placementStrategy: "WEIGHTED_HEADROOM" as "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL",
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
  const [recoverySavedAck, setRecoverySavedAck] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

interface SnapshotImpact {
  otherLiveSnapshotsCount: number;
  otherBrowsableSnapshotsCount: number;
  files: {
    total: number;
    sharedSameVersion: number;
    differentVersion: number;
    differentVersionRawBytes: string;
    onlyInThisPath: number;
    onlyInThisRenamedElsewhere: number;
    onlyInThisUniqueContent: number;
    onlyInThisRawBytes: string;
    sampleAffected: { relativePath: string; size: string; kind: "only_in_snapshot" | "different_version" | "renamed_elsewhere" }[];
  };
  chunks: {
    total: number;
    shared: number;
    exclusive: number;
    exclusiveRawBytes: string;
    exclusiveCompressedBytes: string;
  };
  drive: {
    manifestCount: number;
    manifestBytes: string;
    reclaimablePacks: number;
    reclaimableStripes: number;
    reclaimablePackBytes: string;
    totalReclaimableNowBytes: string;
    deferredBytes: string;
    alreadyOrphanChunks: number;
    alreadyOrphanPacks: number;
    alreadyOrphanPackBytes: string;
  };
}

  // Snapshot delete modal with explicit Drive-cleanup option + Dry Run impact preview
  const [deleteSnapModal, setDeleteSnapModal] = useState<{
    snap: Snapshot;
    deleteDriveData: boolean;
    busy: boolean;
    impact: SnapshotImpact | null;
    impactLoading: boolean;
    impactError: string | null;
  } | null>(null);

  // Unified pool member Limits modal (replaces 3 chained prompts)
  const [limitsModal, setLimitsModal] = useState<{ repoId: string; member: PoolMember; keepFreeGb: string; maxPct: string; maxGb: string; busy: boolean } | null>(null);

  // Delete vault modal
  const [deleteRepoModal, setDeleteRepoModal] = useState<{ repo: Repo; deleteDriveFiles: boolean; busy: boolean } | null>(null);

  // Convert redundancy modal
  const [convertModal, setConvertModal] = useState<{ repo: Repo; targetMode: "NONE" | "XOR_PARITY" | "REED_SOLOMON" | "MIRROR_2X"; dataShards: number; parityShards: number; busy: boolean } | null>(null);

  // Pool / edit vault modal
  const [poolModalRepo, setPoolModalRepo] = useState<Repo | null>(null);
  const [addPoolIds, setAddPoolIds] = useState<string[]>([]);
  const [poolKeepFreeGb, setPoolKeepFreeGb] = useState("3");
  const [poolMaxGb, setPoolMaxGb] = useState("");
  const [poolMaxPct, setPoolMaxPct] = useState("75");
  const [vaultEditDraft, setVaultEditDraft] = useState({ name: "", description: "", compressionCodec: "zstd", placementStrategy: "WEIGHTED_HEADROOM" as "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL" });
  const [savingVaultEdit, setSavingVaultEdit] = useState(false);

  // Policy modal (create or edit)
  const [showPolicyForm, setShowPolicyForm] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyForm, setPolicyForm] = useState(emptyPolicyForm(""));
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [pgEstimate, setPgEstimate] = useState<{ fileCount: number; estimatedRawBytes: string; estimatedDeltaBytes: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  // Snapshot browser modal
  const [openSnap, setOpenSnap] = useState<Snapshot | null>(null);
  const [snapEntries, setSnapEntries] = useState<{ id: string; relativePath: string; name: string; type: string; size: string; changeKind: string }[]>([]);
  const [snapParent, setSnapParent] = useState("");
  const [snapRoots, setSnapRoots] = useState<string[]>([]);
  const [snapSearch, setSnapSearch] = useState("");
  const [snapChangeFilter, setSnapChangeFilter] = useState("");
  const [appliedSnapSearch, setAppliedSnapSearch] = useState("");
  const [appliedSnapFilter, setAppliedSnapFilter] = useState("");
  const [snapOffset, setSnapOffset] = useState(0);
  const [snapTotal, setSnapTotal] = useState(0);
  const [snapLoading, setSnapLoading] = useState(false);
  const snapAbortRef = useRef<AbortController | null>(null);

  // Restore options dialog (SSD default | Google Drive | This Device)
  const [restoreTarget, setRestoreTarget] = useState<{
    snap: Snapshot;
    relativePath: string;
    target: "SSD" | "GDRIVE" | "DEVICE";
    destDir: string;
    replaceExisting: boolean;
    driveAccountId: string;
    folderId: string;
    folderName: string;
    encrypt: boolean;
    passphrase: string;
    subfolderBytes: number | null;
  } | null>(null);
  const [pickRestoreDriveFolder, setPickRestoreDriveFolder] = useState(false);
  const [restoreSubmitting, setRestoreSubmitting] = useState(false);

  useEffect(() => {
    setBreadcrumbs([{ label: "Backups", href: "/backups" }]);
    const sp = new URLSearchParams(window.location.search);
    const t = sp.get("tab");
    if (t === "overview" || t === "map" || t === "repos" || t === "policies" || t === "snapshots" || t === "runs") {
      setTab(t);
    }
  }, [setBreadcrumbs]);

  const selectTab = (next: typeof tab) => {
    setTab(next);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url.toString());
  };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [hR, rR, pR, sR, rnR, daR] = await Promise.all([
        fetch("/api/backups/health", { cache: "no-store" }),
        fetch("/api/backups/repos", { cache: "no-store" }),
        fetch("/api/backups/policies", { cache: "no-store" }),
        fetch("/api/backups/snapshots", { cache: "no-store" }),
        fetch("/api/backups/runs", { cache: "no-store" }),
        fetch("/api/gdrive/accounts", { cache: "no-store" }),
      ]);
      if (!rR.ok || !hR.ok) {
        const failed = !hR.ok ? hR : rR;
        const errBody = await failed.json().catch(() => ({} as { error?: string }));
        const msg =
          typeof errBody?.error === "string" && errBody.error.trim()
            ? errBody.error
            : `Could not load LoomVault status (HTTP ${failed.status}). Please retry.`;
        setLoadError(msg);
        return;
      }
      const [h, r, p, s, rn, da] = await Promise.all([
        hR.json(),
        rR.json(),
        pR.ok ? pR.json() : { policies: [] },
        sR.ok ? sR.json() : { snapshots: [] },
        rnR.ok ? rnR.json() : { runs: [] },
        daR.ok ? daR.json() : { accounts: [] },
      ]);
      const warnings: string[] = [];
      if (!pR.ok) warnings.push("policies");
      if (!sR.ok) warnings.push("snapshots");
      if (!rnR.ok) warnings.push("runs");
      if (!daR.ok) warnings.push("Drive accounts");
      if (warnings.length > 0) {
        setLoadError(`Some sections could not be loaded: ${warnings.join(", ")}.`);
      }
      setHealth(h?.summary ?? null);
      setRepos(r.repos ?? []);
      setPolicies(p.policies ?? []);
      setSnapshots(s.snapshots ?? []);
      const nextRuns: BackupRunRow[] = rn.runs ?? [];
      setRuns(nextRuns);
      setRunsMeta({
        totalCount: typeof rn.totalCount === "number" ? rn.totalCount : nextRuns.length,
        finishedCount:
          typeof rn.finishedCount === "number"
            ? rn.finishedCount
            : nextRuns.filter((x) => x.status === "COMPLETED" || x.status === "FAILED" || x.status === "CANCELLED").length,
        maxHistory: typeof rn.maxHistory === "number" ? rn.maxHistory : 100,
      });
      setDriveAccounts(da.accounts ?? []);
      setPolicyForm((f) => (!f.repositoryId && r.repos?.length ? { ...f, repositoryId: r.repos[0].id } : f));
    } catch {
      setLoadError("Network error loading LoomVault backups.");
    } finally {
      setLoading(false);
    }
  }, []);

  useStorageStatusEvent(() => void load(), 250);

  useEffect(() => {
    void load();
    const onRefresh = () => void load();
    window.addEventListener("loom-refresh", onRefresh);
    return () => window.removeEventListener("loom-refresh", onRefresh);
  }, [load]);

  // Auto-refresh & live-tick elapsed duration while runs are active
  useEffect(() => {
    const active = runs.some((r) => r.status === "RUNNING" || r.status === "PENDING");
    if (!active) return;
    const t = setInterval(() => void load(), 4000);
    const tick = setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      clearInterval(t);
      clearInterval(tick);
    };
  }, [runs, load]);

  const minNeededForCreate = minDrivesRequired(repoForm.redundancyMode, repoForm.parityShards);
  const fullWidthForCreate = fullStripeWidth(repoForm.redundancyMode, repoForm.dataShards, repoForm.parityShards);
  const createCountOk = repoForm.driveAccountIds.length >= fullWidthForCreate;

  const createRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createCountOk) {
      toast.error(`Select at least ${fullWidthForCreate} connected Google Drive account(s) for ${repoForm.redundancyMode} (${repoForm.dataShards}+${repoForm.parityShards}).`);
      return;
    }
    setCreatingRepo(true);
    try {
      const res = await fetch("/api/backups/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...repoForm,
          maxBackupGb: repoForm.maxBackupGb ? Number(repoForm.maxBackupGb) : undefined,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Failed to create backup vault");
        return;
      }
      setShowRepoForm(false);
      if (d.recoveryKey) {
        setCopiedKey(false);
        setRecoverySavedAck(false);
        setRecoveryKeyModal(d.recoveryKey);
      }
      toast.success("Backup vault created");
      await load();
    } finally {
      setCreatingRepo(false);
    }
  };

  const confirmDeleteRepo = async () => {
    if (!deleteRepoModal) return;
    setDeleteRepoModal((m) => (m ? { ...m, busy: true } : null));
    try {
      const qs = deleteRepoModal.deleteDriveFiles ? "?deleteDriveFiles=1" : "";
      const res = await fetch(`/api/backups/repos/${encodeURIComponent(deleteRepoModal.repo.id)}${qs}`, { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not delete vault");
        setDeleteRepoModal((m) => (m ? { ...m, busy: false } : null));
        return;
      }
      toast.success(
        deleteRepoModal.deleteDriveFiles
          ? `Vault deleted (${d.driveFilesDeleted ?? 0} Drive folder(s) removed${d.driveCleanupErrors ? `, ${d.driveCleanupErrors} warning(s)` : ""})`
          : "Vault metadata deleted (Drive files untouched)"
      );
      setDeleteRepoModal(null);
      await load();
    } catch {
      toast.error("Network error deleting vault");
      setDeleteRepoModal((m) => (m ? { ...m, busy: false } : null));
    }
  };

  const submitConvertRedundancy = async () => {
    if (!convertModal) return;
    setConvertModal((m) => (m ? { ...m, busy: true } : null));
    try {
      const res = await fetch("/api/backups/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryId: convertModal.repo.id,
          kind: "CONVERT",
          targetRedundancyMode: convertModal.targetMode,
          targetDataShards: convertModal.dataShards,
          targetParityShards: convertModal.parityShards,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not start redundancy conversion");
        setConvertModal((m) => (m ? { ...m, busy: false } : null));
        return;
      }
      toast.success("Redundancy conversion queued");
      setConvertModal(null);
      setTab("runs");
      await load();
    } catch {
      toast.error("Network error starting conversion");
      setConvertModal((m) => (m ? { ...m, busy: false } : null));
    }
  };

  const openPoolModal = (r: Repo) => {
    setPoolModalRepo(r);
    setAddPoolIds([]);
    setPoolKeepFreeGb("3");
    setPoolMaxGb("");
    setPoolMaxPct("75");
    setVaultEditDraft({
      name: r.name,
      description: r.description ?? "",
      compressionCodec: r.compressionCodec,
      placementStrategy: r.placementStrategy ?? "WEIGHTED_HEADROOM",
    });
  };

  const saveVaultSettings = async () => {
    if (!poolModalRepo) return;
    setSavingVaultEdit(true);
    try {
      const res = await fetch(`/api/backups/repos/${encodeURIComponent(poolModalRepo.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(vaultEditDraft),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(d.error ?? "Could not update vault settings");
      else {
        toast.success("Vault settings updated");
        await load();
      }
    } finally {
      setSavingVaultEdit(false);
    }
  };

  const addPoolMembers = async () => {
    if (!poolModalRepo || addPoolIds.length === 0) return;
    const keepFreeNum = Number(poolKeepFreeGb);
    const pctNum = poolMaxPct.trim() === "" ? null : Number(poolMaxPct);
    const gbNum = poolMaxGb.trim() === "" ? null : Number(poolMaxGb);
    if (!Number.isFinite(keepFreeNum) || keepFreeNum < 0) return void toast.error("Keep free (GB) must be 0 or greater");
    if (pctNum !== null && (!Number.isFinite(pctNum) || pctNum < 1 || pctNum > 100)) return void toast.error("Max backup % must be 1–100");
    if (gbNum !== null && (!Number.isFinite(gbNum) || gbNum < 0)) return void toast.error("Max backup (GB) must be 0 or greater");
    const res = await fetch(`/api/backups/repos/${encodeURIComponent(poolModalRepo.id)}/pool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        driveAccountIds: addPoolIds,
        keepFreeGb: keepFreeNum,
        maxBackupGb: gbNum,
        maxBackupPercent: pctNum,
      }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Could not add drives");
    else {
      toast.success("Pool updated");
      setAddPoolIds([]);
      setPoolModalRepo(null);
      await load();
    }
  };

  const setPoolMemberState = async (repoId: string, driveAccountId: string, state: "ACTIVE" | "OFFLINE") => {
    const repo = repos.find((r) => r.id === repoId);
    if (state === "OFFLINE" && repo) {
      const otherActive = repo.poolMembers.filter((m) => m.state === "ACTIVE" && m.driveAccountId !== driveAccountId).length;
      const minNeed = repo.redundancyMode === "NONE" ? 1 : repo.redundancyMode === "MIRROR_2X" ? 2 : repo.redundancyMode === "XOR_PARITY" ? 2 : 1 + Math.max(1, repo.parityShards);
      if (otherActive < minNeed) {
        const ok = await dialogs.confirm({
          title: "Set Drive Offline below minimum?",
          message: `Only ${otherActive} Active Drive(s) will remain in "${repo.name}". ${repo.redundancyMode} needs at least ${minNeed} Active Drive(s) for new backups (existing packs remain readable for restores). Continue?`,
          confirmLabel: "Set Offline",
        });
        if (!ok) return;
      }
    }
    const res = await fetch(`/api/backups/repos/${encodeURIComponent(repoId)}/pool`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ driveAccountId, state }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Failed to update Drive state");
    else {
      if (d.warning) toast.info(d.warning);
      else toast.success(`Drive marked ${state}`);
      await load();
    }
  };

  const removePoolMember = async (repoId: string, driveAccountId: string, label: string) => {
    const ok = await dialogs.confirm({
      title: `Remove "${label}" from pool?`,
      message: "Allowed only when this Drive holds 0 backup packs. Run Drain first if packs remain.",
      confirmLabel: "Remove",
    });
    if (!ok) return;
    const res = await fetch(`/api/backups/repos/${encodeURIComponent(repoId)}/pool`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ driveAccountId }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Cannot remove member");
    else {
      if (d.manifestWarning) toast.info(d.manifestWarning);
      else toast.success(`Removed "${label}"`);
      setPoolModalRepo(null);
      await load();
    }
  };

  const updateMemberReserve = (repoId: string, m: PoolMember) => {
    setLimitsModal({
      repoId,
      member: m,
      keepFreeGb: String(Math.round((Number(m.keepFreeBytes) / 1024 ** 3) * 10) / 10),
      maxPct: m.maxBackupPercent !== null ? String(m.maxBackupPercent) : "",
      maxGb: m.maxBackupBytes ? String(Math.round((Number(m.maxBackupBytes) / 1024 ** 3) * 10) / 10) : "",
      busy: false,
    });
  };

  const saveMemberLimits = async () => {
    if (!limitsModal) return;
    const gbNum = Number(limitsModal.keepFreeGb.trim());
    if (!Number.isFinite(gbNum) || gbNum < 0) return void toast.error("Reserve GB must be 0 or greater");
    const pctNum = limitsModal.maxPct.trim() === "" ? null : Number(limitsModal.maxPct.trim());
    if (pctNum !== null && (!Number.isFinite(pctNum) || pctNum < 1 || pctNum > 100)) return void toast.error("Max backup % must be 1–100");
    const capGbNum = limitsModal.maxGb.trim() === "" ? null : Number(limitsModal.maxGb.trim());
    if (capGbNum !== null && (!Number.isFinite(capGbNum) || capGbNum < 0)) return void toast.error("Max backup GB must be 0 or greater");
    setLimitsModal((l) => (l ? { ...l, busy: true } : null));
    try {
      const res = await fetch(`/api/backups/repos/${encodeURIComponent(limitsModal.repoId)}/pool`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          driveAccountId: limitsModal.member.driveAccountId,
          keepFreeGb: gbNum,
          maxBackupPercent: pctNum,
          maxBackupGb: capGbNum,
        }),
      });
      if (res.ok) {
        toast.success("Reserve limits updated");
        setLimitsModal(null);
        await load();
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Failed to update reserve");
        setLimitsModal((l) => (l ? { ...l, busy: false } : null));
      }
    } catch {
      toast.error("Network error updating limits");
      setLimitsModal((l) => (l ? { ...l, busy: false } : null));
    }
  };

  const resolvedIncludePaths = () => {
    const manual = policyForm.manualPathsText.split("\n").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
    return [...new Set([...policyForm.includePaths, ...manual])];
  };

  const addPickedFolder = async () => {
    const picked = await pickFolder({ title: "Select folder to back up", confirmLabel: "Use" });
    if (picked === null) return;
    const clean = picked.replace(/^\/+|\/+$/g, "");
    if (!clean) {
      setPolicyForm((f) => ({ ...f, scopeMode: "FULL_LIBRARY" }));
      toast.success("Selected entire local library");
      return;
    }
    setPolicyForm((f) => ({
      ...f,
      scopeMode: "SELECTED_FOLDERS",
      includePaths: [...new Set([...f.includePaths, clean])],
    }));
    setPreview(null);
  };

  const runDryRunPreview = async () => {
    setPreviewing(true);
    setPreview(null);
    try {
      const res = await fetch("/api/backups/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scopeMode: policyForm.scopeMode,
          includePaths: resolvedIncludePaths(),
          excludePatterns: policyForm.excludeText.split("\n").map((s) => s.trim()).filter(Boolean),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Preview failed");
      setPreview(d);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setPreviewing(false);
    }
  };

  const savePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const includes = resolvedIncludePaths();
    if (policyForm.scopeMode === "SELECTED_FOLDERS" && includes.length === 0) {
      toast.error("Select or enter at least one folder path");
      return;
    }
    const prio = Number(policyForm.priority);
    if (!Number.isFinite(prio) || prio < -10 || prio > 100) {
      toast.error("Priority must be between -10 and 100");
      return;
    }
    setSavingPolicy(true);
    try {
      const payload = {
        repositoryId: policyForm.repositoryId || repos[0]?.id,
        name: policyForm.name,
        scopeMode: policyForm.scopeMode,
        includePaths: includes,
        excludePatterns: policyForm.excludeText.split("\n").map((s) => s.trim()).filter(Boolean),
        scheduleMode: policyForm.scheduleMode,
        intervalHours: Number(policyForm.intervalHours),
        cronExpr: policyForm.cronExpr,
        quietHoursStart: policyForm.quietHoursStart.trim() || null,
        quietHoursEnd: policyForm.quietHoursEnd.trim() || null,
        bandwidthLimitMbps: policyForm.bandwidthLimitMbps ? Number(policyForm.bandwidthLimitMbps) : null,
        deferDuringUploads: policyForm.deferDuringUploads,
        autoPruneAfterBackup: policyForm.autoPruneAfterBackup,
        priority: Math.round(prio),
        retainLast: Number(policyForm.retainLast),
        retainDaily: Number(policyForm.retainDaily),
        retainWeekly: Number(policyForm.retainWeekly),
        retainMonthly: Number(policyForm.retainMonthly),
        retainYearly: Number(policyForm.retainYearly),
        enabled: policyForm.enabled,
      };
      const isEdit = Boolean(policyForm.id);
      const res = await fetch(isEdit ? `/api/backups/policies/${encodeURIComponent(policyForm.id)}` : "/api/backups/policies", {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(d.error ?? "Could not save policy");
      else {
        setShowPolicyForm(false);
        setPreview(null);
        setPgEstimate(null);
        await load();
        if (isEdit) {
          toast.success("Backup policy updated");
        } else if (d?.policy?.id) {
          const schedNote =
            payload.scheduleMode === "INTERVAL"
              ? ` (scheduled every ${payload.intervalHours} hour${payload.intervalHours === 1 ? "" : "s"})`
              : payload.scheduleMode === "CRON"
                ? ` (scheduled via cron: ${payload.cronExpr})`
                : " (manual schedule)";
          const startNow = await dialogs.confirm({
            title: `Start first backup for "${d.policy.name}"?`,
            message: `Policy "${d.policy.name}" was created${schedNote}. Would you like to initialize the first backup right now, or run it later manually from the Policies tab?`,
            confirmLabel: "Start backup now",
            cancelLabel: "Later",
          });
          if (startNow) {
            await runPolicyNow({ id: d.policy.id, name: d.policy.name } as Policy);
          } else {
            toast.success("Backup policy created — run it anytime from Policies.");
          }
        } else {
          toast.success("Backup policy created");
        }
      }
    } finally {
      setSavingPolicy(false);
    }
  };

  const editPolicy = (p: Policy) => {
    setPolicyForm({
      id: p.id,
      repositoryId: p.repositoryId,
      name: p.name,
      scopeMode: p.scopeMode,
      includePaths: Array.isArray(p.includePaths) ? p.includePaths : [],
      manualPathsText: "",
      excludeText: (Array.isArray(p.excludePatterns) && p.excludePatterns.length ? p.excludePatterns : DEFAULT_EXCLUDES).join("\n"),
      scheduleMode: p.scheduleMode,
      intervalHours: p.intervalHours ?? 168,
      cronExpr: p.cronExpr ?? "0 3 * * 0",
      quietHoursStart: p.quietHoursStart ?? "",
      quietHoursEnd: p.quietHoursEnd ?? "",
      bandwidthLimitMbps: p.bandwidthLimitMbps ? String(p.bandwidthLimitMbps) : "",
      deferDuringUploads: p.deferDuringUploads !== false,
      autoPruneAfterBackup: p.autoPruneAfterBackup !== false,
      priority: p.priority ?? 0,
      retainLast: p.retainLast ?? 3,
      retainDaily: p.retainDaily ?? 7,
      retainWeekly: p.retainWeekly ?? 4,
      retainMonthly: p.retainMonthly ?? 6,
      retainYearly: p.retainYearly ?? 2,
      enabled: p.enabled,
    });
    setPreview(null);
    setPgEstimate(null);
    setShowPolicyForm(true);
    fetch(`/api/backups/preview?policyId=${encodeURIComponent(p.id)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) setPgEstimate({ fileCount: d.fileCount, estimatedRawBytes: d.estimatedRawBytes, estimatedDeltaBytes: d.estimatedDeltaBytes });
      })
      .catch(() => {});
  };

  const deletePolicy = async (p: Policy) => {
    const ok = await dialogs.confirm({
      title: `Delete policy "${p.name}"?`,
      message: "Existing snapshots remain intact in your Vault.",
      confirmLabel: "Delete Policy",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/backups/policies/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    if (res.ok) {
      toast.success("Policy deleted");
      await load();
    } else toast.error("Failed to delete policy");
  };

  const togglePolicyEnabled = async (p: Policy) => {
    const res = await fetch(`/api/backups/policies/${encodeURIComponent(p.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !p.enabled }),
    });
    if (res.ok) await load();
    else toast.error("Could not update policy");
  };

  const runPolicyNow = async (p: Policy, resumeSnapshotId?: string) => {
    try {
      const res = await fetch(`/api/backups/policies/${encodeURIComponent(p.id)}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(resumeSnapshotId ? { resumeSnapshotId } : {}),
      });
      if (res.ok) {
        toast.success(
          resumeSnapshotId
            ? `Resuming "${p.name}" from checkpoint — track progress in Runs.`
            : `Backup queued for "${p.name}" — if nothing changed, Loom will skip creating a snapshot and notify you.`
        );
        selectTab("runs");
        await load();
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Failed to queue backup");
      }
    } catch {
      toast.error("Network error queueing backup");
    }
  };

  const resumeSnapshot = async (s: Snapshot) => {
    const pol = s.policy ? policies.find((p) => p.id === s.policy!.id) : undefined;
    if (!pol) {
      toast.error("No linked policy found to resume this snapshot.");
      return;
    }
    await runPolicyNow(pol, s.id);
  };

  const runMaintenance = async (repositoryId: string, kind: "VERIFY" | "SCRUB" | "REPAIR" | "GC" | "DRAIN", driveAccountId?: string) => {
    const repo = repos.find((r) => r.id === repositoryId);
    if (kind === "DRAIN" && repo && repo.redundancyMode !== "NONE") {
      const activeOthers = repo.poolMembers.filter((m) => m.state === "ACTIVE" && m.driveAccountId !== driveAccountId).length;
      const needed = minDrivesRequired(repo.redundancyMode, repo.parityShards);
      if (activeOthers < needed) {
        const goConvert = await dialogs.confirm({
          title: "Not enough spare Google Drives to Drain",
          message: `This vault uses ${repo.redundancyMode} (needs ${needed} distinct active Drive(s)), and only ${activeOthers} other active Drive(s) exist.\n\nEither add another Drive to the pool first, OR downgrade redundancy to None (1×) so packs can move safely to the remaining Drive(s). Open Redundancy Converter now?`,
          confirmLabel: "Convert Redundancy…",
        });
        if (goConvert) {
          setConvertModal({ repo, targetMode: "NONE", dataShards: 1, parityShards: 0, busy: false });
        }
        return;
      }
    }
    const res = await fetch("/api/backups/maintenance", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryId, kind, driveAccountId, applyRetention: kind === "GC" }),
    });
    if (res.ok) {
      toast.success(`${kind} job queued`);
      setTab("runs");
      await load();
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? `${kind} failed`);
    }
  };

  const controlRun = async (id: string, action: "pause" | "resume" | "cancel" | "retry") => {
    const res = await fetch(`/api/backups/runs/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? `Could not ${action} run`);
    } else if (action === "retry") {
      toast.success("Run queued to retry");
    } else if (action === "cancel") {
      toast.info("Cancel requested — stopping at the next safe checkpoint");
    }
    await load();
  };

  const clearFinishedRuns = async () => {
    const finishedCount =
      runsMeta.finishedCount ||
      runs.filter((x) => x.status === "COMPLETED" || x.status === "FAILED" || x.status === "CANCELLED").length;
    if (finishedCount === 0) return;
    const ok = await dialogs.confirm({
      title: `Clear ${finishedCount} finished run log${finishedCount === 1 ? "" : "s"}?`,
      message:
        "Removes completed, failed, and cancelled run logs from this list. Active or paused runs, snapshots, and Google Drive backups are untouched. Last error notes shown on partial snapshots will also be cleared.",
      confirmLabel: "Clear finished",
      danger: true,
    });
    if (!ok) return;
    setClearingRuns(true);
    try {
      const res = await fetch("/api/backups/runs", { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not clear finished runs");
      } else {
        toast.success(`Cleared ${Number(d.deletedCount ?? finishedCount)} finished run log${Number(d.deletedCount ?? finishedCount) === 1 ? "" : "s"}`);
      }
      await load();
    } catch {
      toast.error("Network error clearing runs");
    } finally {
      setClearingRuns(false);
    }
  };

  const deleteSingleRun = async (id: string) => {
    try {
      const res = await fetch(`/api/backups/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not remove run log");
      } else {
        toast.success("Run log removed");
        await load();
      }
    } catch {
      toast.error("Network error removing run log");
    }
  };

  const toggleLockSnapshot = async (s: Snapshot) => {
    const res = await fetch(`/api/backups/snapshots/${encodeURIComponent(s.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isLocked: !s.isLocked }),
    });
    if (res.ok) {
      toast.success(!s.isLocked ? "Snapshot locked (protected from auto-prune)" : "Snapshot unlocked");
      await load();
    } else toast.error("Failed to update snapshot lock");
  };

  const openDeleteSnapshotModal = (s: Snapshot) => {
    const defaultDeleteDrive = s.status === "COMPLETE" || s.status === "DEGRADED";
    setDeleteSnapModal({
      snap: s,
      deleteDriveData: defaultDeleteDrive,
      busy: false,
      impact: null,
      impactLoading: false,
      impactError: null,
    });
  };

  const runSnapshotDeleteDryRun = async () => {
    if (!deleteSnapModal) return;
    const snapId = deleteSnapModal.snap.id;
    setDeleteSnapModal((m) => (m && m.snap.id === snapId ? { ...m, impactLoading: true, impactError: null } : m));
    try {
      const res = await fetch(`/api/backups/snapshots/${encodeURIComponent(snapId)}/impact`, { cache: "no-store" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDeleteSnapModal((m) =>
          m && m.snap.id === snapId ? { ...m, impactLoading: false, impactError: d.error ?? "Dry run failed" } : m
        );
        return;
      }
      setDeleteSnapModal((m) => (m && m.snap.id === snapId ? { ...m, impactLoading: false, impact: d as SnapshotImpact } : m));
    } catch {
      setDeleteSnapModal((m) =>
        m && m.snap.id === snapId ? { ...m, impactLoading: false, impactError: "Network error running dry run" } : m
      );
    }
  };

  const confirmDeleteSnapshot = async () => {
    if (!deleteSnapModal) return;
    const { snap, deleteDriveData } = deleteSnapModal;
    setDeleteSnapModal((m) => (m ? { ...m, busy: true } : null));
    try {
      const res = await fetch(`/api/backups/snapshots/${encodeURIComponent(snap.id)}?gc=${deleteDriveData ? "1" : "0"}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deleteDriveData }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Could not delete snapshot");
        setDeleteSnapModal((m) => (m ? { ...m, busy: false } : null));
        return;
      }
      setDeleteSnapModal(null);
      if (d.gcQueued) {
        toast.success(
          d.gcWaitingBehindActive
            ? "Snapshot deleted — Drive cleanup queued (starts after active job finishes)."
            : "Snapshot deleted — Drive cleanup started in the background.",
          { action: { label: "View Runs", onClick: () => selectTab("runs") } }
        );
      } else {
        toast.success("Snapshot deleted — Drive data kept for deduplication/resume.");
      }
      await load();
    } catch {
      toast.error("Network error deleting snapshot");
      setDeleteSnapModal((m) => (m ? { ...m, busy: false } : null));
    }
  };

  const showImpact = async (repoId: string, accountId: string, label: string) => {
    const res = await fetch(`/api/backups/repos/${encodeURIComponent(repoId)}/impact?accountId=${encodeURIComponent(accountId)}`);
    if (!res.ok) {
      toast.error("Could not calculate loss impact");
      return;
    }
    const d = await res.json();
    await dialogs.confirm({
      title: `Loss Impact if "${label}" vanished`,
      message: `Packs on account: ${d.totalPacks} (${formatBytes(Number(d.totalBytes))})\nRecoverable via mirror/parity: ${d.degradedOnlyPacks}\nUnrecoverable packs: ${d.unrecoverablePacks}\nAffected files in latest snapshot: ${d.affectedFileCount}`,
      confirmLabel: "Got it",
    });
  };

  const loadSnapshotEntries = async (snap: Snapshot, parentPath: string, q: string, changeKind: string, offset: number) => {
    snapAbortRef.current?.abort();
    const ctrl = new AbortController();
    snapAbortRef.current = ctrl;
    setSnapLoading(true);
    try {
      const qs = new URLSearchParams({ parentPath, offset: String(offset), limit: "150" });
      if (q.trim()) qs.set("q", q.trim());
      if (changeKind) qs.set("changeKind", changeKind);
      const res = await fetch(`/api/backups/snapshots/${encodeURIComponent(snap.id)}/files?${qs.toString()}`, { signal: ctrl.signal });
      if (!res.ok) {
        toast.error("Could not load snapshot entries");
        return;
      }
      const d = await res.json();
      setSnapEntries(d.entries ?? []);
      setSnapTotal(Number(d.total ?? (d.entries?.length ?? 0)));
      setSnapParent(typeof d.parentPath === "string" ? d.parentPath : parentPath);
      if (Array.isArray(d.rootPaths)) setSnapRoots(d.rootPaths);
      setSnapOffset(offset);
      setAppliedSnapSearch(q);
      setAppliedSnapFilter(changeKind);
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") toast.error("Network error loading snapshot entries");
    } finally {
      if (snapAbortRef.current === ctrl) setSnapLoading(false);
    }
  };

  const browseSnapshot = (snap: Snapshot) => {
    setOpenSnap(snap);
    setSnapSearch("");
    setSnapChangeFilter("");
    setAppliedSnapSearch("");
    setAppliedSnapFilter("");
    setSnapRoots([]);
    void loadSnapshotEntries(snap, "", "", "", 0);
  };

  const openRestoreModal = (snap: Snapshot, relativePath = "", knownSizeBytes: number | null = null) => {
    const firstConnected = driveAccounts.find((a) => a.status === "CONNECTED");
    setRestoreTarget({
      snap,
      relativePath,
      target: "SSD",
      destDir: "",
      replaceExisting: true,
      driveAccountId: firstConnected?.id ?? "",
      folderId: "root",
      folderName: "My Drive",
      encrypt: false,
      passphrase: "",
      subfolderBytes: knownSizeBytes,
    });
  };

  const submitRestore = async () => {
    if (!restoreTarget) return;
    const { snap, relativePath, target, destDir, replaceExisting, driveAccountId, folderId, encrypt, passphrase } = restoreTarget;

    if (target === "DEVICE") {
      // Preflight via JSON `?check=1` so errors never wipe the SPA inside a hidden form POST!
      setRestoreSubmitting(true);
      try {
        const checkRes = await fetch(`/api/backups/snapshots/${encodeURIComponent(snap.id)}/download?check=1`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ relativePath, passphrase: passphrase || undefined }),
        });
        const checkData = await checkRes.json().catch(() => ({}));
        if (!checkRes.ok) {
          toast.error(checkData.error ?? "Cannot prepare download");
          return;
        }
        const totalBytes = Number(checkData.totalBytes ?? 0);
        if (totalBytes > 2 * 1024 ** 3) {
          const ok = await dialogs.confirm({
            title: "Large browser download",
            message: `This download is ${formatBytes(totalBytes)}. Browser downloads stop if your tab closes or connection drops — continue anyway?`,
            confirmLabel: "Download",
          });
          if (!ok) return;
        }
      } catch {
        toast.error("Network error checking backup download");
        return;
      } finally {
        setRestoreSubmitting(false);
      }

      const tid = toast.loading("Preparing decrypted backup download…");
      setTimeout(() => toast.dismiss(tid), 6000);
      const form = document.createElement("form");
      form.method = "POST";
      form.action = `/api/backups/snapshots/${encodeURIComponent(snap.id)}/download`;
      form.style.display = "none";
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "payload";
      input.value = JSON.stringify({ relativePath, passphrase: passphrase || undefined });
      form.appendChild(input);
      document.body.appendChild(form);
      form.submit();
      setTimeout(() => form.remove(), 2000);
      setRestoreTarget(null);
      return;
    }

    setRestoreSubmitting(true);
    try {
      const res = await fetch("/api/backups/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          target === "GDRIVE"
            ? {
                snapshotId: snap.id,
                relativePath,
                target: "GDRIVE",
                driveAccountId,
                folderId,
                encrypt,
                passphrase: passphrase || undefined,
              }
            : {
                snapshotId: snap.id,
                relativePath,
                target: "SSD",
                destDir: destDir.trim() || undefined,
                replaceExisting,
                passphrase: passphrase || undefined,
              }
        ),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Failed to queue restore");
        return;
      }
      if (d.warning) toast.info(d.warning);
      toast.success(
        target === "GDRIVE"
          ? "Restore to Google Drive queued — track progress in Runs."
          : "Restore job queued — files are indexed automatically when finished."
      );
      setRestoreTarget(null);
      setOpenSnap(null);
      setTab("runs");
      await load();
    } finally {
      setRestoreSubmitting(false);
    }
  };

  const copyRecoveryKey = async () => {
    if (!recoveryKeyModal) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(recoveryKeyModal);
      } else {
        const ta = document.createElement("textarea");
        ta.value = recoveryKeyModal;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      toast.error("Please select and copy the key manually.");
    }
  };

  if (loading) {
    return <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>;
  }

  const totalLim = Number(health?.totalLimitBytes ?? 0);
  const pct = (v?: string) => (totalLim > 0 ? Math.min(100, (Number(v ?? 0) / totalLim) * 100) : 0);

  const manualRefresh = async () => {
    setRefreshing(true);
    const t0 = Date.now();
    try {
      await load();
    } finally {
      const remain = Math.max(0, 350 - (Date.now() - t0));
      if (remain > 0) await new Promise((r) => setTimeout(r, remain));
      setRefreshing(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 space-y-6 pb-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <ArchiveRestore size={22} className="text-[hsl(var(--primary))]" /> LoomVault Backups
          </h1>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            FastCDC deduplicated, zstd-compressed, AES-256-GCM encrypted backups pooled across your Google Drives.{" "}
            <Link href="/drive" className="text-[hsl(var(--primary))] hover:underline">Google Drive</Link> ·{" "}
            <Link href="/settings?tab=gdrive" className="text-[hsl(var(--primary))] hover:underline">Drive Settings</Link> ·{" "}
            <Link href="/settings?tab=storage" className="text-[hsl(var(--primary))] hover:underline">Storage Safety</Link>
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <HelpTriggerButton guideId="backups" label="Backups help" className="sm:hidden" />
          <button
            onClick={() => void manualRefresh()}
            disabled={refreshing}
            className="p-2 rounded-lg border hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            title="Refresh"
            aria-label="Refresh"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
          </button>
          <button
            onClick={() => {
              if (driveAccounts.length === 0) {
                toast.info("Connect at least one Google Drive account first.");
              }
              setShowRepoForm(true);
            }}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90"
          >
            <Plus size={14} /> New Backup Vault
          </button>
        </div>
      </div>

      {loadError && (
        <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl p-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button onClick={() => void load()} className="px-2.5 py-1 rounded border border-rose-500/30 hover:bg-rose-500/10">Retry</button>
        </div>
      )}

      {health?.isIdleParked ? (
        <div className="bg-sky-500/10 border border-sky-500/25 rounded-xl p-4 text-xs text-sky-800 dark:text-sky-300 flex items-start gap-2.5">
          <Moon size={16} className="shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">SSD is in power-save sleep (idle auto-park)</p>
            <p>The drive wakes automatically when a backup runs or when someone opens a file. Click <strong>Unmount SSD</strong> in Storage settings before physically unplugging it.</p>
            <Link href="/settings?tab=storage" className="inline-flex items-center gap-1 underline font-medium">Open Storage Safety →</Link>
          </div>
        </div>
      ) : health?.mediaMountWarning ? (
        <div className="bg-rose-500/12 border border-rose-500/30 rounded-xl p-4 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2.5">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">Backups paused — media drive looks unmounted or empty</p>
            <p>{health.warningReason}</p>
            <Link href="/settings?tab=storage" className="inline-flex items-center gap-1 underline font-medium">Open Storage Safety →</Link>
          </div>
        </div>
      ) : null}

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b overflow-x-auto no-scrollbar">
        {([
          ["overview", "Pool Health"],
          ["map", "Backup Map"],
          ["repos", `Vaults (${repos.length})`],
          ["policies", `Policies (${policies.length})`],
          ["snapshots", `Snapshots (${snapshots.length})`],
          ["runs", `Runs (${runs.length})`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            onClick={() => selectTab(id)}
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
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4 min-w-0">
              <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">Pooled Drives</p>
              <p className="text-lg sm:text-2xl font-semibold mt-1 tabular-nums">{health.pooledAccounts} <span className="text-xs font-normal text-[hsl(var(--muted-foreground))]">/ {health.connectedAccounts}</span></p>
            </div>
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4 min-w-0">
              <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">Backup Available</p>
              <p className="text-lg sm:text-2xl font-semibold mt-1 text-emerald-600 dark:text-emerald-400 tabular-nums">{formatBytes(Number(health.totalAvailableBackupBytes))}</p>
            </div>
            <div className="bg-[hsl(var(--card))] border rounded-xl p-4 min-w-0">
              <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">Stored Backups</p>
              <p className="text-lg sm:text-2xl font-semibold mt-1 tabular-nums">{formatBytes(Number(health.totalBackupUsedBytes))}</p>
              <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-0.5 truncate">Includes redundancy &amp; manifests</p>
            </div>
            <button type="button" onClick={() => selectTab("snapshots")} className="bg-[hsl(var(--card))] border rounded-xl p-4 min-w-0 text-left hover:border-[hsl(var(--primary)/0.4)] transition-colors">
              <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">Snapshots</p>
              <p className="text-lg sm:text-2xl font-semibold mt-1 tabular-nums">{health.snapshotCount}</p>
              {(Number(health.incompleteSnapshotCount ?? 0) > 0 || Number(health.failedSnapshotCount ?? 0) > 0) && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-0.5 truncate">
                  {[
                    health.incompleteSnapshotCount ? `${health.incompleteSnapshotCount} incomplete` : "",
                    health.failedSnapshotCount ? `${health.failedSnapshotCount} failed` : "",
                  ].filter(Boolean).join(" · ")}
                </p>
              )}
            </button>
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
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-slate-400" /> Personal Drive/Gmail ({formatBytes(Number(health.totalUsedOtherBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-[hsl(var(--primary))]" /> Loom Backups ({formatBytes(Number(health.totalBackupUsedBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-amber-400" /> Protected Gmail Reserve ({formatBytes(Number(health.totalReservedBytes))})</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Available Budget ({formatBytes(Number(health.totalAvailableBackupBytes))})</span>
              </div>
            </div>
          )}

          {repos.length === 0 && (
            <div className="border rounded-2xl p-6 bg-[hsl(var(--card))] text-xs space-y-2">
              <p className="font-semibold text-sm">How LoomVault Backups Work (3 steps)</p>
              <ol className="list-decimal list-inside space-y-1 text-[hsl(var(--muted-foreground))]">
                <li>Connect one or more Google accounts under <Link href="/drive" className="text-[hsl(var(--primary))] hover:underline">Google Drive</Link>.</li>
                <li>Create a <strong>Vault</strong> (chooses encryption, redundancy, and Gmail free-space reserves).</li>
                <li>Create a <strong>Policy</strong> (picks which folders to back up, schedule, and auto-prune retention) and click <strong>Back up now</strong>.</li>
              </ol>
            </div>
          )}

          {(health.needsReauthCount > 0 || health.inactivityRiskCount > 0 || health.degradedStripes > 0 || health.unrecoverableStripes > 0) && (
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 space-y-1 text-xs">
              <p className="font-semibold flex items-center gap-1.5 text-amber-700 dark:text-amber-400"><AlertTriangle size={14} /> Attention needed</p>
              {health.needsReauthCount > 0 && <p>{health.needsReauthCount} Google Drive account(s) need reconnection in <Link href="/settings?tab=gdrive" className="underline">Drive Settings</Link>.</p>}
              {health.inactivityRiskCount > 0 && <p>{health.inactivityRiskCount} account(s) are approaching Google&apos;s 6-month token inactivity limit.</p>}
              {health.degradedStripes > 0 && <p>{health.degradedStripes} stripe(s) are degraded — run <strong>Repair</strong> from the Vaults tab.</p>}
              {health.unrecoverableStripes > 0 && <p className="text-rose-600">{health.unrecoverableStripes} stripe(s) are unrecoverable.</p>}
            </div>
          )}
        </div>
      )}

      {/* BACKUP MAP */}
      {tab === "map" && (
        <BackupMap
          onJumpTab={(t) => setTab(t)}
          onProtectFolder={(folderPath) => {
            if (repos.length === 0) {
              toast.info("Create a Backup Vault first before adding a folder policy.");
              setShowRepoForm(true);
              return;
            }
            const base = emptyPolicyForm(repos[0].id);
            setPolicyForm({
              ...base,
              name: folderPath ? `Backup ${folderPath.split("/").pop()}` : "Full Library Backup",
              scopeMode: folderPath ? "SELECTED_FOLDERS" : "FULL_LIBRARY",
              includePaths: folderPath ? [folderPath] : [],
            });
            setPreview(null);
            setPgEstimate(null);
            setShowPolicyForm(true);
          }}
        />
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
                    <h3 className="font-semibold text-sm flex flex-wrap items-center gap-2">
                      {r.name}
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))] inline-flex items-center gap-1" title="Locked after creation so existing packs stay readable. Use Convert to change redundancy.">
                        <Lock size={9} />
                        {r.redundancyMode === "REED_SOLOMON" ? `RS ${r.dataShards}+${r.parityShards}` : r.redundancyMode === "XOR_PARITY" ? `XOR ${r.dataShards}+1` : r.redundancyMode === "MIRROR_2X" ? "Mirror 2×" : "None (1×)"}
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))]">{r.compressionCodec}</span>
                      {r.encryptionEnabled && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1" title="Encryption mode is immutable after creation">
                          <Lock size={9} /> AES-256-GCM{r.encryptionKeyMode === "PASSPHRASE_ONLY" ? " (Passphrase)" : ""}
                        </span>
                      )}
                    </h3>
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      {r.poolMembers.length} pooled drives · {r._count.packs} packs ·{" "}
                      {r.healthySnapshotCount !== undefined && r.healthySnapshotCount !== r._count.snapshots
                        ? `${r.healthySnapshotCount} healthy / ${r._count.snapshots} total snapshots`
                        : `${r._count.snapshots} snapshots`}{" "}
                      · {r._count.policies} polic{r._count.policies === 1 ? "y" : "ies"}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button onClick={() => openPoolModal(r)} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><Settings2 size={12} /> Manage Pool</button>
                    <button onClick={() => setConvertModal({ repo: r, targetMode: r.redundancyMode === "NONE" ? "MIRROR_2X" : "NONE", dataShards: r.redundancyMode === "NONE" ? 1 : r.dataShards, parityShards: r.parityShards, busy: false })} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><ArrowRightLeft size={12} /> Convert</button>
                    <button onClick={() => void runMaintenance(r.id, "VERIFY")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><ShieldCheck size={12} /> Verify</button>
                    <button onClick={() => void runMaintenance(r.id, "SCRUB")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))]">Deep Scrub</button>
                    <button onClick={() => void runMaintenance(r.id, "REPAIR")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><Wrench size={12} /> Repair</button>
                    <button onClick={() => void runMaintenance(r.id, "GC")} className="px-2.5 py-1.5 text-xs border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1"><Trash2 size={12} /> Prune &amp; GC</button>
                    <button onClick={() => setDeleteRepoModal({ repo: r, deleteDriveFiles: false, busy: false })} className="p-1.5 text-rose-500 border border-rose-500/20 rounded-lg hover:bg-rose-500/10" title="Delete vault"><Trash2 size={12} /></button>
                  </div>
                </div>
                <div className="divide-y border rounded-xl overflow-hidden">
                  {r.poolMembers.map((m) => (
                    <div key={m.id} className="px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <DriveAvatar accountId={m.driveAccount.id} label={m.driveAccount.label} color={m.driveAccount.color} avatarUrl={m.driveAccount.avatarUrl} size="md" />
                        <div className="min-w-0">
                          <p className="font-medium truncate flex items-center gap-1.5 flex-wrap">
                            <span>{m.driveAccount.label}</span>
                            <span className={cn("text-[10px] px-1.5 py-0.5 rounded-full", statusPillClass(m.state))}>{m.state}</span>
                            <span className="font-normal text-[hsl(var(--muted-foreground))] truncate">{m.driveAccount.email}</span>
                          </p>
                          <p className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                            Backup used: {formatBytes(Number(m.usedByBackupBytes))} · Reserve free: {formatBytes(Number(m.keepFreeBytes))}
                            {m.maxBackupPercent ? ` · Max ${m.maxBackupPercent}%` : ""}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        {m.state === "DRAINING" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300" title="Managed automatically while Drain runs — returns to Active or Offline afterwards">
                            <Loader2 size={10} className="animate-spin" /> Draining (auto)
                          </span>
                        ) : (
                          <select
                            value={m.state}
                            onChange={(e) => void setPoolMemberState(r.id, m.driveAccountId, e.target.value as "ACTIVE" | "OFFLINE")}
                            className="px-1.5 py-1 text-[11px] rounded border bg-[hsl(var(--accent))]"
                            aria-label="Member state"
                            title="Active accepts new backup writes. Offline pauses new writes while keeping existing packs readable."
                          >
                            <option value="ACTIVE">Active</option>
                            <option value="OFFLINE">Offline</option>
                          </select>
                        )}
                        <button onClick={() => void updateMemberReserve(r.id, m)} className="px-2 py-1 text-[11px] rounded border hover:bg-[hsl(var(--accent))]">Limits</button>
                        <button onClick={() => void showImpact(r.id, m.driveAccountId, m.driveAccount.label)} className="px-2 py-1 text-[11px] rounded border hover:bg-[hsl(var(--accent))]">Impact</button>
                        <button onClick={() => void runMaintenance(r.id, "DRAIN", m.driveAccountId)} disabled={m.state === "DRAINING"} className="px-2 py-1 text-[11px] rounded border hover:bg-[hsl(var(--accent))] disabled:opacity-40">Drain</button>
                        <button onClick={() => void removePoolMember(r.id, m.driveAccountId, m.driveAccount.label)} disabled={m.state === "DRAINING"} className="px-2 py-1 text-[11px] rounded border text-rose-500 hover:bg-rose-500/10 disabled:opacity-40">Remove</button>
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
      {tab === "policies" && (() => {
        const repoById = new Map(repos.map((r) => [r.id, r]));
        const groups: { id: string; name: string; repo?: Repo; items: Policy[] }[] = repos.map((r) => ({
          id: r.id,
          name: r.name,
          repo: r,
          items: policies.filter((p) => p.repositoryId === r.id),
        }));
        for (const p of policies) {
          if (!repoById.has(p.repositoryId)) {
            const existing = groups.find((g) => g.id === p.repositoryId);
            if (existing) existing.items.push(p);
            else groups.push({ id: p.repositoryId, name: p.repository.name, items: [p] });
          }
        }
        return (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">
                Each policy belongs to a single vault{repos.length > 1 ? ` · grouped across ${repos.length} vaults` : ""}.
              </p>
              <button
                onClick={() => {
                  setPolicyForm(emptyPolicyForm(repos[0]?.id ?? ""));
                  setPreview(null);
                  setShowPolicyForm(true);
                }}
                disabled={repos.length === 0}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg disabled:opacity-50"
              >
                <Plus size={13} /> New Policy
              </button>
            </div>
            {groups.length === 0 ? (
              <div className="border rounded-xl bg-[hsl(var(--card))] py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
                Create a Backup Vault first to add policies.
              </div>
            ) : (
              groups.map((g) => (
                <div key={g.id} className="border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
                  <div className="px-4 py-2.5 bg-[hsl(var(--accent)/0.45)] border-b flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <HardDrive size={14} className="text-[hsl(var(--primary))] shrink-0" />
                      <span className="font-semibold text-sm truncate">{g.name}</span>
                      {g.repo && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--card))] border text-[hsl(var(--muted-foreground))]">
                          {formatRedundancy(g.repo)}
                        </span>
                      )}
                      <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                        {g.items.length} {g.items.length === 1 ? "policy" : "policies"}
                      </span>
                    </div>
                    {g.repo && (
                      <button
                        onClick={() => {
                          setPolicyForm(emptyPolicyForm(g.id));
                          setPreview(null);
                          setShowPolicyForm(true);
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border rounded-lg bg-[hsl(var(--card))] hover:bg-[hsl(var(--accent))]"
                      >
                        <Plus size={12} /> Add Policy
                      </button>
                    )}
                  </div>
                  <div className="divide-y">
                    {g.items.length === 0 ? (
                      <p className="px-4 py-5 text-center text-xs text-[hsl(var(--muted-foreground))]">No policies for this vault yet.</p>
                    ) : (
                      g.items.map((p) => (
                        <div key={p.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <p className="font-semibold text-sm flex flex-wrap items-center gap-2">
                              {p.name}
                              {!p.enabled && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">Paused</span>}
                              {p.autoPruneAfterBackup && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">Auto-prune</span>}
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">{formatRetention(p)}</span>
                              {Boolean(p.priority && p.priority !== 0) && (
                                <span
                                  className={cn(
                                    "text-[10px] px-1.5 py-0.5 rounded",
                                    (p.priority ?? 0) < 0
                                      ? "bg-slate-500/15 text-slate-600 dark:text-slate-300"
                                      : "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
                                  )}
                                >
                                  Priority {p.priority}
                                </span>
                              )}
                            </p>
                            <p className="text-[hsl(var(--muted-foreground))]">
                              {p.scopeMode === "FULL_LIBRARY" ? "Full library" : `${(p.includePaths ?? []).join(", ") || "Selected folders"}`} · {p.scheduleMode}
                              {p.nextRunAt ? ` · Next: ${new Date(p.nextRunAt).toLocaleString()}` : ""}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            <button onClick={() => void runPolicyNow(p)} className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5">
                              <Play size={12} /> Back up now
                            </button>
                            <button onClick={() => void togglePolicyEnabled(p)} className="px-2 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]">{p.enabled ? "Disable" : "Enable"}</button>
                            <button onClick={() => editPolicy(p)} className="p-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]" title="Edit policy"><Pencil size={12} /></button>
                            <button onClick={() => void deletePolicy(p)} className="p-1.5 border rounded-lg text-rose-500 hover:bg-rose-500/10" title="Delete policy"><Trash2 size={12} /></button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        );
      })()}

      {/* SNAPSHOTS */}
      {tab === "snapshots" && (() => {
        if (snapshots.length === 0) {
          return (
            <div className="border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
              <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No snapshots created yet.</p>
            </div>
          );
        }
        const repoById = new Map(repos.map((r) => [r.id, r]));
        const policyById = new Map(policies.map((p) => [p.id, p]));
        const vaultOrder: string[] = [
          ...repos.map((r) => r.id).filter((id) => snapshots.some((s) => s.repositoryId === id)),
          ...[...new Set(snapshots.map((s) => s.repositoryId))].filter((id) => !repoById.has(id)),
        ];
        const renderSnapshotRow = (s: Snapshot) => {
          const browsable = s.status === "COMPLETE" || s.status === "DEGRADED";
          const isPartial = s.status === "INCOMPLETE" || s.status === "FAILED";
          const durText = formatDurationMs(s.durationMs);
          const reusable = Number(s.reusableBytes ?? 0);
          const repo = repoById.get(s.repositoryId);
          const uploadedLabel =
            repo?.redundancyMode === "MIRROR_2X"
              ? "uploaded (with mirror)"
              : repo?.redundancyMode === "XOR_PARITY" || repo?.redundancyMode === "REED_SOLOMON"
                ? "uploaded (with parity)"
                : "uploaded";
          const rawBytesNum = Number(s.rawBytes ?? 0);
          const dedupedBytes = Number(s.dedupedBytes ?? 0);
          const compressedBytes = Number(s.compressedBytes ?? 0);
          const processedFilesCount = (s.addedCount ?? 0) + (s.modifiedCount ?? 0);
          const newRawBytes = Math.max(0, rawBytesNum - dedupedBytes);
          const isIncremental = browsable && s.unchangedCount > 0;
          return (
            <div key={s.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div className="space-y-0.5 min-w-0">
                <p className="font-semibold text-sm flex flex-wrap items-center gap-2">
                  {s.status === "BUILDING" && <Loader2 size={13} className="animate-spin text-sky-500" />}
                  <span>{new Date(s.createdAt).toLocaleString()}</span>
                  <span className={cn("text-[10px] px-2 py-0.5 rounded-full font-medium", statusPillClass(s.status))}>{s.status}</span>
                  {s.isLocked && <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center gap-1"><Lock size={10} /> Locked</span>}
                </p>
                <p className="text-[hsl(var(--muted-foreground))] tabular-nums">
                  {isPartial && s.filesTotal
                    ? `${(s.filesDone ?? s.fileCount).toLocaleString()} / ${s.filesTotal.toLocaleString()} files · Raw ${formatBytes(rawBytesNum)}`
                    : isIncremental
                      ? `Total: ${s.fileCount.toLocaleString()} files (${formatBytes(rawBytesNum)}) · Processed this run: ${processedFilesCount.toLocaleString()} file${processedFilesCount === 1 ? "" : "s"} (${formatBytes(newRawBytes)} new raw)`
                      : `Total: ${s.fileCount.toLocaleString()} files (${formatBytes(rawBytesNum)}) · Full scan (all files processed)`}
                  {durText ? ` · Took ${durText}` : ""}
                </p>
                <p className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                  {formatBytes(rawBytesNum)} raw − {formatBytes(dedupedBytes)} deduped ({isIncremental ? "unchanged & duplicates" : "duplicates"}) → {formatBytes(compressedBytes)} compressed → {formatBytes(Number(s.uploadedBytes))} {uploadedLabel}
                </p>
                <div className="flex flex-wrap gap-1.5 pt-0.5 text-[10px]">
                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">{s.addedCount} added</span>
                  <span className="px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-700 dark:text-sky-400">{s.modifiedCount} modified</span>
                  <span className="px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">{s.unchangedCount} unchanged</span>
                  {s.deletedCount > 0 && <span className="px-1.5 py-0.5 rounded bg-rose-500/12 text-rose-700 dark:text-rose-400">{s.deletedCount} deleted</span>}
                </div>
                {isPartial && (
                  <div className="space-y-0.5 pt-0.5">
                    <p className="text-[11px] text-amber-700 dark:text-amber-400">
                      {reusable > 0
                        ? `${formatBytes(reusable)} uploaded for this snapshot — Resume continues from checkpoint without re-uploading, or Delete to remove.`
                        : s.repoHasChunks && Number(s.repoBackupBytes ?? 0) > 0
                          ? `0 B uploaded for this snapshot (${formatBytes(Number(s.repoBackupBytes))} pooled in this Vault from other snapshots) — Resume reuses matching chunks, or Delete to clear this empty entry.`
                          : "Partial run — Resume to retry from checkpoint, or Delete to clear this entry."}
                    </p>
                    {s.lastRunError && <p className="text-[11px] text-rose-600 dark:text-rose-400 truncate" title={s.lastRunError}>Last error: {s.lastRunError}</p>}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button onClick={() => void toggleLockSnapshot(s)} className="p-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]" title={s.isLocked ? "Unlock snapshot" : "Lock snapshot"} aria-label={s.isLocked ? "Unlock snapshot" : "Lock snapshot"}>
                  {s.isLocked ? <Unlock size={13} /> : <Lock size={13} />}
                </button>
                {isPartial && s.policy && (
                  <button onClick={() => void resumeSnapshot(s)} className="px-2.5 py-1.5 bg-amber-600 text-white rounded-lg flex items-center gap-1 hover:bg-amber-700">
                    <Play size={12} /> Resume
                  </button>
                )}
                {browsable && (
                  <>
                    <button onClick={() => browseSnapshot(s)} className="px-2.5 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]">Browse</button>
                    <button onClick={() => openRestoreModal(s, "")} className="px-2.5 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1">
                      <RotateCcw size={12} /> Restore
                    </button>
                  </>
                )}
                <button
                  disabled={Boolean(s.isLocked) || s.status === "BUILDING"}
                  onClick={() => openDeleteSnapshotModal(s)}
                  className="p-1.5 border border-rose-500/20 text-rose-500 rounded-lg hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed"
                  title={s.status === "BUILDING" ? "Cannot delete while this snapshot is building" : s.isLocked ? "Unlock snapshot before deleting" : "Delete snapshot"}
                  aria-label="Delete snapshot"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        };
        return (
          <div className="space-y-4">
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
              <strong>Raw</strong> is the exact uncompressed size of backed-up files (excludes <code>$RECYCLE.BIN</code>, <code>.LoomTrash</code>, <code>.tmp-upload</code>, and OS metadata). Sizes use binary 1024-byte units (matching <code>df -h</code>).
            </p>
            {vaultOrder.map((vaultId) => {
              const repo = repoById.get(vaultId);
              const vSnaps = snapshots.filter((s) => s.repositoryId === vaultId);
              const vaultName = repo?.name ?? vSnaps[0]?.repository.name ?? vaultId;
              const completeCnt = vSnaps.filter((s) => s.status === "COMPLETE" || s.status === "DEGRADED").length;
              const partialCnt = vSnaps.filter((s) => s.status === "INCOMPLETE" || s.status === "FAILED" || s.status === "BUILDING").length;
              const prunedCnt = vSnaps.filter((s) => s.status === "PRUNED").length;

              const policyGroupsMap = new Map<string, { key: string; name: string; policy?: Policy; items: Snapshot[] }>();
              for (const s of vSnaps) {
                const key = s.policy?.id ?? "__unassigned__";
                const existing = policyGroupsMap.get(key);
                if (existing) {
                  existing.items.push(s);
                } else {
                  policyGroupsMap.set(key, {
                    key,
                    name: s.policy?.name ?? "Unassigned / Deleted policy",
                    policy: s.policy ? policyById.get(s.policy.id) : undefined,
                    items: [s],
                  });
                }
              }
              const policyGroups = [...policyGroupsMap.values()].sort((a, b) => {
                if (a.key === "__unassigned__") return 1;
                if (b.key === "__unassigned__") return -1;
                return a.name.localeCompare(b.name);
              });

              return (
                <div key={vaultId} className="border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
                  <div className="px-4 py-2.5 bg-[hsl(var(--accent)/0.45)] border-b flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <HardDrive size={14} className="text-[hsl(var(--primary))] shrink-0" />
                      <span className="font-semibold text-sm truncate">{vaultName}</span>
                      {repo && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-[hsl(var(--card))] border text-[hsl(var(--muted-foreground))]">
                          {formatRedundancy(repo)}
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                      {[
                        `${vSnaps.length} total`,
                        completeCnt > 0 ? `${completeCnt} complete` : null,
                        partialCnt > 0 ? `${partialCnt} partial/failed` : null,
                        prunedCnt > 0 ? `${prunedCnt} pending cleanup` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                  <div className="divide-y">
                    {policyGroups.map((pg) => (
                      <div key={pg.key}>
                        <div className="px-4 py-2 bg-[hsl(var(--accent)/0.2)] border-b flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="font-medium truncate">{pg.name}</span>
                            {pg.policy && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--card))] border text-[hsl(var(--muted-foreground))]">
                                {formatRetention(pg.policy)}
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                            {pg.items.length} {pg.items.length === 1 ? "snapshot" : "snapshots"}
                          </span>
                        </div>
                        <div className="divide-y">{pg.items.map(renderSnapshotRow)}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        );
      })()}

      {/* RUNS */}
      {tab === "runs" && (() => {
        const localFinished = runs.filter((x) => x.status === "COMPLETED" || x.status === "FAILED" || x.status === "CANCELLED").length;
        const finishedCount = Math.max(runsMeta.finishedCount, localFinished);
        return (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <p className="text-[hsl(var(--muted-foreground))] tabular-nums">
                {runsMeta.totalCount > runs.length
                  ? `Showing newest ${runs.length} of ${runsMeta.totalCount} runs`
                  : `${runs.length} run${runs.length === 1 ? "" : "s"}`}{" "}
                · Finished history auto-clears past {runsMeta.maxHistory}
              </p>
              <button
                type="button"
                disabled={finishedCount === 0 || clearingRuns}
                onClick={() => void clearFinishedRuns()}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs border rounded-lg hover:bg-rose-500/10 hover:text-rose-500 hover:border-rose-500/30 disabled:opacity-40 disabled:pointer-events-none"
              >
                {clearingRuns ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                Clear finished{finishedCount > 0 ? ` (${finishedCount})` : ""}
              </button>
            </div>
            <div className="divide-y border rounded-xl bg-[hsl(var(--card))] overflow-hidden">
              {runs.length === 0 ? (
                <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No backup runs recorded yet.</p>
              ) : (
                runs.map((r) => {
                  const commonParent = typeof r.stats?.commonParent === "string" ? r.stats.commonParent : "";
                  const focusNames = Array.isArray(r.stats?.focusNames) ? (r.stats.focusNames as string[]).filter(Boolean) : [];
                  const restoredHref = (() => {
                    if (r.kind === "RESTORE_TO_DRIVE" && r.status === "COMPLETED") {
                      const accId = typeof r.stats?.targetDriveAccountId === "string" ? r.stats.targetDriveAccountId : "";
                      const fldId = typeof r.stats?.targetFolderId === "string" ? r.stats.targetFolderId : "root";
                      if (accId) return `/drive/${encodeURIComponent(accId)}${fldId && fldId !== "root" ? `?folder=${encodeURIComponent(fldId)}` : ""}`;
                    }
                    if (r.kind !== "RESTORE" || r.status !== "COMPLETED") return null;
                    const base = commonParent ? `/files/${commonParent.split("/").map(encodeURIComponent).join("/")}` : "/files";
                    return focusNames.length > 0 ? `${base}?focus=${encodeURIComponent(focusNames.slice(0, 10).join(","))}` : base;
                  })();
                  const runDurMs = r.durationMs ?? (typeof r.stats?.durationMs === "number" ? r.stats.durationMs : r.activeMs ?? (r.startedAt && r.completedAt ? Math.max(0, new Date(r.completedAt).getTime() - new Date(r.startedAt).getTime()) : null));
                  const liveElapsedMs = r.status === "RUNNING" && r.startedAt ? Math.max(0, (r.activeMs ?? 0) + (nowTick - new Date(r.startedAt).getTime())) : r.status === "PAUSED" ? (r.activeMs ?? null) : null;
                  const durLabel = r.status === "RUNNING" || r.status === "PAUSED"
                    ? (liveElapsedMs !== null ? `Elapsed ${formatDurationMs(liveElapsedMs)}` : "")
                    : (runDurMs !== null ? `Took ${formatDurationMs(runDurMs)}` : "");
                  const isTerminal = r.status === "COMPLETED" || r.status === "FAILED" || r.status === "CANCELLED";
                  return (
                    <div key={r.id} className="px-4 py-3 space-y-1.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold flex flex-wrap items-center gap-2">
                          {r.status === "COMPLETED" && <CheckCircle2 size={14} className="text-emerald-500" />}
                          {r.status === "RUNNING" && <Loader2 size={14} className="animate-spin text-sky-500" />}
                          {r.kind}{r.policy?.name ? ` · ${r.policy.name}` : ""} · {r.repository.name}
                          <span className={cn("text-[10px] px-2 py-0.5 rounded-full font-medium", statusPillClass(r.status))}>{r.status}</span>
                          {durLabel && <span className="text-[11px] font-normal text-[hsl(var(--muted-foreground))] tabular-nums">{durLabel}</span>}
                          {r.attemptCount && r.maxAttempts && r.attemptCount > 1 && (
                            <span className="text-[10px] font-normal text-[hsl(var(--muted-foreground))]">Attempt {r.attemptCount}/{r.maxAttempts}</span>
                          )}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {restoredHref && (
                            <Link href={restoredHref} className="px-2.5 py-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-medium flex items-center gap-1 hover:bg-emerald-500/20">
                              <ExternalLink size={11} /> {r.kind === "RESTORE_TO_DRIVE" ? "Open in Google Drive" : "Open Restored Folder"}
                            </Link>
                          )}
                          {r.status === "RUNNING" && <button onClick={() => void controlRun(r.id, "pause")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Pause"><Pause size={13} /></button>}
                          {r.status === "PAUSED" && <button onClick={() => void controlRun(r.id, "resume")} className="p-1 rounded hover:bg-[hsl(var(--accent))]" title="Resume"><Play size={13} /></button>}
                          {(r.status === "RUNNING" || r.status === "PENDING" || r.status === "PAUSED") && <button onClick={() => void controlRun(r.id, "cancel")} className="px-2 py-0.5 rounded text-rose-500 hover:bg-rose-500/10">Cancel</button>}
                          {(r.status === "FAILED" || r.status === "CANCELLED") && (
                            <button onClick={() => void controlRun(r.id, "retry")} className="px-2 py-0.5 rounded border hover:bg-[hsl(var(--accent))]">Retry</button>
                          )}
                          {isTerminal && (
                            <button
                              type="button"
                              onClick={() => void deleteSingleRun(r.id)}
                              className="p-1 rounded text-[hsl(var(--muted-foreground))] hover:text-rose-500 hover:bg-rose-500/10"
                              title="Remove run log"
                              aria-label="Remove run log"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                      {(r.status === "RUNNING" || r.status === "PAUSED") && (
                        <div className="space-y-1">
                          <div className="h-1.5 rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                            <div className="h-full bg-[hsl(var(--primary))]" style={{ width: `${r.progress}%` }} />
                          </div>
                          {typeof r.stats?.currentFile === "string" && (
                            <p className="text-[11px] text-[hsl(var(--muted-foreground))] truncate">{r.progress}% · {r.stats.currentFile}</p>
                          )}
                        </div>
                      )}
                      {r.status === "COMPLETED" && r.stats && (
                        <p className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
                          {r.kind === "BACKUP" && `Files: ${r.stats.fileCount ?? 0} · Uploaded: ${formatBytes(Number(r.stats.uploadedBytes ?? 0))}${r.stats.prunedCount ? ` · Auto-pruned: ${r.stats.prunedCount}` : ""}`}
                          {(r.kind === "VERIFY" || r.kind === "SCRUB") && `Checked: ${r.stats.checked ?? 0} · Healthy: ${r.stats.healthy ?? 0} · Bad: ${r.stats.bad ?? 0}${r.stats.inconclusive ? ` · Inconclusive: ${r.stats.inconclusive}` : ""}`}
                          {r.kind === "GC" && `Chunks deleted: ${r.stats.chunksDeleted ?? 0} · Packs deleted: ${r.stats.packsDeleted ?? 0} · Reclaimed: ${formatBytes(Number(r.stats.reclaimedBytes ?? 0))}`}
                          {r.kind === "RESTORE" && `Restored: ${r.stats.restored ?? 0} file(s)${commonParent ? ` → /${commonParent}` : " → /"}`}
                          {r.kind === "RESTORE_TO_DRIVE" && `Uploaded to Google Drive: ${r.stats.restored ?? 0} file(s) · ${formatBytes(Number(r.stats.bytesUploaded ?? 0))}${r.stats.encrypted ? " (.lmenc encrypted)" : ""}`}
                          {typeof r.stats.degradedPlacementWarning === "string" && (
                            <span className="block text-amber-600 dark:text-amber-400 mt-0.5">{r.stats.degradedPlacementWarning}</span>
                          )}
                          {r.kind === "REPAIR" && `Repaired: ${r.stats.repaired ?? 0} pack(s)`}
                          {r.kind === "DRAIN" && `Migrated: ${r.stats.moved ?? 0} pack(s)`}
                          {r.kind === "CONVERT" && `Converted to ${String(r.stats.targetMode ?? "new mode")}${r.stats.deletedShards ? ` (${r.stats.deletedShards} redundant shards cleaned)` : ""}`}
                        </p>
                      )}
                      {r.error && <p className="text-rose-500">{r.error}</p>}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        );
      })()}

      {/* Create Vault Dialog */}
      <Dialog open={showRepoForm} onClose={() => { if (!creatingRepo) setShowRepoForm(false); }} title="Create Backup Vault" wide>
        <form onSubmit={createRepo} className="space-y-4 text-xs">
          <div>
            <label className="font-medium mb-1 block">Vault name</label>
            <input value={repoForm.name} onChange={(e) => setRepoForm((f) => ({ ...f, name: e.target.value }))} required className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg text-sm" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="font-medium mb-1 block">Redundancy</label>
              <select value={repoForm.redundancyMode} onChange={(e) => setRepoForm((f) => ({ ...f, redundancyMode: e.target.value as Repo["redundancyMode"] }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                <option value="NONE">None (1× — works with 1+ Drive, max capacity)</option>
                <option value="MIRROR_2X">Mirror 2× (needs 2+ Drives)</option>
                <option value="XOR_PARITY">XOR Parity k+1 (needs k+1 Drives)</option>
                <option value="REED_SOLOMON">Reed-Solomon k+m (needs k+m Drives)</option>
              </select>
            </div>
            <div>
              <label className="font-medium mb-1 block">Compression (100% lossless)</label>
              <select value={repoForm.compressionCodec} onChange={(e) => setRepoForm((f) => ({ ...f, compressionCodec: e.target.value }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                <option value="zstd">Zstandard (skips already-compressed media)</option>
                <option value="none">None</option>
              </select>
            </div>
            {(repoForm.redundancyMode === "XOR_PARITY" || repoForm.redundancyMode === "REED_SOLOMON") && (
              <div>
                <label className="font-medium mb-1 block">Data shards (k): {repoForm.dataShards}</label>
                <input type="range" min={2} max={16} value={repoForm.dataShards} onChange={(e) => setRepoForm((f) => ({ ...f, dataShards: Number(e.target.value) }))} className="w-full" />
              </div>
            )}
            {repoForm.redundancyMode === "REED_SOLOMON" && (
              <div>
                <label className="font-medium mb-1 block">Parity shards (m): {repoForm.parityShards}</label>
                <input type="range" min={1} max={6} value={repoForm.parityShards} onChange={(e) => setRepoForm((f) => ({ ...f, parityShards: Number(e.target.value) }))} className="w-full" />
              </div>
            )}
            <div>
              <label className="font-medium mb-1 block">Keep free for Gmail (GB / account)</label>
              <input type="number" min={0} step={0.5} value={repoForm.keepFreeGb} onChange={(e) => setRepoForm((f) => ({ ...f, keepFreeGb: Number(e.target.value) }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium mb-1 block">Max backup % per account</label>
              <input type="number" min={1} max={100} value={repoForm.maxBackupPercent} onChange={(e) => setRepoForm((f) => ({ ...f, maxBackupPercent: Number(e.target.value) }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium mb-1 block">Placement strategy</label>
              <select value={repoForm.placementStrategy} onChange={(e) => setRepoForm((f) => ({ ...f, placementStrategy: e.target.value as "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL" }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                <option value="WEIGHTED_HEADROOM">Weighted by free headroom</option>
                <option value="BALANCED">Balanced evenly</option>
                <option value="SEQUENTIAL">Fill one Drive at a time</option>
              </select>
            </div>
            <div>
              <label className="font-medium mb-1 block">Encryption key mode</label>
              <select value={repoForm.encryptionKeyMode} onChange={(e) => setRepoForm((f) => ({ ...f, encryptionKeyMode: e.target.value as "SERVER_MANAGED_WRAPPED" | "PASSPHRASE_ONLY" }))} className="w-full px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
                <option value="SERVER_MANAGED_WRAPPED">Recovery Key + Server-wrapped (recommended)</option>
                <option value="PASSPHRASE_ONLY">Passphrase only (zero-knowledge)</option>
              </select>
            </div>
          </div>
          <RedundancyEstimator
            mode={repoForm.redundancyMode}
            dataShards={repoForm.dataShards}
            parityShards={repoForm.parityShards}
            defaultSizeGb={(() => {
              const latest = snapshots.find((s) => (s.status === "COMPLETE" || s.status === "DEGRADED") && Number(s.rawBytes) > 0);
              return latest ? Number(latest.rawBytes) / 1024 ** 3 : 100;
            })()}
          />
          {repoForm.encryptionKeyMode === "PASSPHRASE_ONLY" && (
            <div>
              <label className="font-medium mb-1 block">Vault passphrase (required for backup/restore/verify)</label>
              <input type="password" value={repoForm.passphrase} onChange={(e) => setRepoForm((f) => ({ ...f, passphrase: e.target.value }))} required minLength={10} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" placeholder="Minimum 10 characters" />
            </div>
          )}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="font-medium">Pool Google Drives ({repoForm.driveAccountIds.length} selected)</label>
              <span className={cn("text-[11px] font-medium", createCountOk ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400")}>
                Full stripe: {fullWidthForCreate} Drive{fullWidthForCreate === 1 ? "" : "s"} (min {minNeededForCreate})
              </span>
            </div>
            {driveAccounts.length === 0 ? (
              <div className="p-3 border rounded-lg text-[hsl(var(--muted-foreground))] flex items-center gap-2">
                <Cloud size={14} /> No Google Drives connected yet — <Link href="/drive" className="text-[hsl(var(--primary))] hover:underline">connect one first</Link>.
              </div>
            ) : (
              <div className="max-h-40 overflow-y-auto border rounded-lg divide-y">
                {driveAccounts.map((a) => (
                  <label key={a.id} className={cn("flex items-center gap-2.5 px-3 py-2", a.status === "CONNECTED" ? "cursor-pointer hover:bg-[hsl(var(--accent))]" : "opacity-55 cursor-not-allowed")}>
                    <input
                      type="checkbox"
                      disabled={a.status !== "CONNECTED"}
                      checked={repoForm.driveAccountIds.includes(a.id)}
                      onChange={(e) => setRepoForm((f) => ({ ...f, driveAccountIds: e.target.checked ? [...f.driveAccountIds, a.id] : f.driveAccountIds.filter((x) => x !== a.id) }))}
                    />
                    <DriveAvatar accountId={a.id} label={a.label} color={a.color} avatarUrl={a.avatarUrl} size="sm" />
                    <span className="truncate">{a.label} <span className="text-[hsl(var(--muted-foreground))]">({a.email}){a.status !== "CONNECTED" ? ` — ${a.status}` : ""}</span></span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setShowRepoForm(false)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
            <button type="submit" disabled={creatingRepo || !createCountOk} className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium disabled:opacity-50 flex items-center gap-1.5">
              {creatingRepo && <Loader2 size={12} className="animate-spin" />} Create Vault
            </button>
          </div>
        </form>
      </Dialog>

      {/* Policy Editor Dialog */}
      <Dialog open={showPolicyForm} onClose={() => setShowPolicyForm(false)} title={policyForm.id ? "Edit Backup Policy" : "New Backup Policy"} wide>
        <form onSubmit={savePolicy} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="font-medium mb-1 block">Policy name</label>
              <input value={policyForm.name} onChange={(e) => setPolicyForm((f) => ({ ...f, name: e.target.value }))} required className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium mb-1 block">Vault (Repository)</label>
              <select value={policyForm.repositoryId} onChange={(e) => setPolicyForm((f) => ({ ...f, repositoryId: e.target.value }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" disabled={Boolean(policyForm.id)}>
                {repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
            <div>
              <label className="font-medium mb-1 block">Scope</label>
              <select value={policyForm.scopeMode} onChange={(e) => { setPolicyForm((f) => ({ ...f, scopeMode: e.target.value as "FULL_LIBRARY" | "SELECTED_FOLDERS" })); setPreview(null); }} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg">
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
            {policyForm.scheduleMode === "INTERVAL" && (
              <div>
                <label className="font-medium mb-1 block">Interval (hours)</label>
                <input type="number" min={1} max={8760} value={policyForm.intervalHours} onChange={(e) => setPolicyForm((f) => ({ ...f, intervalHours: Number(e.target.value) }))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
            )}
            {policyForm.scheduleMode === "CRON" && (
              <div>
                <label className="font-medium mb-1 block">Cron expression (UTC)</label>
                <input value={policyForm.cronExpr} onChange={(e) => setPolicyForm((f) => ({ ...f, cronExpr: e.target.value }))} placeholder="0 3 * * 0" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg font-mono" />
              </div>
            )}
            <div>
              <label className="font-medium mb-1 block">Bandwidth limit (MiB/s, optional)</label>
              <input type="number" min={1} value={policyForm.bandwidthLimitMbps} onChange={(e) => setPolicyForm((f) => ({ ...f, bandwidthLimitMbps: e.target.value }))} placeholder="Unlimited" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium mb-1 block">Quiet hours start (HH:MM UTC, optional)</label>
              <input type="text" value={policyForm.quietHoursStart} onChange={(e) => setPolicyForm((f) => ({ ...f, quietHoursStart: e.target.value }))} placeholder="e.g. 08:00" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg font-mono" />
            </div>
            <div>
              <label className="font-medium mb-1 block">Quiet hours end (HH:MM UTC, optional)</label>
              <input type="text" value={policyForm.quietHoursEnd} onChange={(e) => setPolicyForm((f) => ({ ...f, quietHoursEnd: e.target.value }))} placeholder="e.g. 22:00" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg font-mono" />
            </div>
            <label className="flex items-center gap-2 sm:col-span-2 cursor-pointer pt-1">
              <input type="checkbox" checked={policyForm.deferDuringUploads} onChange={(e) => setPolicyForm((f) => ({ ...f, deferDuringUploads: e.target.checked }))} />
              <span>Defer scheduled runs while user uploads are active</span>
            </label>
            <div>
              <label className="font-medium mb-1 block">Queue priority (optional, -10 to 100)</label>
              <input type="number" min={-10} max={100} value={policyForm.priority} onChange={(e) => setPolicyForm((f) => ({ ...f, priority: Number(e.target.value) }))} placeholder="0 = Normal" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              <p className="text-[10px] text-[hsl(var(--muted-foreground))] mt-0.5">Higher runs first. Restores &amp; Drains always jump ahead.</p>
            </div>
          </div>

          {policyForm.scopeMode === "SELECTED_FOLDERS" && (
            <div className="space-y-2 border rounded-lg p-3 bg-[hsl(var(--accent)/0.35)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">Selected Folders</span>
                <button type="button" onClick={() => void addPickedFolder()} className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[hsl(var(--card))] border rounded-lg hover:bg-[hsl(var(--accent))]">
                  <FolderOpen size={13} /> Browse &amp; add folder…
                </button>
              </div>
              {policyForm.includePaths.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {policyForm.includePaths.map((fp) => (
                    <span key={fp} className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[hsl(var(--primary)/0.14)] text-[hsl(var(--primary))] font-mono text-[11px]">
                      {fp}
                      <button type="button" onClick={() => setPolicyForm((f) => ({ ...f, includePaths: f.includePaths.filter((x) => x !== fp) }))}><X size={11} /></button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                value={policyForm.manualPathsText}
                onChange={(e) => setPolicyForm((f) => ({ ...f, manualPathsText: e.target.value }))}
                placeholder="Optional: paste relative folder paths (one per line, e.g. Photos/2025)"
                className="w-full px-3 py-2 bg-[hsl(var(--card))] border rounded-lg font-mono text-[11px]"
                rows={2}
              />
            </div>
          )}

          <div className="border rounded-lg p-3 space-y-2.5 bg-[hsl(var(--accent)/0.25)]">
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" checked={policyForm.autoPruneAfterBackup} onChange={(e) => setPolicyForm((f) => ({ ...f, autoPruneAfterBackup: e.target.checked }))} className="mt-0.5" />
              <span>
                <span className="font-semibold block">Automatically prune expired snapshots &amp; reclaim Drive space</span>
                <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                  Runs <strong>only</strong> after a successful, non-empty backup. Locked snapshots are always protected.
                </span>
              </span>
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {([
                ["retainLast", "Keep last N"],
                ["retainDaily", "Daily"],
                ["retainWeekly", "Weekly"],
                ["retainMonthly", "Monthly"],
                ["retainYearly", "Yearly"],
              ] as const).map(([key, label]) => (
                <div key={key}>
                  <label className="text-[11px] text-[hsl(var(--muted-foreground))] block mb-0.5">{label}</label>
                  <input type="number" min={0} max={365} value={policyForm[key]} onChange={(e) => setPolicyForm((f) => ({ ...f, [key]: Number(e.target.value) }))} className="w-full px-2 py-1 bg-[hsl(var(--card))] border rounded" />
                </div>
              ))}
            </div>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
              Rules are combined (union): a snapshot is kept if it matches <strong>any</strong> box above. To keep strictly the last N snapshots only, set Daily, Weekly, Monthly, and Yearly to <code>0</code>. The newest successful snapshot and any locked snapshots are always kept.
            </p>
          </div>

          <div className="space-y-1">
            <label className="font-medium block">Exclude patterns (one glob per line)</label>
            <textarea
              value={policyForm.excludeText}
              onChange={(e) => setPolicyForm((f) => ({ ...f, excludeText: e.target.value }))}
              className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg font-mono text-[11px]"
              rows={2}
            />
          </div>

          {pgEstimate && !preview && (
            <p className="text-[11px] text-[hsl(var(--muted-foreground))] bg-[hsl(var(--accent)/0.4)] px-3 py-2 rounded-lg border">
              Instant DB estimate (0 SSD reads): <strong>{pgEstimate.fileCount.toLocaleString()}</strong> file(s) · <strong>{formatBytes(Number(pgEstimate.estimatedRawBytes))}</strong>
              {Number(pgEstimate.estimatedDeltaBytes) > 0 ? ` · ~${formatBytes(Number(pgEstimate.estimatedDeltaBytes))} growth since last snapshot` : ""}.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" onClick={() => void runDryRunPreview()} disabled={previewing} className="flex items-center gap-1.5 px-3 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]">
              {previewing ? <Loader2 size={13} className="animate-spin" /> : <SearchCheck size={13} />} Preview (Dry Run)
            </button>
            <div className="flex gap-2">
              <button type="button" onClick={() => setShowPolicyForm(false)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button type="submit" disabled={savingPolicy} className="px-4 py-1.5 font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5 disabled:opacity-50">
                {savingPolicy && <Loader2 size={12} className="animate-spin" />} {policyForm.id ? "Save Changes" : "Create Policy"}
              </button>
            </div>
          </div>

          {preview && (
            <div className={cn("p-3 rounded-lg border text-[11px] space-y-1", preview.mediaMountWarning || preview.missingPaths.length > 0 ? "bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300" : "bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300")}>
              {preview.mediaMountWarning ? (
                <p className="font-semibold">{preview.warningReason}</p>
              ) : (
                <p>Found <strong>{preview.fileCount.toLocaleString()}</strong> file(s) across <strong>{preview.dirCount.toLocaleString()}</strong> folder(s) · Total raw size: <strong>{formatBytes(Number(preview.totalRawBytes))}</strong>{preview.truncated ? " (truncated at 100k items)" : ""}.</p>
              )}
              {preview.missingPaths.length > 0 && <p>Missing path(s): <code>{preview.missingPaths.join(", ")}</code></p>}
            </div>
          )}
        </form>
      </Dialog>

      {/* Manage Pool & Vault Settings Dialog */}
      <Dialog open={Boolean(poolModalRepo)} onClose={() => { setPoolModalRepo(null); setAddPoolIds([]); }} title={poolModalRepo ? `Manage Pool — ${poolModalRepo.name}` : "Manage Pool"} wide>
        {poolModalRepo && (
          <div className="space-y-4 text-xs">
            <div className="p-3 rounded-lg bg-[hsl(var(--accent)/0.35)] border space-y-2.5">
              <p className="font-semibold flex items-center gap-1.5"><Lock size={11} /> Locked Vault Layout: {poolModalRepo.redundancyMode} ({poolModalRepo.dataShards}+{poolModalRepo.parityShards}) · {poolModalRepo.encryptionEnabled ? "AES-256-GCM" : "Unencrypted"}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="font-medium block mb-0.5">Vault Name</label>
                  <input value={vaultEditDraft.name} onChange={(e) => setVaultEditDraft((v) => ({ ...v, name: e.target.value }))} className="w-full px-2.5 py-1 bg-[hsl(var(--card))] border rounded" />
                </div>
                <div>
                  <label className="font-medium block mb-0.5">Placement Strategy</label>
                  <select value={vaultEditDraft.placementStrategy} onChange={(e) => setVaultEditDraft((v) => ({ ...v, placementStrategy: e.target.value as "WEIGHTED_HEADROOM" | "BALANCED" | "SEQUENTIAL" }))} className="w-full px-2 py-1 bg-[hsl(var(--card))] border rounded">
                    <option value="WEIGHTED_HEADROOM">Weighted by free headroom</option>
                    <option value="BALANCED">Balanced evenly</option>
                    <option value="SEQUENTIAL">Fill one Drive at a time</option>
                  </select>
                </div>
                <div>
                  <label className="font-medium block mb-0.5">Description</label>
                  <input value={vaultEditDraft.description} onChange={(e) => setVaultEditDraft((v) => ({ ...v, description: e.target.value }))} placeholder="Optional notes" className="w-full px-2.5 py-1 bg-[hsl(var(--card))] border rounded" />
                </div>
                <div>
                  <label className="font-medium block mb-0.5">Compression Codec</label>
                  <select value={vaultEditDraft.compressionCodec} onChange={(e) => setVaultEditDraft((v) => ({ ...v, compressionCodec: e.target.value }))} className="w-full px-2 py-1 bg-[hsl(var(--card))] border rounded">
                    <option value="zstd">Zstandard</option>
                    <option value="none">None</option>
                  </select>
                </div>
              </div>
              <div className="flex justify-end">
                <button type="button" disabled={savingVaultEdit} onClick={() => void saveVaultSettings()} className="px-3 py-1 rounded bg-[hsl(var(--card))] border hover:bg-[hsl(var(--accent))] font-medium">
                  {savingVaultEdit ? "Saving…" : "Save Vault Settings"}
                </button>
              </div>
            </div>

            <div className="max-h-44 overflow-y-auto border rounded-lg divide-y">
              {driveAccounts.filter((a) => !poolModalRepo.poolMembers.some((m) => m.driveAccountId === a.id)).length === 0 ? (
                <p className="p-3 text-[hsl(var(--muted-foreground))]">All connected Google Drives are already in this pool.</p>
              ) : (
                driveAccounts
                  .filter((a) => !poolModalRepo.poolMembers.some((m) => m.driveAccountId === a.id))
                  .map((a) => (
                    <label key={a.id} className="flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-[hsl(var(--accent))]">
                      <input type="checkbox" disabled={a.status !== "CONNECTED"} checked={addPoolIds.includes(a.id)} onChange={(e) => setAddPoolIds((ids) => (e.target.checked ? [...ids, a.id] : ids.filter((x) => x !== a.id)))} />
                      <DriveAvatar accountId={a.id} label={a.label} color={a.color} avatarUrl={a.avatarUrl} size="sm" />
                      <span className="truncate">{a.label} ({a.email}){a.status !== "CONNECTED" ? ` — ${a.status}` : ""}</span>
                    </label>
                  ))
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="font-medium block mb-1">Keep free (GB)</label>
                <input type="number" min={0} step={0.5} value={poolKeepFreeGb} onChange={(e) => setPoolKeepFreeGb(e.target.value)} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
              <div>
                <label className="font-medium block mb-1">Max backup % (global)</label>
                <input type="number" min={1} max={100} value={poolMaxPct} onChange={(e) => setPoolMaxPct(e.target.value)} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
              <div>
                <label className="font-medium block mb-1">Max backup GB (global)</label>
                <input type="number" min={0} step={0.5} placeholder="Optional" value={poolMaxGb} onChange={(e) => setPoolMaxGb(e.target.value)} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
              </div>
            </div>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">Reserve &amp; cap limits apply across ALL Vaults sharing the same Google account (strictest limit wins).</p>
            <div className="flex justify-end gap-2">
              <button onClick={() => { setPoolModalRepo(null); setAddPoolIds([]); }} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Close</button>
              <button onClick={() => void addPoolMembers()} disabled={addPoolIds.length === 0} className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg disabled:opacity-50">Add Selected Drives</button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Convert Redundancy Dialog */}
      <Dialog open={Boolean(convertModal)} onClose={() => { if (!convertModal?.busy) setConvertModal(null); }} title={convertModal ? `Convert Redundancy — ${convertModal.repo.name}` : "Convert Redundancy"} wide>
        {convertModal && (
          <div className="space-y-4 text-xs">
            <p className="text-[hsl(var(--muted-foreground))]">
              Safely downgrade redundant parity/mirror shards to <strong>None (1×)</strong> (allowing you to drain or remove spare Drives), or update stripe settings for future backups.
            </p>
            <div>
              <label className="font-medium block mb-1">Target redundancy mode</label>
              <select
                value={convertModal.targetMode}
                onChange={(e) => {
                  const next = e.target.value as Repo["redundancyMode"];
                  setConvertModal((m) =>
                    m
                      ? {
                          ...m,
                          targetMode: next,
                          dataShards: next === "XOR_PARITY" || next === "REED_SOLOMON" ? Math.max(2, m.dataShards) : 1,
                          parityShards: next === "NONE" ? 0 : next === "MIRROR_2X" || next === "XOR_PARITY" ? 1 : Math.max(1, m.parityShards),
                        }
                      : null
                  );
                }}
                className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
              >
                <option value="NONE">None (1× — cleans up mirror &amp; parity shards)</option>
                <option value="MIRROR_2X">Mirror 2× (future writes)</option>
                <option value="XOR_PARITY">XOR Parity k+1 (future writes)</option>
                <option value="REED_SOLOMON">Reed-Solomon k+m (future writes)</option>
              </select>
            </div>
            {(convertModal.targetMode === "XOR_PARITY" || convertModal.targetMode === "REED_SOLOMON") && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-medium block mb-1">Data shards (k)</label>
                  <input type="number" min={2} max={10} value={convertModal.dataShards} onChange={(e) => setConvertModal((m) => (m ? { ...m, dataShards: Number(e.target.value) } : null))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
                </div>
                {convertModal.targetMode === "REED_SOLOMON" && (
                  <div>
                    <label className="font-medium block mb-1">Parity shards (m)</label>
                    <input type="number" min={1} max={4} value={convertModal.parityShards} onChange={(e) => setConvertModal((m) => (m ? { ...m, parityShards: Number(e.target.value) } : null))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
                  </div>
                )}
              </div>
            )}
            <RedundancyEstimator
              mode={convertModal.targetMode}
              dataShards={convertModal.dataShards}
              parityShards={convertModal.parityShards}
              defaultSizeGb={(() => {
                const latest = snapshots.find(
                  (s) => s.repositoryId === convertModal.repo.id && (s.status === "COMPLETE" || s.status === "DEGRADED") && Number(s.rawBytes) > 0
                ) ?? snapshots.find((s) => (s.status === "COMPLETE" || s.status === "DEGRADED") && Number(s.rawBytes) > 0);
                return latest ? Number(latest.rawBytes) / 1024 ** 3 : 100;
              })()}
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setConvertModal(null)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button onClick={() => void submitConvertRedundancy()} disabled={convertModal.busy} className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium flex items-center gap-1.5">
                {convertModal.busy && <Loader2 size={12} className="animate-spin" />} Queue Conversion
              </button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Delete Vault Dialog */}
      <Dialog open={Boolean(deleteRepoModal)} onClose={() => { if (!deleteRepoModal?.busy) setDeleteRepoModal(null); }} title={deleteRepoModal ? `Delete vault "${deleteRepoModal.repo.name}"?` : "Delete Vault"} role="alertdialog">
        {deleteRepoModal && (
          <div className="space-y-4 text-xs">
            <p className="text-[hsl(var(--muted-foreground))]">This permanently deletes the vault&apos;s policies, snapshot index, and metadata from Loom.</p>
            <label className="flex items-start gap-2 cursor-pointer p-3 rounded-lg bg-rose-500/8 border border-rose-500/20">
              <input
                type="checkbox"
                checked={deleteRepoModal.deleteDriveFiles}
                onChange={(e) => setDeleteRepoModal((m) => (m ? { ...m, deleteDriveFiles: e.target.checked } : null))}
                className="mt-0.5"
              />
              <span>
                <span className="font-semibold text-rose-600 dark:text-rose-400">Also permanently delete encrypted backup folders from Google Drive</span>
                <span className="block text-[11px] text-[hsl(var(--muted-foreground))] mt-0.5">Frees Drive space immediately. Leave unchecked if you want to keep packs for offline recovery.</span>
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => setDeleteRepoModal(null)} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button onClick={() => void confirmDeleteRepo()} disabled={deleteRepoModal.busy} className="px-4 py-1.5 bg-rose-600 text-white rounded-lg font-medium flex items-center gap-1.5">
                {deleteRepoModal.busy && <Loader2 size={12} className="animate-spin" />} Delete Vault
              </button>
            </div>
          </div>
        )}
      </Dialog>

      {/* One-time Recovery Key Modal */}
      <Dialog open={Boolean(recoveryKeyModal)} onClose={() => { if (recoverySavedAck) setRecoveryKeyModal(null); }} title="Save Your Recovery Key" role="alertdialog" noBackdropClose>
        <div className="space-y-4 text-xs">
          <p className="flex items-center gap-2 font-medium text-amber-600 dark:text-amber-400"><KeyRound size={16} /> Store this key safely outside your server.</p>
          <p className="text-[hsl(var(--muted-foreground))]">This key unlocks this vault even if your server SSD and database are lost (using <code>scripts/loom-backup-restore.mjs</code>). Each vault has its own independent key.</p>
          <code className="block p-3 rounded-lg bg-[hsl(var(--accent))] border font-mono text-xs break-all select-all">{recoveryKeyModal}</code>
          <label className="flex items-center gap-2 cursor-pointer text-[11px]">
            <input type="checkbox" checked={recoverySavedAck} onChange={(e) => setRecoverySavedAck(e.target.checked)} />
            I have saved this Recovery Key somewhere safe outside this server.
          </label>
          <div className="flex gap-2">
            <button onClick={() => void copyRecoveryKey()} className="flex-1 py-2 text-xs font-medium border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center justify-center gap-1.5">
              {copiedKey ? <Check size={13} /> : <Copy size={13} />} {copiedKey ? "Copied" : "Copy Key"}
            </button>
            <button disabled={!recoverySavedAck} onClick={() => setRecoveryKeyModal(null)} className="flex-1 py-2 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg disabled:opacity-45">Continue</button>
          </div>
        </div>
      </Dialog>

      {/* Delete Snapshot Modal (explicit Drive cleanup checkbox + Dry Run preview) */}
      <Dialog open={Boolean(deleteSnapModal)} onClose={() => { if (!deleteSnapModal?.busy) setDeleteSnapModal(null); }} title={deleteSnapModal ? `Delete snapshot from ${new Date(deleteSnapModal.snap.createdAt).toLocaleString()}?` : "Delete Snapshot"} role="alertdialog" wide>
        {deleteSnapModal && (
          <div className="space-y-4 text-xs">
            <p className="text-[hsl(var(--muted-foreground))]">
              This removes the snapshot entry ({deleteSnapModal.snap.status}) from LoomVault.
              {deleteSnapModal.snap.status !== "COMPLETE" &&
                deleteSnapModal.snap.status !== "DEGRADED" &&
                Number(deleteSnapModal.snap.uploadedBytes ?? 0) === 0 && (
                  <span className="block mt-1 text-emerald-700 dark:text-emerald-400">
                    This entry has 0 B uploaded of its own — deleting it will not affect any other snapshots in this vault.
                  </span>
                )}
            </p>
            <label className="flex items-start gap-2.5 cursor-pointer p-3 rounded-lg bg-rose-500/8 border border-rose-500/20">
              <input
                type="checkbox"
                checked={deleteSnapModal.deleteDriveData}
                onChange={(e) => setDeleteSnapModal((m) => (m ? { ...m, deleteDriveData: e.target.checked } : null))}
                className="mt-0.5"
              />
              <span>
                <span className="font-semibold text-rose-600 dark:text-rose-400">Also delete unshared backup data from Google Drive</span>
                <span className="block text-[11px] text-[hsl(var(--muted-foreground))] mt-1 leading-relaxed">
                  Shared chunks still needed by other snapshots are <strong>never</strong> deleted. Only data exclusive to this snapshot is removed from your Google Drives. Cleanup starts <strong>immediately</strong> in the background (or right after any active job finishes) — track live progress and reclaimed space in <strong>Runs</strong>.
                </span>
              </span>
            </label>

            {/* Dry Run Impact Preview */}
            {deleteSnapModal.impactError && (
              <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-[11px]">
                {deleteSnapModal.impactError}
              </div>
            )}
            {deleteSnapModal.impact && (() => {
              const imp = deleteSnapModal.impact;
              const isOnlySnap = imp.otherLiveSnapshotsCount === 0;
              const hasLoss = imp.files.onlyInThisUniqueContent > 0 || imp.files.differentVersion > 0;
              const totallySafe = !isOnlySnap && !hasLoss && imp.files.onlyInThisPath === 0 && imp.chunks.exclusive === 0;
              const orphanBytes = Number(imp.drive.alreadyOrphanPackBytes);
              const deferredBytes = Number(imp.drive.deferredBytes);
              return (
                <div className="rounded-lg border bg-[hsl(var(--accent)/0.35)] p-3 space-y-2.5 text-[11px]">
                  <div className={cn(
                    "flex items-start gap-2 rounded-md p-2 border",
                    isOnlySnap
                      ? "bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300"
                      : totallySafe
                        ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300"
                        : hasLoss
                          ? "bg-amber-500/10 border-amber-500/30 text-amber-800 dark:text-amber-300"
                          : "bg-blue-500/10 border-blue-500/30 text-blue-700 dark:text-blue-300"
                  )}>
                    {totallySafe ? <CheckCircle2 size={14} className="shrink-0 mt-0.5" /> : <AlertTriangle size={14} className="shrink-0 mt-0.5" />}
                    <span className="leading-relaxed">
                      {isOnlySnap
                        ? "This is the only snapshot in this vault. Deleting it removes every restore point (and all Drive packs if Drive cleanup is checked)."
                        : totallySafe
                          ? `100% shared with ${imp.otherBrowsableSnapshotsCount} other snapshot${imp.otherBrowsableSnapshotsCount === 1 ? "" : "s"}. Deleting loses zero files and zero unique data — only its small manifest file is removed.`
                          : hasLoss
                            ? `Deleting removes ${imp.files.onlyInThisUniqueContent.toLocaleString()} unique file${imp.files.onlyInThisUniqueContent === 1 ? "" : "s"} (${formatBytes(Number(imp.files.onlyInThisRawBytes))}) and ${imp.files.differentVersion.toLocaleString()} alternate file version${imp.files.differentVersion === 1 ? "" : "s"} (${formatBytes(Number(imp.files.differentVersionRawBytes))}) that are not in any other snapshot.`
                            : `Every file's content still exists in another snapshot (${imp.files.onlyInThisRenamedElsewhere.toLocaleString()} under a different path/name).`}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 tabular-nums">
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Shared files (safe)</p>
                      <p className="font-semibold text-xs">{imp.files.sharedSameVersion.toLocaleString()}</p>
                    </div>
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Only in this snapshot</p>
                      <p className={cn("font-semibold text-xs", imp.files.onlyInThisUniqueContent > 0 && "text-amber-600 dark:text-amber-400")}>
                        {imp.files.onlyInThisPath.toLocaleString()}
                        {imp.files.onlyInThisRenamedElsewhere > 0 ? ` (${imp.files.onlyInThisRenamedElsewhere} renamed)` : ""}
                      </p>
                    </div>
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Different version</p>
                      <p className={cn("font-semibold text-xs", imp.files.differentVersion > 0 && "text-amber-600 dark:text-amber-400")}>
                        {imp.files.differentVersion.toLocaleString()}
                      </p>
                    </div>
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Shared chunks kept</p>
                      <p className="font-semibold text-xs">{imp.chunks.shared.toLocaleString()}</p>
                    </div>
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Exclusive chunks</p>
                      <p className="font-semibold text-xs">
                        {imp.chunks.exclusive.toLocaleString()} ({formatBytes(Number(imp.chunks.exclusiveCompressedBytes))})
                      </p>
                    </div>
                    <div className="p-2 rounded bg-[hsl(var(--card))] border">
                      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">Drive freed now</p>
                      <p className="font-semibold text-xs text-emerald-700 dark:text-emerald-400">
                        {deleteSnapModal.deleteDriveData ? formatBytes(Number(imp.drive.totalReclaimableNowBytes)) : "0 B (kept)"}
                      </p>
                    </div>
                  </div>

                  <p className="text-[10px] text-[hsl(var(--muted-foreground))] leading-relaxed">
                    {deleteSnapModal.deleteDriveData ? (
                      <>
                        Drive cleanup removes <strong>{imp.drive.reclaimablePacks}</strong> empty pack{imp.drive.reclaimablePacks === 1 ? "" : "s"}
                        {imp.drive.reclaimableStripes > 0 ? ` (${imp.drive.reclaimableStripes} stripe${imp.drive.reclaimableStripes === 1 ? "" : "s"})` : ""}
                        {" "}({formatBytes(Number(imp.drive.reclaimablePackBytes))}) + <strong>{imp.drive.manifestCount}</strong> manifest file{imp.drive.manifestCount === 1 ? "" : "s"} ({formatBytes(Number(imp.drive.manifestBytes))}).
                        {deferredBytes > 0 && ` Note: ${formatBytes(deferredBytes)} of exclusive chunks sit inside mixed stripes still holding shared chunks from other snapshots, so those Drive files stay until those other snapshots are also deleted.`}
                        {orphanBytes > 0 && ` Additionally, ${imp.drive.alreadyOrphanPacks} already-unreferenced pack${imp.drive.alreadyOrphanPacks === 1 ? "" : "s"} (${formatBytes(orphanBytes)}) from earlier pruned/failed runs will be cleaned up in the same sweep.`}
                      </>
                    ) : (
                      <>Drive packs stay on Google Drive for deduplication/resume. Unshared data is only reclaimed later if you run <strong>Prune &amp; GC</strong>.</>
                    )}
                  </p>

                  {imp.files.sampleAffected.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-[10px] font-medium text-[hsl(var(--muted-foreground))]">
                        Sample affected files ({imp.files.sampleAffected.length}{imp.files.onlyInThisPath + imp.files.differentVersion > imp.files.sampleAffected.length ? ` of ${(imp.files.onlyInThisPath + imp.files.differentVersion).toLocaleString()}` : ""}):
                      </p>
                      <ul className="max-h-32 overflow-y-auto rounded border bg-[hsl(var(--card))] divide-y font-mono text-[10px]">
                        {imp.files.sampleAffected.map((f) => (
                          <li key={`${f.kind}:${f.relativePath}`} className="px-2 py-1 flex items-center justify-between gap-2">
                            <span className="truncate">{f.relativePath}</span>
                            <span className={cn(
                              "shrink-0 px-1 rounded font-sans",
                              f.kind === "only_in_snapshot"
                                ? "bg-rose-500/12 text-rose-600 dark:text-rose-400"
                                : f.kind === "different_version"
                                  ? "bg-amber-500/12 text-amber-700 dark:text-amber-400"
                                  : "bg-blue-500/12 text-blue-600 dark:text-blue-400"
                            )}>
                              {f.kind === "only_in_snapshot" ? "lost" : f.kind === "different_version" ? "alt version" : "renamed"}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                onClick={() => void runSnapshotDeleteDryRun()}
                disabled={deleteSnapModal.busy || deleteSnapModal.impactLoading}
                className="px-3 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))] flex items-center gap-1.5 disabled:opacity-50"
              >
                {deleteSnapModal.impactLoading ? <Loader2 size={12} className="animate-spin" /> : <SearchCheck size={13} />}
                {deleteSnapModal.impact ? "Re-run Dry Run" : "Dry Run (Preview Impact)"}
              </button>
              <div className="flex items-center gap-2">
                <button onClick={() => setDeleteSnapModal(null)} disabled={deleteSnapModal.busy} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
                <button onClick={() => void confirmDeleteSnapshot()} disabled={deleteSnapModal.busy} className="px-4 py-1.5 bg-rose-600 text-white rounded-lg font-medium flex items-center gap-1.5 disabled:opacity-50">
                  {deleteSnapModal.busy && <Loader2 size={12} className="animate-spin" />} Delete Snapshot
                </button>
              </div>
            </div>
          </div>
        )}
      </Dialog>

      {/* Pool Member Limits Modal */}
      <Dialog open={Boolean(limitsModal)} onClose={() => { if (!limitsModal?.busy) setLimitsModal(null); }} title={limitsModal ? `Limits — ${limitsModal.member.driveAccount.label}` : "Limits"}>
        {limitsModal && (
          <div className="space-y-3 text-xs">
            <p className="text-[hsl(var(--muted-foreground))]">Reserve free space for Gmail/Photos and optional global backup caps across <strong>all</strong> Vaults sharing this Google account.</p>
            <div>
              <label className="font-medium block mb-1">Keep free for Gmail (GB)</label>
              <input type="number" min={0} step={0.5} value={limitsModal.keepFreeGb} onChange={(e) => setLimitsModal((l) => (l ? { ...l, keepFreeGb: e.target.value } : null))} className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium block mb-1">Global max backup % (1–100, blank = none)</label>
              <input type="number" min={1} max={100} value={limitsModal.maxPct} onChange={(e) => setLimitsModal((l) => (l ? { ...l, maxPct: e.target.value } : null))} placeholder="No % cap" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div>
              <label className="font-medium block mb-1">Global max backup GB (blank = none)</label>
              <input type="number" min={0} step={0.5} value={limitsModal.maxGb} onChange={(e) => setLimitsModal((l) => (l ? { ...l, maxGb: e.target.value } : null))} placeholder="No fixed GB cap" className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg" />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setLimitsModal(null)} disabled={limitsModal.busy} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
              <button onClick={() => void saveMemberLimits()} disabled={limitsModal.busy} className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium flex items-center gap-1.5">
                {limitsModal.busy && <Loader2 size={12} className="animate-spin" />} Save Limits
              </button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Snapshot Browser Modal */}
      <Dialog open={Boolean(openSnap)} onClose={() => setOpenSnap(null)} title={openSnap ? `Snapshot ${openSnap.policy?.name ? `· ${openSnap.policy.name} · ` : ""}${new Date(openSnap.createdAt).toLocaleString()}` : "Snapshot"} wide>
        {openSnap && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[160px]">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
                <input
                  value={snapSearch}
                  onChange={(e) => setSnapSearch(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") void loadSnapshotEntries(openSnap, snapChangeFilter ? snapParent : "", snapSearch, snapChangeFilter, 0); }}
                  placeholder="Search snapshot files…"
                  className="w-full pl-8 pr-2.5 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
                />
              </div>
              <select
                value={snapChangeFilter}
                onChange={(e) => {
                  const v = e.target.value;
                  setSnapChangeFilter(v);
                  const nextParent = v === "" ? "" : snapParent;
                  void loadSnapshotEntries(openSnap, nextParent, snapSearch, v, 0);
                }}
                className="px-2 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
              >
                <option value="">All changes</option>
                <option value="ADDED">Added</option>
                <option value="MODIFIED">Modified</option>
                <option value="UNCHANGED">Unchanged</option>
              </select>
              <button onClick={() => void loadSnapshotEntries(openSnap, snapChangeFilter ? snapParent : "", snapSearch, snapChangeFilter, 0)} className="px-3 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))]">Apply</button>
            </div>
            {snapRoots.length > 1 && !snapSearch && !snapChangeFilter && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-[hsl(var(--muted-foreground))]">Snapshot roots:</span>
                {snapRoots.map((rp) => (
                  <button key={rp} onClick={() => void loadSnapshotEntries(openSnap, rp, "", "", 0)} className="px-2 py-0.5 rounded bg-[hsl(var(--accent))] hover:bg-[hsl(var(--primary)/0.15)] font-mono">/{rp}</button>
                ))}
              </div>
            )}
            {snapParent && !snapSearch && !snapChangeFilter && !(snapRoots.length === 1 && snapParent === snapRoots[0]) && (
              <button onClick={() => void loadSnapshotEntries(openSnap, snapParent.includes("/") ? snapParent.slice(0, snapParent.lastIndexOf("/")) : "", "", "", 0)} className="text-[hsl(var(--primary))] hover:underline">
                ← Up from /{snapParent}
              </button>
            )}
            <div className="border rounded-xl max-h-[50vh] overflow-y-auto divide-y">
              {snapLoading ? (
                <div className="py-10 flex justify-center"><Loader2 size={18} className="animate-spin" /></div>
              ) : snapEntries.length === 0 ? (
                <p className="py-8 text-center text-[hsl(var(--muted-foreground))]">No matching entries.</p>
              ) : (
                snapEntries.map((e) => (
                  <div key={e.id} className="px-3 py-2 flex items-center justify-between gap-2">
                    <button onClick={() => e.type === "DIRECTORY" && void loadSnapshotEntries(openSnap, e.relativePath, "", "", 0)} className="truncate text-left flex-1 hover:underline flex items-center gap-1.5">
                      {e.type === "DIRECTORY" ? <FolderOpen size={13} className="text-sky-500 shrink-0" /> : <HardDrive size={12} className="text-[hsl(var(--muted-foreground))] shrink-0" />}
                      <span className="truncate">{appliedSnapSearch || appliedSnapFilter ? e.relativePath : e.name}</span>
                    </button>
                    {e.type === "FILE" && <span className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums shrink-0">{formatBytes(Number(e.size || 0))}</span>}
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--accent))] shrink-0">{e.changeKind}</span>
                    <button onClick={() => openRestoreModal(openSnap, e.relativePath, e.type === "FILE" ? Number(e.size || 0) : null)} className="px-2 py-1 rounded border hover:bg-[hsl(var(--accent))] shrink-0">Restore…</button>
                  </div>
                ))
              )}
            </div>
            {snapTotal > 150 && (
              <div className="flex items-center justify-between pt-1">
                <span className="text-[hsl(var(--muted-foreground))]">Showing {snapOffset + 1}–{Math.min(snapTotal, snapOffset + snapEntries.length)} of {snapTotal}</span>
                <div className="flex gap-1.5">
                  <button disabled={snapLoading || snapOffset === 0} onClick={() => void loadSnapshotEntries(openSnap, snapParent, appliedSnapSearch, appliedSnapFilter, Math.max(0, snapOffset - 150))} className="px-2.5 py-1 border rounded disabled:opacity-40">Prev</button>
                  <button disabled={snapLoading || snapOffset + 150 >= snapTotal} onClick={() => void loadSnapshotEntries(openSnap, snapParent, appliedSnapSearch, appliedSnapFilter, snapOffset + 150)} className="px-2.5 py-1 border rounded disabled:opacity-40">Next</button>
                </div>
              </div>
            )}
          </div>
        )}
      </Dialog>

      {/* Restore Options Dialog (3 targets: Local SSD | Google Drive | This Device) */}
      <Dialog open={Boolean(restoreTarget)} onClose={() => { if (!restoreSubmitting) setRestoreTarget(null); }} title={restoreTarget?.relativePath ? `Restore "${restoreTarget.relativePath}"` : "Restore entire snapshot"} wide>
        {restoreTarget && (() => {
          const targetRepo = repos.find((r) => r.id === restoreTarget.snap.repositoryId);
          const needsPassphrase = Boolean(targetRepo?.encryptionEnabled && targetRepo.encryptionKeyMode === "PASSPHRASE_ONLY");
          const rawSnapBytes = Number(restoreTarget.snap.rawBytes ?? 0);
          return (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-[hsl(var(--accent))]">
                {([
                  ["SSD", "Local SSD", HardDrive],
                  ["GDRIVE", "Google Drive", Cloud],
                  ["DEVICE", "This Device", Laptop],
                ] as const).map(([val, label, Icon]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setRestoreTarget((t) => (t ? { ...t, target: val } : null))}
                    className={cn(
                      "flex items-center justify-center gap-1.5 py-2 px-2 rounded-lg font-medium transition-colors",
                      restoreTarget.target === val
                        ? "bg-[hsl(var(--card))] shadow-sm text-[hsl(var(--foreground))]"
                        : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                    )}
                  >
                    <Icon size={13} />
                    <span className="truncate">{label}</span>
                  </button>
                ))}
              </div>

              {restoreTarget.target === "SSD" && (
                <div className="space-y-3">
                  <p className="text-[hsl(var(--muted-foreground))]">
                    Restored files are SHA-256 verified before replacing anything (replaced files go to <Link href="/trash" className="text-[hsl(var(--primary))] hover:underline">Loom Trash</Link>) and indexed automatically so they appear in Files right away.
                  </p>
                  <div className="space-y-1.5">
                    <label className="font-medium block">Destination folder on Local SSD (leave empty for original path)</label>
                    <div className="flex gap-2">
                      <input
                        value={restoreTarget.destDir}
                        onChange={(e) => setRestoreTarget((t) => (t ? { ...t, destDir: e.target.value } : null))}
                        placeholder="Original location"
                        className="flex-1 px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg font-mono"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const p = await pickFolder({ title: "Choose restore destination", confirmLabel: "Use" });
                          if (p !== null) setRestoreTarget((t) => (t ? { ...t, destDir: p } : null));
                        }}
                        className="px-2.5 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))] shrink-0"
                      >
                        Browse…
                      </button>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={restoreTarget.replaceExisting}
                      onChange={(e) => setRestoreTarget((t) => (t ? { ...t, replaceExisting: e.target.checked } : null))}
                    />
                    Replace existing files (safely moves previous versions to Trash)
                  </label>
                </div>
              )}

              {restoreTarget.target === "GDRIVE" && (
                <div className="space-y-3">
                  <p className="text-[hsl(var(--muted-foreground))]">
                    Streams decrypted, SHA-256-verified files directly into a Google Drive folder in the background (resumable chunks, minimal RAM).
                  </p>
                  <div>
                    <label className="font-medium block mb-1">Destination Google Drive account</label>
                    {driveAccounts.filter((a) => a.status === "CONNECTED").length === 0 ? (
                      <div className="p-2.5 rounded-lg border text-[hsl(var(--muted-foreground))]">
                        No connected Google Drives available — <Link href="/drive" className="text-[hsl(var(--primary))] hover:underline">connect or reconnect one</Link>.
                      </div>
                    ) : (
                      <select
                        value={restoreTarget.driveAccountId}
                        onChange={(e) => setRestoreTarget((t) => (t ? { ...t, driveAccountId: e.target.value, folderId: "root", folderName: "My Drive" } : null))}
                        className="w-full px-2.5 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
                      >
                        {driveAccounts.map((a) => (
                          <option key={a.id} value={a.id} disabled={a.status !== "CONNECTED"}>
                            {a.label} ({a.email}){a.status !== "CONNECTED" ? ` — ${a.status}` : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div>
                    <label className="font-medium block mb-1">Destination folder</label>
                    <div className="flex items-center gap-2">
                      <span className="flex-1 px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg truncate">{restoreTarget.folderName}</span>
                      <button
                        type="button"
                        disabled={!restoreTarget.driveAccountId}
                        onClick={() => setPickRestoreDriveFolder(true)}
                        className="px-2.5 py-1.5 border rounded-lg hover:bg-[hsl(var(--accent))] shrink-0 disabled:opacity-50"
                      >
                        Browse…
                      </button>
                    </div>
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer p-2.5 rounded-lg bg-[hsl(var(--accent)/0.45)] border">
                    <input
                      type="checkbox"
                      checked={restoreTarget.encrypt}
                      onChange={(e) => setRestoreTarget((t) => (t ? { ...t, encrypt: e.target.checked } : null))}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="font-semibold flex items-center gap-1"><Lock size={11} className="text-emerald-500" /> Re-encrypt as .lmenc on Google Drive</span>
                      <span className="block text-[11px] text-[hsl(var(--muted-foreground))] mt-0.5">
                        Unchecked by default so restored files can be opened in drive.google.com. Enable to store them AES-256-GCM encrypted (viewable inside Loom only).
                      </span>
                    </span>
                  </label>
                </div>
              )}

              {restoreTarget.target === "DEVICE" && (
                <div className="space-y-3">
                  <p className="text-[hsl(var(--muted-foreground))]">
                    Streams decrypted files directly to your PC or smartphone browser (direct file download for 1 file, or streaming ZIP64 for folders).
                  </p>
                  {((!restoreTarget.relativePath && rawSnapBytes > 2 * 1024 ** 3) || (restoreTarget.subfolderBytes !== null && restoreTarget.subfolderBytes > 2 * 1024 ** 3)) && (
                    <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 flex items-start gap-2">
                      <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                      <span>
                        This download is {formatBytes(restoreTarget.subfolderBytes ?? rawSnapBytes)}. Browser downloads stop if your tab closes or connection drops — for very large folders, <strong>Local SSD</strong> or <strong>Google Drive</strong> restore is more reliable.
                      </span>
                    </div>
                  )}
                </div>
              )}

              {needsPassphrase && (
                <div>
                  <label className="font-medium block mb-1">Vault passphrase (required to decrypt)</label>
                  <input
                    type="password"
                    value={restoreTarget.passphrase}
                    onChange={(e) => setRestoreTarget((t) => (t ? { ...t, passphrase: e.target.value } : null))}
                    placeholder="Enter vault passphrase"
                    className="w-full px-3 py-1.5 bg-[hsl(var(--accent))] border rounded-lg"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button onClick={() => setRestoreTarget(null)} disabled={restoreSubmitting} className="px-3 py-1.5 rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
                <button
                  onClick={() => void submitRestore()}
                  disabled={restoreSubmitting || (restoreTarget.target === "GDRIVE" && !restoreTarget.driveAccountId) || (needsPassphrase && !restoreTarget.passphrase)}
                  className="px-4 py-1.5 bg-[hsl(var(--primary))] text-white rounded-lg font-medium flex items-center gap-1.5 disabled:opacity-50"
                >
                  {restoreSubmitting ? <Loader2 size={12} className="animate-spin" /> : restoreTarget.target === "DEVICE" ? <Download size={12} /> : <RotateCcw size={12} />}
                  {restoreTarget.target === "DEVICE" ? "Download Now" : restoreTarget.target === "GDRIVE" ? "Restore to Drive" : "Start Restore"}
                </button>
              </div>
            </div>
          );
        })()}
      </Dialog>

      {pickRestoreDriveFolder && restoreTarget?.driveAccountId && (
        <DriveFolderPicker
          accountId={restoreTarget.driveAccountId}
          title="Choose Google Drive destination folder"
          onCancel={() => setPickRestoreDriveFolder(false)}
          onPick={(fid, fname) => {
            setRestoreTarget((t) => (t ? { ...t, folderId: fid, folderName: fname } : null));
            setPickRestoreDriveFolder(false);
          }}
        />
      )}
    </div>
  );
}
