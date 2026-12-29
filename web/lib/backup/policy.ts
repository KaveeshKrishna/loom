/**
 * web/lib/backup/policy.ts — schedule calculation (INTERVAL / CRON / quiet hours),
 * glob exclusion matching, and GFS (Grandfather-Father-Son) snapshot retention.
 */

export interface RetentionConfig {
  retainLast?: number | null;
  retainDaily?: number | null;
  retainWeekly?: number | null;
  retainMonthly?: number | null;
  retainYearly?: number | null;
}

export interface SnapshotRef {
  id: string;
  createdAt: Date;
  isLocked: boolean;
  status: string;
}

/** Match a relative POSIX path against glob patterns (`*`, `**`, `?`) without catastrophic regex backtracking. */
export function matchesExclude(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  for (const raw of patterns) {
    const pat = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (!pat) continue;
    if (globMatch(pat, norm)) return true;
  }
  return false;
}

/** Linear-time/polynomial O(P*S) glob matcher (ReDoS-immune, exact recursive dir boundary). */
function globMatch(pat: string, str: string): boolean {
  type Tok = { k: "dir" | "any" | "star" | "q" } | { k: "ch"; c: string };
  const toks: Tok[] = [];
  for (let i = 0; i < pat.length; i++) {
    if (pat[i] === "*" && pat[i + 1] === "*") {
      if (pat[i + 2] === "/") {
        toks.push({ k: "dir" });
        i += 2;
      } else {
        toks.push({ k: "any" });
        i += 1;
      }
    } else if (pat[i] === "*") {
      toks.push({ k: "star" });
    } else if (pat[i] === "?") {
      toks.push({ k: "q" });
    } else {
      toks.push({ k: "ch", c: pat[i] });
    }
  }
  const n = str.length;
  const memo = new Map<number, boolean>();
  const dp = (ti: number, si: number): boolean => {
    if (ti === toks.length) return si === n;
    const key = ti * (n + 1) + si;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const t = toks[ti];
    let ok = false;
    if (t.k === "any") {
      ok = dp(ti + 1, si) || (si < n && dp(ti, si + 1));
    } else if (t.k === "star") {
      ok = dp(ti + 1, si) || (si < n && str[si] !== "/" && dp(ti, si + 1));
    } else if (t.k === "dir") {
      // Matches empty (at start or after `/`) OR any sequence ending in `/`.
      if (dp(ti + 1, si)) ok = true;
      else {
        const slash = str.indexOf("/", si);
        if (slash !== -1) ok = dp(ti, slash + 1);
      }
    } else if (t.k === "q") {
      ok = si < n && str[si] !== "/" && dp(ti + 1, si + 1);
    } else if (t.k === "ch") {
      ok = si < n && str[si] === t.c && dp(ti + 1, si + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return dp(0, 0);
}

function bucketKey(d: Date, kind: "day" | "week" | "month" | "year"): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  if (kind === "year") return `${y}`;
  if (kind === "month") return `${y}-${m}`;
  if (kind === "day") return `${y}-${m}-${day}`;
  // ISO week approximation (Monday start)
  const tmp = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate()));
  const dow = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * GFS retention selector: returns the set of snapshot IDs to **keep**.
 * Locked snapshots and the most recent successful snapshot are always kept.
 */
export function selectSnapshotsToKeep(snapshots: SnapshotRef[], cfg: RetentionConfig): Set<string> {
  const keep = new Set<string>();
  const eligible = snapshots
    .filter((s) => s.status === "COMPLETE" || s.status === "DEGRADED")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  for (const s of snapshots) {
    if (s.isLocked) keep.add(s.id);
  }
  if (eligible.length > 0) keep.add(eligible[0].id);

  const lastN = Math.max(0, cfg.retainLast ?? 0);
  for (let i = 0; i < Math.min(lastN, eligible.length); i++) keep.add(eligible[i].id);

  const applyBucket = (kind: "day" | "week" | "month" | "year", limit: number | null | undefined) => {
    const n = Math.max(0, limit ?? 0);
    if (n === 0) return;
    const seen = new Set<string>();
    for (const s of eligible) {
      const k = bucketKey(s.createdAt, kind);
      if (seen.has(k)) continue;
      if (seen.size >= n) break;
      seen.add(k);
      keep.add(s.id);
    }
  };

  applyBucket("day", cfg.retainDaily);
  applyBucket("week", cfg.retainWeekly);
  applyBucket("month", cfg.retainMonthly);
  applyBucket("year", cfg.retainYearly);
  return keep;
}

/** Check whether `now` falls inside a quiet-hours window (`"HH:MM"` strings, UTC clock matching scanner scheduler). */
export function isInsideQuietHours(now: Date, start?: string | null, end?: string | null): boolean {
  if (!start || !end) return false;
  const parse = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const a = parse(start);
  const b = parse(end);
  if (a === null || b === null || a === b) return false;
  const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

function matchCronField(field: string, value: number, min: number, max: number, allowSeven = false): boolean {
  if (field === "*") return true;
  for (const part of field.split(",")) {
    const [range, stepStr] = part.split("/");
    const step = stepStr ? parseInt(stepStr, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;
    if (range === "*") {
      if ((value - min) % step === 0) return true;
      continue;
    }
    const [loS, hiS] = range.split("-");
    const lo = parseInt(loS, 10);
    const hi = hiS !== undefined ? parseInt(hiS, 10) : lo;
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) return false;
    const normLo = allowSeven && lo === 7 ? 0 : lo;
    const normHi = allowSeven && hi === 7 ? 0 : hi;
    if (normLo <= normHi) {
      if (value >= Math.max(min, normLo) && value <= Math.min(max, normHi) && (value - normLo) % step === 0) return true;
    } else if (allowSeven && hi === 7 && lo <= 6) {
      // e.g. 5-7 covers Fri, Sat, Sun
      if ((value >= lo && value <= 6 && (value - lo) % step === 0) || value === 0) return true;
    }
  }
  return false;
}

export function isValidCronExpr(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const specs: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  for (let i = 0; i < 5; i++) {
    for (const part of fields[i].split(",")) {
      if (!part) return false;
      const [range, stepStr] = part.split("/");
      if (stepStr !== undefined && !/^[1-9]\d*$/.test(stepStr)) return false;
      if (range === "*") continue;
      if (!/^\d+(-\d+)?$/.test(range)) return false;
      const [loS, hiS] = range.split("-");
      const lo = Number(loS);
      const hi = hiS !== undefined ? Number(hiS) : lo;
      const [min, max] = specs[i];
      if (lo < min || hi > max || lo > hi) return false;
    }
  }
  return true;
}

/** Compute next run timestamp for a policy (`MANUAL` returns null; impossible cron returns null). */
export function computeNextRunAt(
  scheduleMode: "MANUAL" | "INTERVAL" | "CRON",
  opts: { intervalHours?: number | null; cronExpr?: string | null; from?: Date }
): Date | null {
  const base = opts.from ?? new Date();
  if (scheduleMode === "MANUAL") return null;
  if (scheduleMode === "INTERVAL") {
    const hrs = Math.max(1, Math.min(24 * 365, opts.intervalHours ?? 24));
    return new Date(base.getTime() + hrs * 3_600_000);
  }
  const expr = (opts.cronExpr ?? "").trim();
  if (!isValidCronExpr(expr)) return null;
  const fields = expr.split(/\s+/);
  const domWild = fields[2] === "*";
  const dowWild = fields[4] === "*";

  const cand = new Date(base.getTime() + 60_000);
  cand.setUTCSeconds(0, 0);
  // Search up to 8 years (handles Feb 29 leap years!) using day jumps for impossible dates.
  const limit = base.getTime() + 8 * 366 * 86_400_000;
  while (cand.getTime() <= limit) {
    if (!matchCronField(fields[3], cand.getUTCMonth() + 1, 1, 12)) {
      cand.setUTCMonth(cand.getUTCMonth() + 1, 1);
      cand.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const domOk = matchCronField(fields[2], cand.getUTCDate(), 1, 31);
    const dowOk = matchCronField(fields[4], cand.getUTCDay(), 0, 6, true);
    const dayOk = domWild || dowWild ? domOk && dowOk : domOk || dowOk;
    if (!dayOk) {
      cand.setUTCDate(cand.getUTCDate() + 1);
      cand.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!matchCronField(fields[1], cand.getUTCHours(), 0, 23)) {
      cand.setUTCHours(cand.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!matchCronField(fields[0], cand.getUTCMinutes(), 0, 59)) {
      cand.setUTCMinutes(cand.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return cand;
  }
  return null;
}
