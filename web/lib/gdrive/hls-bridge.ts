/**
 * gdrive/hls-bridge.ts — safe on-demand HLS transcoding & probing for Google
 * Drive videos that browsers cannot play directly (HEVC, 10-bit, MKV, AVI, AC3).
 *
 * Security design:
 *  - FFmpeg / ffprobe are NEVER given raw Google URLs or broad `-protocol_whitelist https`.
 *  - Instead, a tiny in-process HTTP server bound strictly to `127.0.0.1:0`
 *    accepts Range GETs carrying a random 32-byte per-job secret token mapped
 *    exclusively to `(accountId, fileId)` — and proxies bytes from Google Drive.
 *  - FFmpeg runs with `-nostdin -protocol_whitelist http,tcp -max_redirects 0`.
 *  - Regions run in 6 s fMP4 segments, idle-stop after 20 s, and cache strictly
 *    under `/cache/gdrive/videos/{accountId}/{fileId}/{version}/{HLS_PROFILE}/`.
 */

import http from "http";
import crypto from "crypto";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { mkdir, readdir, rename, stat } from "fs/promises";
import { Readable } from "stream";
import { prisma } from "../prisma";
import { getHardwareReport } from "../hardware";
import { getDriveFile, resolveShortcutIfNeeded, streamDriveMedia } from "./client";
import { GDRIVE_VIDEOS_DIR } from "./cache";
import { HLS_PROFILE } from "../hls-manager";
import { isValidDriveId } from "./names";
import { isLmencName } from "./e2e-file";

import { HttpError } from "../http-errors";

const SEGMENT_DURATION = 6;
const IDLE_GRACE_MS = 20_000;
const SEGMENT_WAIT_MS = 30_000;
const SEGMENT_POLL_MS = 180;
const JOIN_LOOKAHEAD = 4;
const FORMAT_WHITELIST = "mov,matroska,avi,mpeg,mpegts,flv,asf,ogg,webm";
const MAX_TRANSCODES_ENV = Math.max(1, parseInt(process.env.LOOM_MAX_TRANSCODES ?? "2", 10) || 2);

interface BridgeTarget {
  accountId: string;
  fileId: string;
  expiresAt: number;
}

interface DriveHlsJob {
  key: string;
  accountId: string;
  fileId: string;
  versionKey: string;
  dir: string;
  regionStart: number;
  frontier: number;
  process: ChildProcess | null;
  token: string;
  lastActivityAt: number;
}

const g = globalThis as unknown as {
  __loomGdLoopback?: { server: http.Server; port: number; ready: Promise<number>; tokens: Map<string, BridgeTarget> };
  __loomGdHlsJobs?: Map<string, DriveHlsJob>;
};

const activeJobs = (g.__loomGdHlsJobs ??= new Map());

async function ensureLoopbackProxy(): Promise<{ port: number; register: (accountId: string, fileId: string, ttlMs?: number) => { token: string; url: string }; unregister: (token: string) => void }> {
  if (!g.__loomGdLoopback) {
    const tokens = new Map<string, BridgeTarget>();
    const server = http.createServer(async (req, res) => {
      try {
        const m = /^\/([a-f0-9]{64})$/.exec(req.url ?? "");
        if (!m || (req.method !== "GET" && req.method !== "HEAD")) {
          res.writeHead(403).end();
          return;
        }
        const target = tokens.get(m[1]);
        if (!target || target.expiresAt < Date.now()) {
          tokens.delete(m[1]);
          res.writeHead(404).end();
          return;
        }
        const ctrl = new AbortController();
        res.on("close", () => ctrl.abort());
        const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
        const upstream = await streamDriveMedia(target.accountId, target.fileId, { range, signal: ctrl.signal });
        const headers: Record<string, string> = {};
        for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
          const v = upstream.headers.get(h);
          if (v) headers[h] = v;
        }
        res.writeHead(upstream.status, headers);
        if (req.method === "HEAD" || !upstream.body) {
          res.end();
          return;
        }
        const nodeStream = Readable.fromWeb(upstream.body as import("stream/web").ReadableStream);
        nodeStream.on("error", () => res.destroy());
        nodeStream.pipe(res);
      } catch {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
    });
    const ready = new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
    g.__loomGdLoopback = { server, port: 0, ready, tokens };
    g.__loomGdLoopback.port = await ready;
  }
  const state = g.__loomGdLoopback;
  const port = state.port || (await state.ready);
  return {
    port,
    register: (accountId, fileId, ttlMs = 30 * 60_000) => {
      // Sweep expired tokens opportunistically to prevent memory leaks.
      const now = Date.now();
      for (const [k, v] of state.tokens) {
        if (v.expiresAt < now) state.tokens.delete(k);
      }
      const token = crypto.randomBytes(32).toString("hex");
      state.tokens.set(token, { accountId, fileId, expiresAt: now + ttlMs });
      return { token, url: `http://127.0.0.1:${port}/${token}` };
    },
    unregister: (token) => {
      state.tokens.delete(token);
    },
  };
}

function versionKeyOf(file: { modifiedTime?: string; size?: string; md5Checksum?: string }): string {
  return `${file.modifiedTime ?? "0"}-${file.size ?? "0"}-${file.md5Checksum ?? ""}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function cacheDirFor(accountId: string, fileId: string, versionKey: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(accountId) || !isValidDriveId(fileId)) throw new Error("Invalid ID");
  return path.join(GDRIVE_VIDEOS_DIR, accountId, fileId, versionKey, HLS_PROFILE);
}

const BROWSER_VIDEO_CODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const BROWSER_AUDIO_CODECS = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);

export interface DriveProbeResult {
  compatible: boolean;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  versionKey: string;
}

export async function probeDriveVideo(accountId: string, fileId: string): Promise<DriveProbeResult> {
  const raw = await getDriveFile(accountId, fileId, "id,name,mimeType,size,modifiedTime,md5Checksum,shortcutDetails(targetId,targetMimeType),videoMediaMetadata(width,height,durationMillis)");
  const file = await resolveShortcutIfNeeded(accountId, raw);
  const ver = versionKeyOf(file);

  // Encrypted .lmenc videos stream directly via /serve Range 206 decryption (FFmpeg cannot read ciphertext).
  if (isLmencName(file.name)) {
    return {
      compatible: true,
      durationSeconds: file.videoMediaMetadata?.durationMillis ? Number(file.videoMediaMetadata.durationMillis) / 1000 : null,
      width: file.videoMediaMetadata?.width ?? null,
      height: file.videoMediaMetadata?.height ?? null,
      videoCodec: null,
      audioCodec: null,
      versionKey: ver,
    };
  }

  const cached = await prisma.gDriveMediaMeta.findUnique({
    where: { driveAccountId_fileId: { driveAccountId: accountId, fileId: file.id } },
  });
  if (cached && cached.versionKey === ver && cached.browserCompatible !== null) {
    void prisma.gDriveMediaMeta.update({ where: { id: cached.id }, data: { lastAccessedAt: new Date() } }).catch(() => {});
    return {
      compatible: cached.browserCompatible,
      durationSeconds: cached.durationSeconds,
      width: cached.width,
      height: cached.height,
      videoCodec: cached.videoCodec,
      audioCodec: cached.audioCodec,
      versionKey: ver,
    };
  }

  // Fast heuristic for standard MP4/WebM metadata before invoking ffprobe over the network.
  const proxy = await ensureLoopbackProxy();
  const { token, url } = proxy.register(accountId, file.id, 120_000);
  let durationSeconds: number | null = file.videoMediaMetadata?.durationMillis ? Number(file.videoMediaMetadata.durationMillis) / 1000 : null;
  let width: number | null = file.videoMediaMetadata?.width ?? null;
  let height: number | null = file.videoMediaMetadata?.height ?? null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  let pixFmt: string | null = null;

  try {
    const out = await new Promise<string>((resolve, reject) => {
      const p = spawn(
        "ffprobe",
        ["-nostdin", "-protocol_whitelist", "http,tcp", "-format_whitelist", FORMAT_WHITELIST, "-max_redirects", "0", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", url],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      let buf = "";
      p.stdout.on("data", (d) => {
        if (buf.length < 512 * 1024) buf += d.toString();
      });
      p.stderr.on("data", () => {});
      const t = setTimeout(() => {
        p.kill("SIGKILL");
        reject(new Error("Probe timeout"));
      }, 25_000);
      p.on("close", (code) => {
        clearTimeout(t);
        if (code === 0) resolve(buf);
        else reject(new Error("ffprobe failed"));
      });
      p.on("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
    const parsed = JSON.parse(out) as {
      format?: { duration?: string; format_name?: string };
      streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; pix_fmt?: string }[];
    };
    const vStream = parsed.streams?.find((s) => s.codec_type === "video");
    const aStream = parsed.streams?.find((s) => s.codec_type === "audio");
    videoCodec = vStream?.codec_name?.toLowerCase() ?? null;
    audioCodec = aStream?.codec_name?.toLowerCase() ?? null;
    pixFmt = vStream?.pix_fmt?.toLowerCase() ?? null;
    if (vStream?.width) width = vStream.width;
    if (vStream?.height) height = vStream.height;
    if (parsed.format?.duration) {
      const d = Number(parsed.format.duration);
      if (Number.isFinite(d) && d > 0) durationSeconds = d;
    }
  } catch {
    // Fallback to extension/MIME check when ffprobe fails on transient network errors.
    const isMp4OrWebm = file.mimeType === "video/mp4" || file.mimeType === "video/webm" || /\.(mp4|webm|m4v)$/i.test(file.name);
    return { compatible: isMp4OrWebm, durationSeconds, width, height, videoCodec: null, audioCodec: null, versionKey: ver };
  } finally {
    proxy.unregister(token);
  }

  const containerOk = file.mimeType === "video/mp4" || file.mimeType === "video/webm" || /\.(mp4|m4v|webm)$/i.test(file.name);
  const videoOk = !videoCodec || (BROWSER_VIDEO_CODECS.has(videoCodec) && (!pixFmt || !pixFmt.includes("10") && !pixFmt.includes("12")));
  const audioOk = !audioCodec || BROWSER_AUDIO_CODECS.has(audioCodec);
  const compatible = containerOk && videoOk && audioOk;

  await prisma.gDriveMediaMeta
    .upsert({
      where: { driveAccountId_fileId: { driveAccountId: accountId, fileId } },
      update: { versionKey: ver, browserCompatible: compatible, durationSeconds, width, height, videoCodec, audioCodec, lastAccessedAt: new Date() },
      create: { driveAccountId: accountId, fileId, versionKey: ver, browserCompatible: compatible, durationSeconds, width, height, videoCodec, audioCodec },
    })
    .catch(() => {});

  return { compatible, durationSeconds, width, height, videoCodec, audioCodec, versionKey: ver };
}

function segmentFile(index: number): string {
  return `segment_${String(index).padStart(3, "0")}.m4s`;
}

export function buildDriveManifest(durationSeconds: number): string {
  const count = Math.max(1, Math.ceil(durationSeconds / SEGMENT_DURATION));
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${SEGMENT_DURATION}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
  ];
  for (let i = 0; i < count; i++) {
    const dur = i === count - 1 ? Math.max(0.5, durationSeconds - i * SEGMENT_DURATION) : SEGMENT_DURATION;
    lines.push(`#EXTINF:${dur.toFixed(3)},`, segmentFile(i));
  }
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}

async function isSegmentValid(dir: string, name: string): Promise<boolean> {
  return stat(path.join(dir, name)).then((s) => s.size > 0, () => false);
}

function countActiveTranscodes(): number {
  let active = 0;
  for (const j of activeJobs.values()) {
    if (j.process) active++;
  }
  return active;
}

export async function getDriveHlsAsset(
  accountId: string,
  fileId: string,
  assetName: string
): Promise<{ filePath: string; contentType: string; size: number } | null> {
  const isInit = assetName === "init.mp4";
  const segMatch = /^segment_(\d{3,6})\.m4s$/.exec(assetName);
  if (!isInit && !segMatch) return null;
  const segIndex = segMatch ? parseInt(segMatch[1], 10) : 0;
  if (segMatch) {
    const canonical = `segment_${String(segIndex).padStart(Math.max(3, String(segIndex).length), "0")}.m4s`;
    if (assetName !== canonical) return null;
  }

  const meta = await prisma.gDriveMediaMeta.findUnique({
    where: { driveAccountId_fileId: { driveAccountId: accountId, fileId } },
  });
  const probe = meta?.versionKey && meta.durationSeconds != null ? null : await probeDriveVideo(accountId, fileId);
  const versionKey = meta?.versionKey ?? probe!.versionKey;
  const durationSeconds = meta?.durationSeconds ?? probe?.durationSeconds ?? null;
  if (segMatch && durationSeconds != null && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    const maxIndex = Math.max(0, Math.ceil(durationSeconds / SEGMENT_DURATION) - 1);
    if (segIndex > maxIndex) return null;
  }
  const dir = cacheDirFor(accountId, fileId, versionKey);
  await mkdir(dir, { recursive: true });

  await prisma.gDriveMediaMeta
    .updateMany({
      where: { driveAccountId: accountId, fileId },
      data: { hlsCacheDir: `${accountId}/${fileId}/${versionKey}/${HLS_PROFILE}`, lastAccessedAt: new Date() },
    })
    .catch(() => {});

  const targetPath = path.join(dir, assetName);
  const existingStat = await stat(targetPath).catch(() => null);
  if (existingStat && existingStat.size > 0) {
    return { filePath: targetPath, contentType: isInit ? "video/mp4" : "video/iso.segment", size: existingStat.size };
  }

  const jobPrefix = `${accountId}:${fileId}:${versionKey}:`;
  let job: DriveHlsJob | undefined;
  for (const j of activeJobs.values()) {
    if (j.key.startsWith(jobPrefix) && j.process && segIndex >= j.regionStart && segIndex <= j.frontier + JOIN_LOOKAHEAD + 1) {
      job = j;
      break;
    }
  }
  if (!job) {
    // Also join an already-starting job at the same segment key to avoid duplicate FFmpeg spawns.
    job = activeJobs.get(`${jobPrefix}${segIndex}`);
  }

  if (!job) {
    const hw = await getHardwareReport().catch(() => null);
    const maxTranscodes = Math.max(1, hw?.limits?.maxTranscodes ?? MAX_TRANSCODES_ENV);
    if (countActiveTranscodes() >= maxTranscodes) {
      throw new HttpError(503, "Transcoder busy. Please retry in a moment.", { retryAfter: 2 });
    }
    const proxy = await ensureLoopbackProxy();
    const { token, url } = proxy.register(accountId, fileId, 60 * 60_000);
    const threads = Math.max(1, hw?.limits?.ffmpegThreads ?? 2);
    const startSec = segIndex * SEGMENT_DURATION;
    const initName = `init_r${segIndex}.mp4`;
    const key = `${jobPrefix}${segIndex}`;

    const args = [
      "-nostdin",
      "-protocol_whitelist",
      "http,tcp",
      "-format_whitelist",
      FORMAT_WHITELIST,
      "-max_redirects",
      "0",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-threads",
      String(threads),
      "-ss",
      String(startSec),
      "-i",
      url,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-sn",
      "-dn",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-vf",
      "scale='min(1920,iw)':-2",
      "-c:a",
      "aac",
      "-ac",
      "2",
      "-b:a",
      "128k",
      "-f",
      "hls",
      "-hls_time",
      String(SEGMENT_DURATION),
      "-hls_playlist_type",
      "event",
      "-hls_segment_type",
      "fmp4",
      "-hls_fmp4_init_filename",
      initName,
      "-start_number",
      String(segIndex),
      "-hls_segment_filename",
      path.join(dir, "segment_%03d.m4s"),
      path.join(dir, `region_${segIndex}.m3u8`),
    ];

    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    // Drain stderr continuously so FFmpeg never deadlocks on a full 64 KiB pipe.
    proc.stderr?.on("data", () => {});
    const created: DriveHlsJob = {
      key,
      accountId,
      fileId,
      versionKey,
      dir,
      regionStart: segIndex,
      frontier: segIndex - 1,
      process: proc,
      token,
      lastActivityAt: Date.now(),
    };
    activeJobs.set(key, created);

    const idleTimer = setInterval(() => {
      if (Date.now() - created.lastActivityAt > IDLE_GRACE_MS) {
        created.process?.kill("SIGTERM");
      }
    }, 5000);
    idleTimer.unref();

    const cleanupProc = () => {
      clearInterval(idleTimer);
      created.process = null;
      proxy.unregister(token);
      activeJobs.delete(key);
    };
    proc.on("error", cleanupProc);
    proc.on("close", async () => {
      cleanupProc();
      // Promote init.mp4 if not yet present
      if (await isSegmentValid(dir, initName) && !(await isSegmentValid(dir, "init.mp4"))) {
        await rename(path.join(dir, initName), path.join(dir, "init.mp4")).catch(() => {});
      }
    });
    job = created;
  }

  job.lastActivityAt = Date.now();
  const deadline = Date.now() + SEGMENT_WAIT_MS;
  while (Date.now() < deadline) {
    if (isInit) {
      const files = await readdir(dir).catch(() => [] as string[]);
      const candidate = files.find((f) => f === "init.mp4" || f.startsWith("init_r"));
      if (candidate && (await isSegmentValid(dir, candidate))) {
        if (candidate !== "init.mp4") {
          await rename(path.join(dir, candidate), path.join(dir, "init.mp4")).catch(() => {});
        }
        const initPath = path.join(dir, "init.mp4");
        const st = await stat(initPath).catch(() => null);
        if (st && st.size > 0) return { filePath: initPath, contentType: "video/mp4", size: st.size };
      }
    } else {
      const st = await stat(targetPath).catch(() => null);
      if (st && st.size > 0) {
        if (job.frontier < segIndex) job.frontier = segIndex;
        job.lastActivityAt = Date.now();
        return { filePath: targetPath, contentType: "video/iso.segment", size: st.size };
      }
    }
    if (!job.process) break;
    await new Promise((r) => setTimeout(r, SEGMENT_POLL_MS));
  }
  return null;
}

export function stopDriveHlsForAccount(accountId: string): void {
  for (const j of activeJobs.values()) {
    if (j.accountId === accountId && j.process) {
      j.process.kill("SIGTERM");
    }
  }
}
