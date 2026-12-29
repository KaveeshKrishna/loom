"use client";

/**
 * BackupMap — interactive 4-column `@xyflow/react` topology map showing
 * Local SSD Folders → Policies → Vaults → Google Drives, with hover path
 * tracing, proportional edges, active-run pulses, unprotected folder CTAs,
 * and a mobile-friendly summary fallback.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  type Node,
  type Edge,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { FolderOpen, ArchiveRestore, ShieldCheck, AlertTriangle, Plus, Loader2, X, ExternalLink, Lock, Layers } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { DriveAvatar } from "@/components/gdrive/DriveAvatar";

export interface TopologyData {
  folders: { path: string; name: string; fileCount: number; rawBytes: string; coverage: "COVERED" | "PARTIAL" | "UNPROTECTED"; policyIds: string[] }[];
  policies: { id: string; name: string; repositoryId: string; scopeMode: string; scheduleMode: string; priority: number; enabled: boolean; autoPruneAfterBackup: boolean; active: boolean; lastSnapshotStatus: string | null; lastSnapshotBytes: string; lastSnapshotAt: string | null }[];
  repos: { id: string; name: string; redundancyMode: string; dataShards: number; parityShards: number; encryptionEnabled: boolean; encryptionKeyMode: string; compressionCodec: string; snapshotCount: number; packCount: number; degradedStripes: number; active: boolean; pool: { driveAccountId: string; state: string; usedByBackupBytes: string; keepFreeBytes: string; maxBackupPercent: number | null; packCount: number }[] }[];
  drives: { id: string; label: string; email: string | null; avatarUrl: string | null; color: string; status: string; quotaLimitBytes: string | null; quotaUsedBytes: string; globalBackupUsedBytes: string; active: boolean }[];
  activeRuns: { id: string; kind: string; status: string; progress: number; repositoryId: string; policyId: string | null }[];
}

type NodeMeta = {
  kind: "folder" | "policy" | "repo" | "drive";
  title: string;
  subtitle: string;
  dimmed: boolean;
  highlighted: boolean;
  coverage?: "COVERED" | "PARTIAL" | "UNPROTECTED";
  folderPath?: string;
  active?: boolean;
  degraded?: number;
  state?: string;
  avatar?: { id: string; label: string; color: string; avatarUrl: string | null };
  bars?: { otherPct: number; backupPct: number; freePct: number };
  onProtect?: (folderPath: string) => void;
};

function FolderCard({ data }: NodeProps<Node<NodeMeta>>) {
  const isUnprotected = data.coverage === "UNPROTECTED";
  const isPartial = data.coverage === "PARTIAL";
  return (
    <div
      className={cn(
        "w-52 rounded-xl border p-2.5 bg-[hsl(var(--card))] shadow-sm transition-all text-xs",
        isUnprotected && "border-dashed border-amber-500/70 bg-amber-500/5",
        isPartial && "border-sky-500/60",
        data.highlighted && "ring-2 ring-[hsl(var(--primary))]",
        data.dimmed && "opacity-25"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <FolderOpen size={13} className={isUnprotected ? "text-amber-500 shrink-0" : "text-sky-500 shrink-0"} />
          <span className="font-semibold truncate">{data.title}</span>
        </div>
        <span
          className={cn(
            "text-[9px] px-1.5 py-0.5 rounded-full font-medium shrink-0",
            isUnprotected ? "bg-amber-500/15 text-amber-700 dark:text-amber-400" : isPartial ? "bg-sky-500/15 text-sky-600" : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
          )}
        >
          {isUnprotected ? "Not backed up" : isPartial ? "Partial" : "Protected"}
        </span>
      </div>
      <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1 tabular-nums">{data.subtitle}</p>
      {isUnprotected && data.onProtect && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            data.onProtect?.(data.folderPath ?? "");
          }}
          className="mt-2 w-full py-1 rounded-md text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 flex items-center justify-center gap-1"
        >
          <Plus size={11} /> Protect folder
        </button>
      )}
      {!isUnprotected && (
        <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[hsl(var(--primary))]" />
      )}
    </div>
  );
}

function PolicyCard({ data }: NodeProps<Node<NodeMeta>>) {
  return (
    <div
      className={cn(
        "w-52 rounded-xl border p-2.5 bg-[hsl(var(--card))] shadow-sm transition-all text-xs",
        data.active && "border-sky-500",
        data.highlighted && "ring-2 ring-[hsl(var(--primary))]",
        data.dimmed && "opacity-25"
      )}
    >
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-sky-500" />
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold truncate flex items-center gap-1">
          <ShieldCheck size={13} className="text-[hsl(var(--primary))] shrink-0" />
          <span className="truncate">{data.title}</span>
        </span>
        {data.active && <Loader2 size={11} className="animate-spin text-sky-500 shrink-0" />}
      </div>
      <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1 truncate">{data.subtitle}</p>
      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[hsl(var(--primary))]" />
    </div>
  );
}

function RepoCard({ data }: NodeProps<Node<NodeMeta>>) {
  return (
    <div
      className={cn(
        "w-56 rounded-xl border-2 p-3 bg-[hsl(var(--card))] shadow-md transition-all text-xs",
        data.degraded && data.degraded > 0 ? "border-amber-500/70" : "border-[hsl(var(--primary)/0.45)]",
        data.highlighted && "ring-2 ring-[hsl(var(--primary))]",
        data.dimmed && "opacity-25"
      )}
    >
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-[hsl(var(--primary))]" />
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold flex items-center gap-1.5 min-w-0">
          <ArchiveRestore size={14} className="text-[hsl(var(--primary))] shrink-0" />
          <span className="truncate">{data.title}</span>
        </span>
        <Lock size={11} className="text-emerald-500 shrink-0" />
      </div>
      <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1">{data.subtitle}</p>
      {Boolean(data.degraded && data.degraded > 0) && (
        <p className="mt-1.5 text-[10px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
          <AlertTriangle size={11} /> {data.degraded} degraded stripe(s)
        </p>
      )}
      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-emerald-500" />
    </div>
  );
}

function DriveCard({ data }: NodeProps<Node<NodeMeta>>) {
  return (
    <div
      className={cn(
        "w-56 rounded-xl border p-2.5 bg-[hsl(var(--card))] shadow-sm transition-all text-xs",
        data.state === "OFFLINE" && "opacity-65 border-rose-500/40",
        data.state === "DRAINING" && "border-amber-500/70",
        data.highlighted && "ring-2 ring-[hsl(var(--primary))]",
        data.dimmed && "opacity-25"
      )}
    >
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-emerald-500" />
      <div className="flex items-center gap-2 min-w-0">
        {data.avatar && (
          <DriveAvatar accountId={data.avatar.id} label={data.avatar.label} color={data.avatar.color} avatarUrl={data.avatar.avatarUrl} size="sm" />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-semibold truncate">{data.title}</p>
          <p className="text-[10px] text-[hsl(var(--muted-foreground))] truncate tabular-nums">{data.subtitle}</p>
        </div>
      </div>
      {data.bars && (
        <div className="mt-2 h-2 rounded-full bg-[hsl(var(--muted))] overflow-hidden flex">
          <div className="bg-slate-400 h-full" style={{ width: `${data.bars.otherPct}%` }} />
          <div className="bg-[hsl(var(--primary))] h-full" style={{ width: `${data.bars.backupPct}%` }} />
        </div>
      )}
    </div>
  );
}

const NODE_TYPES = { folder: FolderCard, policy: PolicyCard, repo: RepoCard, drive: DriveCard };

export function BackupMap({
  onProtectFolder,
  onJumpTab,
}: {
  onProtectFolder: (folderPath: string) => void;
  onJumpTab: (tab: "repos" | "policies" | "snapshots" | "runs") => void;
}) {
  const [data, setData] = useState<TopologyData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showMobileCanvas, setShowMobileCanvas] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch("/api/backups/topology", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load backup map");
      setData(await res.json());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const { nodes, edges, adjacency } = useMemo(() => {
    if (!data) return { nodes: [] as Node<NodeMeta>[], edges: [] as Edge[], adjacency: new Map<string, Set<string>>() };
    const adj = new Map<string, Set<string>>();
    const link = (a: string, b: string) => {
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    };

    const rawEdges: { id: string; source: string; target: string; bytes: number; animated: boolean; color: string }[] = [];
    for (const f of data.folders) {
      const fId = `f:${f.path}`;
      for (const pid of f.policyIds) {
        const pId = `p:${pid}`;
        const pol = data.policies.find((x) => x.id === pid);
        rawEdges.push({
          id: `e:${fId}->${pId}`,
          source: fId,
          target: pId,
          bytes: Number(f.rawBytes || 0),
          animated: Boolean(pol?.active),
          color: "#0ea5e9",
        });
        link(fId, pId);
      }
    }
    for (const p of data.policies) {
      const pId = `p:${p.id}`;
      const rId = `r:${p.repositoryId}`;
      rawEdges.push({
        id: `e:${pId}->${rId}`,
        source: pId,
        target: rId,
        bytes: Number(p.lastSnapshotBytes || 0),
        animated: p.active,
        color: "#6366f1",
      });
      link(pId, rId);
    }
    for (const r of data.repos) {
      const rId = `r:${r.id}`;
      for (const m of r.pool) {
        const dId = `d:${m.driveAccountId}`;
        rawEdges.push({
          id: `e:${rId}->${dId}`,
          source: rId,
          target: dId,
          bytes: Number(m.usedByBackupBytes || 0),
          animated: r.active || m.state === "DRAINING",
          color: m.state === "OFFLINE" ? "#f43f5e" : m.state === "DRAINING" ? "#f59e0b" : "#10b981",
        });
        link(rId, dId);
      }
    }

    // BFS from hovered node to highlight connected upstream/downstream paths.
    const focusSet = new Set<string>();
    if (hoveredId) {
      const queue = [hoveredId];
      focusSet.add(hoveredId);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!focusSet.has(nxt)) {
            focusSet.add(nxt);
            queue.push(nxt);
          }
        }
      }
    }

    const rowGap = 96;
    const xCols = [20, 290, 560, 860];
    const outNodes: Node<NodeMeta>[] = [];

    data.folders.forEach((f, i) => {
      const id = `f:${f.path}`;
      outNodes.push({
        id,
        type: "folder",
        position: { x: xCols[0], y: i * (f.coverage === "UNPROTECTED" ? 116 : rowGap) },
        data: {
          kind: "folder",
          title: f.name,
          subtitle: `${f.fileCount.toLocaleString()} file(s) · ${formatBytes(Number(f.rawBytes))}`,
          coverage: f.coverage,
          folderPath: f.path,
          onProtect: onProtectFolder,
          highlighted: hoveredId === id,
          dimmed: Boolean(hoveredId && !focusSet.has(id)),
        },
      });
    });

    data.policies.forEach((p, i) => {
      const id = `p:${p.id}`;
      outNodes.push({
        id,
        type: "policy",
        position: { x: xCols[1], y: i * rowGap + 20 },
        data: {
          kind: "policy",
          title: p.name,
          subtitle: `${p.scheduleMode}${p.priority !== 0 ? ` · Priority ${p.priority}` : ""}${p.autoPruneAfterBackup ? " · Auto-prune" : ""}`,
          active: p.active,
          highlighted: hoveredId === id,
          dimmed: Boolean(hoveredId && !focusSet.has(id)),
        },
      });
    });

    data.repos.forEach((r, i) => {
      const id = `r:${r.id}`;
      const modeLabel =
        r.redundancyMode === "REED_SOLOMON" ? `RS ${r.dataShards}+${r.parityShards}` : r.redundancyMode === "XOR_PARITY" ? `XOR ${r.dataShards}+1` : r.redundancyMode === "MIRROR_2X" ? "Mirror 2×" : "None 1×";
      outNodes.push({
        id,
        type: "repo",
        position: { x: xCols[2], y: i * 130 + 30 },
        data: {
          kind: "repo",
          title: r.name,
          subtitle: `${modeLabel} · ${r.packCount} packs · ${r.snapshotCount} snaps`,
          degraded: r.degradedStripes,
          active: r.active,
          highlighted: hoveredId === id,
          dimmed: Boolean(hoveredId && !focusSet.has(id)),
        },
      });
    });

    data.drives.forEach((d, i) => {
      const id = `d:${d.id}`;
      const lim = Number(d.quotaLimitBytes ?? 0);
      const totalUsed = Number(d.quotaUsedBytes ?? 0);
      const bak = Number(d.globalBackupUsedBytes ?? 0);
      const other = Math.max(0, totalUsed - bak);
      const memberStates = data.repos.flatMap((r) => r.pool.filter((m) => m.driveAccountId === d.id).map((m) => m.state));
      const state = memberStates.includes("DRAINING") ? "DRAINING" : memberStates.every((s) => s === "OFFLINE") ? "OFFLINE" : "ACTIVE";
      outNodes.push({
        id,
        type: "drive",
        position: { x: xCols[3], y: i * 102 + 20 },
        data: {
          kind: "drive",
          title: d.label,
          subtitle: `${formatBytes(bak)} backups${lim > 0 ? ` / ${formatBytes(lim)}` : ""}`,
          state,
          avatar: { id: d.id, label: d.label, color: d.color, avatarUrl: d.avatarUrl },
          bars: lim > 0 ? { otherPct: Math.min(100, (other / lim) * 100), backupPct: Math.min(100, (bak / lim) * 100), freePct: 0 } : undefined,
          highlighted: hoveredId === id,
          dimmed: Boolean(hoveredId && !focusSet.has(id)),
        },
      });
    });

    const maxBytes = Math.max(1, ...rawEdges.map((e) => e.bytes));
    const outEdges: Edge[] = rawEdges.map((e) => {
      const isFocus = !hoveredId || (focusSet.has(e.source) && focusSet.has(e.target));
      const width = 1.5 + Math.min(4.5, Math.sqrt(e.bytes / maxBytes) * 4.5);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        animated: e.animated,
        style: {
          stroke: e.color,
          strokeWidth: width,
          opacity: isFocus ? 0.85 : 0.12,
        },
      };
    });

    return { nodes: outNodes, edges: outEdges, adjacency: adj };
  }, [data, hoveredId, onProtectFolder]);

  const selectedDetail = useMemo(() => {
    if (!data || !selectedId) return null;
    if (selectedId.startsWith("f:")) {
      const f = data.folders.find((x) => `f:${x.path}` === selectedId);
      return f ? { kind: "folder" as const, item: f } : null;
    }
    if (selectedId.startsWith("p:")) {
      const p = data.policies.find((x) => `p:${x.id}` === selectedId);
      return p ? { kind: "policy" as const, item: p } : null;
    }
    if (selectedId.startsWith("r:")) {
      const r = data.repos.find((x) => `r:${x.id}` === selectedId);
      return r ? { kind: "repo" as const, item: r } : null;
    }
    if (selectedId.startsWith("d:")) {
      const d = data.drives.find((x) => `d:${x.id}` === selectedId);
      return d ? { kind: "drive" as const, item: d } : null;
    }
    return null;
  }, [data, selectedId]);

  void adjacency;

  if (loading) {
    return <div className="py-16 flex justify-center"><Loader2 size={22} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>;
  }
  if (error || !data) {
    return (
      <div className="border rounded-xl p-6 text-center text-xs text-rose-500">
        {error ?? "Could not render Backup Map."}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[hsl(var(--muted-foreground))]">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Protected</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-sky-500" /> Partial</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm border border-dashed border-amber-500 bg-amber-500/20" /> Not backed up</span>
          <span className="flex items-center gap-1.5"><Layers size={12} /> Hover any card to trace path · Postgres-only (0 SSD reads)</span>
        </div>
        <button
          type="button"
          onClick={() => setShowMobileCanvas((v) => !v)}
          className="md:hidden px-2.5 py-1 border rounded-lg text-[11px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
        >
          {showMobileCanvas ? "Show summary list" : "Show zoomable map"}
        </button>
      </div>

      {/* Mobile summary list (avoids cramped horizontal graph scrolling by default on 390px) */}
      <div className={cn("space-y-3 md:hidden", showMobileCanvas && "hidden")}>
        {data.folders.map((f) => (
          <div key={f.path || "root"} className={cn("border rounded-xl p-3 bg-[hsl(var(--card))] text-xs flex items-center justify-between gap-2", f.coverage === "UNPROTECTED" && "border-dashed border-amber-500/70")}>
            <div className="min-w-0">
              <p className="font-semibold truncate">{f.name}</p>
              <p className="text-[11px] text-[hsl(var(--muted-foreground))]">{f.fileCount} files · {formatBytes(Number(f.rawBytes))} · {f.coverage}</p>
            </div>
            {f.coverage === "UNPROTECTED" ? (
              <button type="button" onClick={() => onProtectFolder(f.path)} className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium shrink-0">+ Protect</button>
            ) : (
              <button type="button" onClick={() => onJumpTab("policies")} className="px-2.5 py-1.5 rounded-lg border shrink-0">Policies</button>
            )}
          </div>
        ))}
        {data.drives.length > 0 && (
          <div className="border rounded-xl p-3 bg-[hsl(var(--card))] space-y-2 text-xs">
            <p className="font-semibold">Pooled Google Drives</p>
            {data.drives.map((d) => (
              <div key={d.id} className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <DriveAvatar accountId={d.id} label={d.label} color={d.color} avatarUrl={d.avatarUrl} size="sm" />
                  <span className="truncate">{d.label}</span>
                </div>
                <span className="text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums shrink-0">{formatBytes(Number(d.globalBackupUsedBytes))}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Interactive pan/zoom canvas */}
      <div className={cn("relative border rounded-2xl bg-[hsl(var(--card))] overflow-hidden h-[540px]", !showMobileCanvas && "hidden md:block")}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          minZoom={0.35}
          maxZoom={1.75}
          onNodeMouseEnter={(_e, n) => setHoveredId(n.id)}
          onNodeMouseLeave={() => setHoveredId(null)}
          onNodeClick={(_e, n) => setSelectedId(n.id)}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={22} size={1} />
          <Controls
            showInteractive={false}
            className="!bg-[hsl(var(--card))] !border !border-[hsl(var(--border))] !rounded-lg !overflow-hidden !shadow-md [&_button]:!bg-[hsl(var(--card))] [&_button]:!text-[hsl(var(--foreground))] [&_button]:!border-[hsl(var(--border))] [&_button:hover]:!bg-[hsl(var(--accent))] [&_svg]:!fill-current"
          />
          <MiniMap
            zoomable
            pannable
            nodeColor="hsl(var(--primary) / 0.5)"
            maskColor="hsl(var(--background) / 0.65)"
            className="!bg-[hsl(var(--card))] !border !border-[hsl(var(--border))] !rounded-lg"
          />
        </ReactFlow>

        {selectedDetail && (
          <div className="absolute right-3 top-3 w-72 max-w-[calc(100%-1.5rem)] bg-[hsl(var(--card))] border rounded-xl shadow-xl p-3.5 text-xs space-y-2 z-20">
            <div className="flex items-start justify-between gap-2">
              <p className="font-semibold text-sm truncate">
                {selectedDetail.kind === "folder" ? selectedDetail.item.name : selectedDetail.kind === "policy" ? selectedDetail.item.name : selectedDetail.kind === "repo" ? selectedDetail.item.name : selectedDetail.item.label}
              </p>
              <button onClick={() => setSelectedId(null)} className="p-0.5 rounded hover:bg-[hsl(var(--accent))]"><X size={13} /></button>
            </div>
            {selectedDetail.kind === "folder" && (
              <>
                <p className="text-[hsl(var(--muted-foreground))]">{selectedDetail.item.fileCount} files · {formatBytes(Number(selectedDetail.item.rawBytes))}</p>
                <p>Status: <strong>{selectedDetail.item.coverage}</strong></p>
                {selectedDetail.item.coverage === "UNPROTECTED" ? (
                  <button onClick={() => onProtectFolder(selectedDetail.item.path)} className="w-full py-1.5 rounded-lg bg-[hsl(var(--primary))] text-white font-medium">+ Protect folder</button>
                ) : (
                  <button onClick={() => onJumpTab("policies")} className="w-full py-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]">Open Policies</button>
                )}
              </>
            )}
            {selectedDetail.kind === "policy" && (
              <>
                <p className="text-[hsl(var(--muted-foreground))]">{selectedDetail.item.scopeMode} · {selectedDetail.item.scheduleMode}{selectedDetail.item.priority !== 0 ? ` · Priority ${selectedDetail.item.priority}` : ""}</p>
                <div className="flex gap-1.5">
                  <button onClick={() => onJumpTab("policies")} className="flex-1 py-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]">Edit Policy</button>
                  <button onClick={() => onJumpTab("snapshots")} className="flex-1 py-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]">Snapshots</button>
                </div>
              </>
            )}
            {selectedDetail.kind === "repo" && (
              <>
                <p className="text-[hsl(var(--muted-foreground))]">{selectedDetail.item.redundancyMode} · {selectedDetail.item.packCount} packs · {selectedDetail.item.snapshotCount} snapshots</p>
                <button onClick={() => onJumpTab("repos")} className="w-full py-1.5 rounded-lg border hover:bg-[hsl(var(--accent))]">Manage Pool</button>
              </>
            )}
            {selectedDetail.kind === "drive" && (
              <>
                <p className="text-[hsl(var(--muted-foreground))]">{selectedDetail.item.email}</p>
                <p>Backups across all Vaults: <strong>{formatBytes(Number(selectedDetail.item.globalBackupUsedBytes))}</strong></p>
                <Link href={`/drive/${encodeURIComponent(selectedDetail.item.id)}`} className="w-full py-1.5 rounded-lg border hover:bg-[hsl(var(--accent))] flex items-center justify-center gap-1">
                  Open in Google Drive <ExternalLink size={11} />
                </Link>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
