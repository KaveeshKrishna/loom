/**
 * hardware.ts — runtime hardware detection and adaptive resource limits.
 *
 * Inspects container cgroup quotas (when available) and host CPU/RAM so both
 * fresh installs and upgraded existing servers automatically pick safe limits
 * for thumbnails, previews, and video transcodes without starving uploads.
 */

import fs from "fs";
import os from "os";
import { prisma } from "./prisma";

export type HardwareTier = "low" | "medium" | "high";
export type ProfilePreset = "auto" | "eco" | "balanced" | "fast";
export type EffectiveProfile = "eco" | "balanced" | "fast";

export interface HardwareLimits {
  workerConcurrency: number;
  sharpThreads: number;
  sharpCacheMb: number;
  ffmpegThreads: number;
  maxTranscodes: number;
  jobDelayMs: number;
  uploadSettleMs: number;
  nicePriority: boolean;
}

export interface HardwareReport {
  cpuCount: number;
  ramMb: number;
  detectedTier: HardwareTier;
  selectedProfile: ProfilePreset;
  effectiveProfile: EffectiveProfile;
  envPinned: boolean;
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

/** Determine effective CPU core count, honoring Linux container cgroup limits. */
export function detectCpuCount(): number {
  const hostCpus = Math.max(1, os.cpus().length || 1);
  // cgroups v2: "max 100000" or "200000 100000"
  const v2 = readTrimmed("/sys/fs/cgroup/cpu.max");
  if (v2) {
    const [quotaStr, periodStr] = v2.split(/\s+/);
    const quota = quotaStr === "max" ? NaN : Number(quotaStr);
    const period = Number(periodStr);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.max(1, Math.min(hostCpus, Math.round((quota / period) * 10) / 10));
    }
  }
  // cgroups v1
  const quota = Number(readTrimmed("/sys/fs/cgroup/cpu/cpu.cfs_quota_us") ?? "-1");
  const period = Number(readTrimmed("/sys/fs/cgroup/cpu/cpu.cfs_period_us") ?? "-1");
  if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
    return Math.max(1, Math.min(hostCpus, Math.round((quota / period) * 10) / 10));
  }
  return hostCpus;
}

/** Determine effective RAM in MiB, honoring container cgroup memory limit. */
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

export function classifyHardware(cpuCount: number, ramMb: number): HardwareTier {
  if (cpuCount <= 2 || ramMb <= 3072) return "low";
  if (cpuCount <= 6 && ramMb <= 10240) return "medium";
  return "high";
}

export function parsePreset(raw: unknown): ProfilePreset {
  return typeof raw === "string" && VALID_PRESETS.has(raw as ProfilePreset) ? (raw as ProfilePreset) : "auto";
}

function envPositiveInt(name: string, min: number, max: number): number | null {
  const raw = process.env[name];
  if (!raw || raw.trim().toLowerCase() === "auto") return null;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

export function computeHardwareReport(selected: ProfilePreset = "auto"): HardwareReport {
  const cpuCount = detectCpuCount();
  const ramMb = detectRamMb();
  const detectedTier = classifyHardware(cpuCount, ramMb);
  const effectiveProfile: EffectiveProfile =
    selected !== "auto" ? selected : detectedTier === "low" ? "eco" : detectedTier === "medium" ? "balanced" : "fast";

  const defaults: Record<EffectiveProfile, HardwareLimits> = {
    eco: {
      workerConcurrency: 1,
      sharpThreads: 1,
      sharpCacheMb: 32,
      ffmpegThreads: 1,
      maxTranscodes: 1,
      jobDelayMs: 250,
      uploadSettleMs: 8000,
      nicePriority: true,
    },
    balanced: {
      workerConcurrency: 2,
      sharpThreads: 2,
      sharpCacheMb: 64,
      ffmpegThreads: 2,
      maxTranscodes: 2,
      jobDelayMs: 100,
      uploadSettleMs: 5000,
      nicePriority: true,
    },
    fast: {
      workerConcurrency: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      sharpThreads: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      sharpCacheMb: 128,
      ffmpegThreads: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      maxTranscodes: Math.min(4, Math.max(2, Math.floor(cpuCount / 2))),
      jobDelayMs: 0,
      uploadSettleMs: 3000,
      nicePriority: true,
    },
  };

  const base = defaults[effectiveProfile];
  const workerEnv = envPositiveInt("LOOM_WORKER_CONCURRENCY", 1, 8);
  const sharpEnv = envPositiveInt("LOOM_SHARP_THREADS", 1, 8);
  const transcodeEnv = envPositiveInt("LOOM_MAX_TRANSCODES", 1, 8);
  const settleEnv = envPositiveInt("LOOM_SCAN_UPLOAD_SETTLE_MS", 0, 120_000);

  return {
    cpuCount,
    ramMb,
    detectedTier,
    selectedProfile: selected,
    effectiveProfile,
    envPinned: workerEnv !== null || sharpEnv !== null || transcodeEnv !== null,
    limits: {
      workerConcurrency: workerEnv ?? base.workerConcurrency,
      sharpThreads: sharpEnv ?? base.sharpThreads,
      sharpCacheMb: base.sharpCacheMb,
      ffmpegThreads: sharpEnv ?? base.ffmpegThreads,
      maxTranscodes: transcodeEnv ?? base.maxTranscodes,
      jobDelayMs: base.jobDelayMs,
      uploadSettleMs: settleEnv ?? base.uploadSettleMs,
      nicePriority: base.nicePriority,
    },
  };
}

let cachedProfile: { at: number; report: HardwareReport } | null = null;

export function invalidateHardwareCache() {
  cachedProfile = null;
}

export async function getHardwareReport(): Promise<HardwareReport> {
  if (cachedProfile && Date.now() - cachedProfile.at < 15_000) return cachedProfile.report;
  let preset = parsePreset(process.env.LOOM_HARDWARE_PROFILE);
  try {
    const row = await prisma.systemStatus.findUnique({ where: { key: "hardware_profile" } });
    if (row) preset = parsePreset(row.value);
  } catch {
    /* DB not ready yet */
  }
  const report = computeHardwareReport(preset);
  cachedProfile = { at: Date.now(), report };
  return report;
}

export async function setHardwareProfile(preset: ProfilePreset): Promise<HardwareReport> {
  await prisma.systemStatus.upsert({
    where: { key: "hardware_profile" },
    update: { value: preset },
    create: { key: "hardware_profile", value: preset },
  });
  invalidateHardwareCache();
  return computeHardwareReport(preset);
}
