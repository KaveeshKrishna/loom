"use client";

import { useState } from "react";
import { ShieldAlert, ShieldCheck, HardDrive } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";

export type RedundancyMode = "NONE" | "MIRROR_2X" | "XOR_PARITY" | "REED_SOLOMON";

export interface RedundancyStats {
  label: string;
  dataShards: number;
  parityShards: number;
  totalDrives: number;
  minDrives: number;
  multiplier: number;
  overheadPct: number;
  efficiencyPct: number;
  survives: number;
  ramMb: number;
}

const PACK_MIB = 64;

export function computeRedundancyStats(
  mode: RedundancyMode,
  rawDataShards: number,
  rawParityShards: number
): RedundancyStats {
  if (mode === "NONE") {
    return {
      label: "None (1×)",
      dataShards: 1,
      parityShards: 0,
      totalDrives: 1,
      minDrives: 1,
      multiplier: 1,
      overheadPct: 0,
      efficiencyPct: 100,
      survives: 0,
      ramMb: PACK_MIB,
    };
  }
  if (mode === "MIRROR_2X") {
    return {
      label: "Mirror 2×",
      dataShards: 1,
      parityShards: 1,
      totalDrives: 2,
      minDrives: 2,
      multiplier: 2,
      overheadPct: 100,
      efficiencyPct: 50,
      survives: 1,
      ramMb: PACK_MIB * 2,
    };
  }
  if (mode === "XOR_PARITY") {
    const k = Math.max(2, Math.min(16, Math.round(rawDataShards || 4)));
    const multiplier = (k + 1) / k;
    return {
      label: `XOR ${k}+1`,
      dataShards: k,
      parityShards: 1,
      totalDrives: k + 1,
      minDrives: 2,
      multiplier,
      overheadPct: (1 / k) * 100,
      efficiencyPct: (k / (k + 1)) * 100,
      survives: 1,
      ramMb: PACK_MIB * (k + 1),
    };
  }
  const k = Math.max(2, Math.min(16, Math.round(rawDataShards || 4)));
  const m = Math.max(1, Math.min(6, Math.round(rawParityShards || 2)));
  const multiplier = (k + m) / k;
  return {
    label: `RS ${k}+${m}`,
    dataShards: k,
    parityShards: m,
    totalDrives: k + m,
    minDrives: 1 + m,
    multiplier,
    overheadPct: (m / k) * 100,
    efficiencyPct: (k / (k + m)) * 100,
    survives: m,
    ramMb: PACK_MIB * (k + m),
  };
}

const COMPARE_PRESETS: { mode: RedundancyMode; k: number; m: number }[] = [
  { mode: "NONE", k: 1, m: 0 },
  { mode: "MIRROR_2X", k: 1, m: 1 },
  { mode: "XOR_PARITY", k: 2, m: 1 },
  { mode: "XOR_PARITY", k: 4, m: 1 },
  { mode: "XOR_PARITY", k: 8, m: 1 },
  { mode: "REED_SOLOMON", k: 4, m: 2 },
];

export function RedundancyEstimator({
  mode,
  dataShards,
  parityShards,
  defaultSizeGb = 100,
}: {
  mode: RedundancyMode;
  dataShards: number;
  parityShards: number;
  defaultSizeGb?: number;
}) {
  const [sizeInput, setSizeInput] = useState(() => String(Math.max(1, Math.round(defaultSizeGb * 10) / 10)));
  const parsedGb = Number(sizeInput);
  const baseGb = Number.isFinite(parsedGb) && parsedGb > 0 ? parsedGb : 0;
  const baseBytes = baseGb * 1024 ** 3;
  const stats = computeRedundancyStats(mode, dataShards, parityShards);
  const overheadBytes = baseBytes * (stats.multiplier - 1);
  const totalBytes = baseBytes * stats.multiplier;
  const dataSharePct = stats.multiplier > 0 ? (1 / stats.multiplier) * 100 : 100;
  const overheadSharePct = Math.max(0, 100 - dataSharePct);

  const fmtPct = (v: number) => (Number.isInteger(v) ? `${v}%` : `${v.toFixed(1)}%`);
  const isPresetMatch = (p: (typeof COMPARE_PRESETS)[number]) =>
    p.mode === mode &&
    (mode === "NONE" || mode === "MIRROR_2X" || (p.k === stats.dataShards && (mode !== "REED_SOLOMON" || p.m === stats.parityShards)));

  return (
    <div className="border rounded-xl p-3 bg-[hsl(var(--accent)/0.3)] space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold">
          {stats.survives === 0 ? (
            <ShieldAlert size={14} className="text-rose-500 shrink-0" />
          ) : (
            <ShieldCheck size={14} className={cn("shrink-0", stats.survives >= 2 ? "text-sky-500" : "text-emerald-500")} />
          )}
          <span>Storage &amp; Safety Estimator — {stats.label}</span>
        </div>
        <label className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span>Sample data (GB):</span>
          <input
            type="number"
            min={0.1}
            step={1}
            value={sizeInput}
            onChange={(e) => setSizeInput(e.target.value)}
            className="w-20 px-2 py-0.5 bg-[hsl(var(--card))] border rounded text-[hsl(var(--foreground))] tabular-nums"
          />
        </label>
      </div>

      {/* Visual stacked bar: Unique data vs Redundancy overhead */}
      <div className="space-y-1.5">
        <div className="h-3.5 rounded-full bg-[hsl(var(--muted))] overflow-hidden flex">
          <div
            className="h-full bg-[hsl(var(--primary))] transition-all duration-200"
            style={{ width: `${dataSharePct}%` }}
            title={`Your data: ${formatBytes(baseBytes)} (${fmtPct(dataSharePct)})`}
          />
          {overheadSharePct > 0 && (
            <div
              className="h-full bg-amber-500/80 transition-all duration-200"
              style={{ width: `${overheadSharePct}%` }}
              title={`Redundancy overhead: ${formatBytes(overheadBytes)} (${fmtPct(overheadSharePct)} of total)`}
            />
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))] tabular-nums">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-sm bg-[hsl(var(--primary))]" />
              Data: <strong className="text-[hsl(var(--foreground))]">{formatBytes(baseBytes)}</strong>
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-sm bg-amber-500/80" />
              Redundancy: <strong className="text-[hsl(var(--foreground))]">+{formatBytes(overheadBytes)}</strong> ({fmtPct(stats.overheadPct)})
            </span>
          </div>
          <span className="flex items-center gap-1">
            <HardDrive size={11} />
            Total Drive space: <strong className="text-[hsl(var(--foreground))]">~{formatBytes(totalBytes)}</strong>
          </span>
        </div>
      </div>

      {/* Key metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
        <div className="p-2 rounded-lg bg-[hsl(var(--card))] border">
          <p className="text-[hsl(var(--muted-foreground))]">Efficiency</p>
          <p className="font-semibold text-sm tabular-nums">{fmtPct(stats.efficiencyPct)}</p>
        </div>
        <div className="p-2 rounded-lg bg-[hsl(var(--card))] border">
          <p className="text-[hsl(var(--muted-foreground))]">Safety</p>
          <p className={cn("font-semibold text-sm", stats.survives === 0 ? "text-rose-500" : stats.survives >= 2 ? "text-sky-600 dark:text-sky-400" : "text-emerald-600 dark:text-emerald-400")}>
            {stats.survives === 0 ? "0 lost Drives" : `${stats.survives} lost Drive${stats.survives === 1 ? "" : "s"}`}
          </p>
        </div>
        <div className="p-2 rounded-lg bg-[hsl(var(--card))] border">
          <p className="text-[hsl(var(--muted-foreground))]">Drives / stripe</p>
          <p className="font-semibold text-sm tabular-nums">
            {stats.totalDrives}{stats.minDrives < stats.totalDrives ? <span className="text-[10px] font-normal text-[hsl(var(--muted-foreground))]"> (min {stats.minDrives})</span> : null}
          </p>
        </div>
        <div className="p-2 rounded-lg bg-[hsl(var(--card))] border">
          <p className="text-[hsl(var(--muted-foreground))]">RAM / stripe</p>
          <p className="font-semibold text-sm tabular-nums">~{formatBytes(stats.ramMb * 1024 ** 2)}</p>
        </div>
      </div>

      {/* Compact comparison table */}
      <div className="overflow-x-auto">
        <table className="w-full text-[11px] tabular-nums border-collapse">
          <thead>
            <tr className="text-[hsl(var(--muted-foreground))] border-b">
              <th className="text-left font-medium py-1 pr-2">Mode</th>
              <th className="text-right font-medium py-1 px-2">Final size</th>
              <th className="text-right font-medium py-1 px-2">Overhead</th>
              <th className="text-right font-medium py-1 px-2">Efficiency</th>
              <th className="text-right font-medium py-1 px-2">Survives</th>
              <th className="text-right font-medium py-1 pl-2">Drives</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[hsl(var(--border)/0.6)]">
            {COMPARE_PRESETS.map((p) => {
              const s = computeRedundancyStats(p.mode, p.k, p.m);
              const active = isPresetMatch(p);
              return (
                <tr key={s.label} className={cn(active && "bg-[hsl(var(--primary)/0.1)] font-semibold")}>
                  <td className="py-1 pr-2 whitespace-nowrap">{s.label}{active ? " •" : ""}</td>
                  <td className="py-1 px-2 text-right whitespace-nowrap">~{formatBytes(baseBytes * s.multiplier)}</td>
                  <td className="py-1 px-2 text-right whitespace-nowrap">+{fmtPct(s.overheadPct)}</td>
                  <td className="py-1 px-2 text-right whitespace-nowrap">{fmtPct(s.efficiencyPct)}</td>
                  <td className="py-1 px-2 text-right whitespace-nowrap">{s.survives} Drive{s.survives === 1 ? "" : "s"}</td>
                  <td className="py-1 pl-2 text-right whitespace-nowrap">{s.totalDrives}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-[10px] text-[hsl(var(--muted-foreground))]">
        Estimate applies to data <strong>after</strong> deduplication &amp; compression (already-compressed media like MP4/JPG shrinks little). Add ~1% for pack framing &amp; recovery manifests.
      </p>
    </div>
  );
}
