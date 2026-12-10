/**
 * hardware.ts — adaptive hardware detection for loom-scanner.
 * Mirrors web/lib/hardware.ts so scanner and web auto-tune uniformly on
 * both fresh installs and upgraded servers without manual configuration.
 */
import fs from "fs";
import os from "os";
import { prisma } from "./common.js";

export type HardwareTier = "low" | "medium" | "high";
export type ProfilePreset = "auto" | "eco" | "balanced" | "fast";
export type EffectiveProfile = "eco" | "balanced" | "fast";

export interface HardwareLimits {
  workerConcurrency: number;
  sharpThreads: number;
  sharpCacheMb: number;
  ffmpegThreads: number;
  jobDelayMs: number;
  uploadSettleMs: number;
  nicePriority: boolean;
}

export interface HardwareConfig {
  cpuCount: number;
  ramMb: number;
  detectedTier: HardwareTier;
  selectedProfile: ProfilePreset;
  effectiveProfile: EffectiveProfile;
  limits: HardwareLimits;
}

const VALID_PRESETS = new Set<ProfilePreset>(["auto", "eco", "balanced", "fast"]);

function readTrimmed(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

export function detectCpuCount(): number {
  const hostCpus = Math.max(1, os.cpus().length || 1);
  const v2 = readTrimmed("/sys/fs/cgroup/cpu.max");
  if (v2) {
    const [q, p] = v2.split(/\s+/);
    const quota = q === "max" ? NaN : Number(q);
    const period = Number(p);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.max(1, Math.min(hostCpus, Math.round((quota / period) * 10) / 10));
    }
  }
  const quota = Number(readTrimmed("/sys/fs/cgroup/cpu/cpu.cfs_quota_us") ?? "-1");
  const period = Number(readTrimmed("/sys/fs/cgroup/cpu/cpu.cfs_period_us") ?? "-1");
  if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
    return Math.max(1, Math.min(hostCpus, Math.round((quota / period) * 10) / 10));
  }
  return hostCpus;
}

export function detectRamMb(): number {
  const hostMb = Math.max(256, Math.round(os.totalmem() / (1024 * 1024)));
  for (const p of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    const raw = readTrimmed(p);
    if (!raw || raw === "max") continue;
    const bytes = Number(raw);
    if (Number.isFinite(bytes) && bytes > 0 && bytes < Number.MAX_SAFE_INTEGER / 2) {
      const mb = Math.round(bytes / (1024 * 1024));
      if (mb > 64 && mb < hostMb) return mb;
    }
  }
  return hostMb;
}

function parsePreset(raw: unknown): ProfilePreset {
  return typeof raw === "string" && VALID_PRESETS.has(raw as ProfilePreset) ? (raw as ProfilePreset) : "auto";
}

function envPositiveInt(name: string, min: number, max: number): number | null {
  const raw = process.env[name];
  if (!raw || raw.trim().toLowerCase() === "auto") return null;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

export function computeConfig(selected: ProfilePreset = "auto"): HardwareConfig {
  const cpuCount = detectCpuCount();
  const ramMb = detectRamMb();
  const detectedTier: HardwareTier = cpuCount <= 2 || ramMb <= 3072 ? "low" : cpuCount <= 6 && ramMb <= 10240 ? "medium" : "high";
  const effectiveProfile: EffectiveProfile =
    selected !== "auto" ? selected : detectedTier === "low" ? "eco" : detectedTier === "medium" ? "balanced" : "fast";

  const defaults: Record<EffectiveProfile, HardwareLimits> = {
    eco: { workerConcurrency: 1, sharpThreads: 1, sharpCacheMb: 32, ffmpegThreads: 1, jobDelayMs: 250, uploadSettleMs: 8000, nicePriority: true },
    balanced: { workerConcurrency: 2, sharpThreads: 2, sharpCacheMb: 64, ffmpegThreads: 2, jobDelayMs: 100, uploadSettleMs: 5000, nicePriority: true },
    fast: {
      workerConcurrency: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      sharpThreads: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      sharpCacheMb: 128,
      ffmpegThreads: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      jobDelayMs: 0,
      uploadSettleMs: 3000,
      nicePriority: true,
    },
  };

  const base = defaults[effectiveProfile];
  const workerEnv = envPositiveInt("LOOM_WORKER_CONCURRENCY", 1, 8);
  const sharpEnv = envPositiveInt("LOOM_SHARP_THREADS", 1, 8);
  const settleEnv = envPositiveInt("LOOM_SCAN_UPLOAD_SETTLE_MS", 0, 120_000);

  return {
    cpuCount,
    ramMb,
    detectedTier,
    selectedProfile: selected,
    effectiveProfile,
    limits: {
      workerConcurrency: workerEnv ?? base.workerConcurrency,
      sharpThreads: sharpEnv ?? base.sharpThreads,
      sharpCacheMb: base.sharpCacheMb,
      ffmpegThreads: sharpEnv ?? base.ffmpegThreads,
      jobDelayMs: base.jobDelayMs,
      uploadSettleMs: settleEnv ?? base.uploadSettleMs,
      nicePriority: base.nicePriority,
    },
  };
}

let cache: { at: number; cfg: HardwareConfig } | null = null;

export async function getScannerHardwareConfig(): Promise<HardwareConfig> {
  if (cache && Date.now() - cache.at < 10_000) return cache.cfg;
  let preset = parsePreset(process.env.LOOM_HARDWARE_PROFILE);
  try {
    const row = await prisma.systemStatus.findUnique({ where: { key: "hardware_profile" } });
    if (row) preset = parsePreset(row.value);
  } catch {
    /* ignore */
  }
  const cfg = computeConfig(preset);
  cache = { at: Date.now(), cfg };
  return cfg;
}
