/* eslint-disable @next/next/no-img-element */
"use client";

/**
 * Full-screen viewer for everything in a folder/collection (local SSD & Google Drive).
 *
 *  - Photos: fast 1920px preview first, "Original" loads the full file;
 *    ZoomPanStage provides smooth 1-finger touch panning, focal-point pinch/wheel,
 *    double-tap/double-click zoom, rotation, bounds clamping, and slideshow.
 *  - Videos: direct range streaming when browser-compatible, otherwise on-demand
 *    HLS (hls.js loaded lazily). Now supports ZoomPanStage zoom (1×–5×), pan,
 *    and rotate with a docked external playback bar when zoomed so controls never
 *    clip off-screen!
 *  - Audio: player with auto-advance to the next track.
 *  - PDFs: the browser's own PDF viewer.
 *  - Text, code and Markdown: highlighted viewer with an editor.
 *  - Everything else: a download card.
 *
 * Rendered in a portal on <body>, so clicks and drags inside it never reach
 * the file grid underneath.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import {
  X,
  Download,
  RotateCw,
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Play,
  Pause,
  Volume2,
  VolumeX,
  Info,
  Loader2,
  AlertTriangle,
  Maximize2,
  FileQuestion,
  Music,
  ExternalLink,
} from "lucide-react";
import type { ErrorData } from "hls.js";
import { getFileCategory, formatBytes, cn } from "@/lib/utils";
import type { LNode } from "@/lib/client/types";
import { thumbUrl, previewUrl, serveUrl } from "@/lib/client/types";
import { isEditableName } from "@/lib/text-files";
import { dialogs } from "@/components/ui/Dialog";
import { FileIcon } from "@/components/files/FileIcon";
import { ZoomPanStage, type ZoomPanHandle } from "./ZoomPanStage";

const TextViewer = dynamic(() => import("./TextViewer"), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center text-white/60">
      <Loader2 className="animate-spin" />
    </div>
  ),
});

export interface MediaSibling {
  id: string;
  name: string;
  relativePath: string;
  mimeType: string | null;
  cachePath?: string | null;
}

/** Optional adapter allowing MediaViewer to seamlessly display Google Drive files too. */
export interface MediaSourceAdapter {
  thumbUrl: (node: LNode) => string | null;
  previewUrl: (node: LNode) => string | null;
  serveUrl: (node: LNode, download?: boolean) => string;
  hlsProbeUrl: (node: LNode) => string;
  hlsManifestUrl: (node: LNode) => string;
  textContentUrl: (node: LNode) => string;
  textSaveUrl?: (node: LNode) => string;
  canDownload?: (node: LNode) => boolean;
  canEdit?: (node: LNode) => boolean;
  externalUrl?: (node: LNode) => string | null;
  sourceLabel?: string;
}

interface Props {
  nodes: LNode[];
  index: number;
  onIndexChange: (i: number) => void;
  onClose: () => void;
  onShowDetails?: (node: LNode) => void;
  startEditing?: boolean;
  adapter?: MediaSourceAdapter;
}

type Kind = "image" | "video" | "audio" | "pdf" | "text" | "other";

function kindOf(n: LNode): Kind {
  const cat = getFileCategory(n.mimeType, n.name);
  if (cat === "image") return "image";
  if (cat === "video") return "video";
  if (cat === "audio") return "audio";
  if (n.mimeType === "application/pdf" || /\.pdf$/i.test(n.name)) return "pdf";
  if (isEditableName(n.name, n.mimeType)) return "text";
  return "other";
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

const DEFAULT_ADAPTER: MediaSourceAdapter = {
  thumbUrl: (n) => thumbUrl(n),
  previewUrl: (n) => previewUrl(n),
  serveUrl: (n, download) => serveUrl(n.relativePath, download),
  hlsProbeUrl: (n) => `/api/files/hls/${n.id}`,
  hlsManifestUrl: (n) => `/api/files/hls/${n.id}/manifest.m3u8`,
  textContentUrl: (n) => `/api/files/content?path=${encodeURIComponent(n.relativePath)}`,
  textSaveUrl: () => `/api/files/content`,
  canDownload: (n) => n.permissions?.canDownload !== false,
  canEdit: (n) => n.permissions?.canEdit !== false,
};

export function MediaViewer({ nodes, index, onIndexChange, onClose, onShowDetails, startEditing, adapter }: Props) {
  const src = adapter ?? DEFAULT_ADAPTER;
  const node = nodes[index];
  const kind = node ? kindOf(node) : "other";
  const [slideshow, setSlideshow] = useState(false);
  const dirtyRef = useRef(false);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const guard = useCallback(async () => {
    if (!dirtyRef.current) return true;
    return dialogs.confirm({ title: "Discard unsaved changes?", message: "Your edits to this file haven't been saved.", confirmLabel: "Discard", danger: true });
  }, []);

  const go = useCallback(
    async (delta: number) => {
      const next = index + delta;
      if (next < 0 || next >= nodes.length) return;
      if (!(await guard())) return;
      dirtyRef.current = false;
      onIndexChange(next);
    },
    [index, nodes.length, onIndexChange, guard]
  );

  const close = useCallback(async () => {
    if (await guard()) onClose();
  }, [guard, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const hitDialog = target.closest("[role=dialog], [role=alertdialog]");
      if (target.closest("input, textarea, .cm-editor") || (hitDialog && hitDialog !== viewerRef.current)) return;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "i" && !e.ctrlKey && !e.metaKey && !e.altKey && node) onShowDetails?.(node);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [go, close, onShowDetails, node]);

  useEffect(() => {
    if (!slideshow) return;
    const t = setTimeout(() => {
      const next = nodes.findIndex((n, i) => i > index && kindOf(n) === "image");
      if (next === -1) setSlideshow(false);
      else onIndexChange(next);
    }, 4000);
    return () => clearTimeout(t);
  }, [slideshow, index, nodes, onIndexChange]);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const pauseAll = () => {
      document.querySelectorAll("video, audio").forEach((el) => {
        try {
          (el as HTMLMediaElement).pause();
        } catch {
          /* ignore */
        }
      });
    };
    window.addEventListener("loom-app-hidden", pauseAll);
    window.addEventListener("pagehide", pauseAll);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("loom-app-hidden", pauseAll);
      window.removeEventListener("pagehide", pauseAll);
    };
  }, []);

  const swipeHandler = nodes.length > 1 ? (delta: -1 | 1) => void go(delta) : undefined;
  const allowDownload = node ? (src.canDownload ? src.canDownload(node) : true) : false;
  const extUrl = node ? src.externalUrl?.(node) ?? null : null;

  if (!mounted || !node) return null;

  return createPortal(
    <div
      ref={viewerRef}
      className="fixed inset-0 z-[100] bg-black flex flex-col select-none"
      role="dialog"
      aria-modal="true"
      aria-label={node.name}
    >
      {/* Top bar */}
      <div className="flex items-center gap-2 px-3 sm:px-4 h-14 shrink-0 text-white bg-gradient-to-b from-black/60 to-transparent">
        <button onClick={close} className="p-2 rounded-full hover:bg-white/10" aria-label="Close (Esc)">
          <X size={20} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium truncate">{node.name}</p>
          <p className="text-[11px] text-white/60 truncate">
            {index + 1} / {nodes.length}
            {node.size != null && ` · ${formatBytes(Number(node.size))}`}
            {src.sourceLabel ? ` · ${src.sourceLabel}` : ""}
          </p>
        </div>
        {kind === "image" && (
          <button onClick={() => setSlideshow((s) => !s)} className="p-2 rounded-full hover:bg-white/10" aria-label={slideshow ? "Pause slideshow" : "Start slideshow"} title="Slideshow">
            {slideshow ? <Pause size={18} /> : <Play size={18} />}
          </button>
        )}
        {extUrl && (
          <a href={extUrl} target="_blank" rel="noopener noreferrer" className="p-2 rounded-full hover:bg-white/10" aria-label="Open in Google Drive" title="Open in Google Drive">
            <ExternalLink size={18} />
          </a>
        )}
        {onShowDetails && (
          <button onClick={() => onShowDetails(node)} className="p-2 rounded-full hover:bg-white/10" aria-label="Details (i)" title="Details (i)">
            <Info size={18} />
          </button>
        )}
        {allowDownload && (
          <a href={src.serveUrl(node, true)} download={node.name.toLowerCase().endsWith(".lmenc") ? undefined : node.name} data-loom-name={node.name} className="p-2 rounded-full hover:bg-white/10" aria-label={node.name.toLowerCase().endsWith(".lmenc") ? "Decrypt & download" : "Download"} title={node.name.toLowerCase().endsWith(".lmenc") ? "Decrypt & download" : "Download"}>
            <Download size={18} />
          </a>
        )}
      </div>

      {/* Stage */}
      <div className="flex-1 min-h-0 relative flex items-center justify-center px-2 sm:px-14 pb-2">
        {kind === "image" && <ImageStage key={node.id} node={node} adapter={src} onSwipe={swipeHandler} />}
        {kind === "video" && <VideoStage key={node.id} node={node} adapter={src} onSwipe={swipeHandler} allowDownload={allowDownload} />}
        {kind === "audio" && (
          <AudioStage
            key={node.id}
            node={node}
            adapter={src}
            onEnded={() => {
              const next = nodes.findIndex((n, i) => i > index && kindOf(n) === "audio");
              if (next !== -1) onIndexChange(next);
            }}
          />
        )}
        {kind === "pdf" && (
          <iframe key={node.id} src={src.serveUrl(node)} title={node.name} className="w-full h-full max-w-5xl bg-white rounded-lg border-0" />
        )}
        {kind === "text" && (
          <div className="w-full h-full max-w-5xl">
            <TextViewer
              key={node.id}
              relativePath={node.relativePath}
              name={node.name}
              startEditing={startEditing}
              onDirtyChange={(d) => (dirtyRef.current = d)}
              contentUrl={src.textContentUrl(node)}
              saveUrl={src.textSaveUrl?.(node)}
              allowEdit={src.canEdit ? src.canEdit(node) : true}
              isRemote={Boolean(adapter)}
            />
          </div>
        )}
        {kind === "other" && <OtherStage node={node} adapter={src} allowDownload={allowDownload} extUrl={extUrl} />}

        {index > 0 && (
          <button onClick={() => go(-1)} className="hidden sm:flex absolute left-2 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white z-10" aria-label="Previous (←)">
            <ChevronLeft size={22} />
          </button>
        )}
        {index < nodes.length - 1 && (
          <button onClick={() => go(1)} className="hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white z-10" aria-label="Next (→)">
            <ChevronRight size={22} />
          </button>
        )}
      </div>

      {/* Filmstrip */}
      {nodes.length > 1 && kind !== "text" && <Filmstrip nodes={nodes} index={index} adapter={src} onPick={(i) => go(i - index)} />}
    </div>,
    document.body
  );
}

// ─── Images ──────────────────────────────────────────────────────────────────

function ImageStage({ node, adapter, onSwipe }: { node: LNode; adapter: MediaSourceAdapter; onSwipe?: (d: -1 | 1) => void }) {
  const preview = adapter.previewUrl(node);
  const [original, setOriginal] = useState(!preview);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [mediaSize, setMediaSize] = useState<{ width: number; height: number } | null>(null);
  const stageRef = useRef<ZoomPanHandle>(null);
  const src = original ? adapter.serveUrl(node) : preview!;

  return (
    <div className="w-full h-full flex flex-col">
      <ZoomPanStage
        ref={stageRef}
        minZoom={1}
        maxZoom={8}
        doubleTapZoom={2.5}
        mediaSize={mediaSize}
        onSwipe={onSwipe}
        onZoomChange={setZoom}
      >
        {!loaded && !failed && preview && !original && (
          <img src={adapter.thumbUrl(node) ?? preview} alt="" className="absolute max-w-full max-h-full object-contain blur-md opacity-60 pointer-events-none" />
        )}
        {failed ? (
          <div className="text-white/70 flex flex-col items-center gap-2 text-center px-6" data-zoom-ignore>
            <AlertTriangle size={30} className="text-amber-400" />
            <p>This image can&apos;t be shown in the browser.</p>
            {(adapter.canDownload ? adapter.canDownload(node) : true) && (
              <a href={adapter.serveUrl(node, true)} download={node.name.toLowerCase().endsWith(".lmenc") ? undefined : node.name} data-loom-name={node.name} className="underline text-sm">Download it instead</a>
            )}
          </div>
        ) : (
          <img
            src={src}
            alt={node.name}
            draggable={false}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth && img.naturalHeight) {
                setMediaSize({ width: img.naturalWidth, height: img.naturalHeight });
              }
              setLoaded(true);
            }}
            onError={() => (original ? setFailed(true) : setOriginal(true))}
            className={cn("max-w-full max-h-full object-contain transition-opacity pointer-events-none", loaded ? "opacity-100" : "opacity-0")}
          />
        )}
        {!loaded && !failed && <Loader2 className="absolute animate-spin text-white/50 pointer-events-none" />}
      </ZoomPanStage>
      <div className="flex items-center justify-center gap-1 pt-2 text-white shrink-0" data-zoom-ignore>
        <button onClick={() => stageRef.current?.zoomOut()} className="p-2 rounded-full hover:bg-white/10" aria-label="Zoom out"><ZoomOut size={17} /></button>
        <span className="text-xs w-12 text-center text-white/70 tabular-nums">{Math.round(zoom * 100)}%</span>
        <button onClick={() => stageRef.current?.zoomIn()} className="p-2 rounded-full hover:bg-white/10" aria-label="Zoom in"><ZoomIn size={17} /></button>
        {zoom > 1.01 && (
          <button onClick={() => stageRef.current?.reset()} className="p-2 rounded-full hover:bg-white/10" aria-label="Reset zoom" title="Reset zoom"><RotateCcw size={16} /></button>
        )}
        <button onClick={() => stageRef.current?.rotate()} className="p-2 rounded-full hover:bg-white/10" aria-label="Rotate"><RotateCw size={17} /></button>
        {!original && preview && (
          <button onClick={() => { setLoaded(false); setOriginal(true); }} className="ml-2 flex items-center gap-1 px-2.5 py-1 rounded-full text-xs bg-white/10 hover:bg-white/20" title="Load the full-resolution original">
            <Maximize2 size={13} /> Original
          </button>
        )}
      </div>
    </div>
  );
}

// ─── Video (with Zoom, Pan, Rotate & external controls while zoomed) ──────────

function VideoStage({
  node,
  adapter,
  onSwipe,
  allowDownload,
}: {
  node: LNode;
  adapter: MediaSourceAdapter;
  onSwipe?: (d: -1 | 1) => void;
  allowDownload: boolean;
}) {
  const [probe, setProbe] = useState<{ compatible: boolean; durationSeconds: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [mediaSize, setMediaSize] = useState<{ width: number; height: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const stageRef = useRef<ZoomPanHandle>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(adapter.hlsProbeUrl(node), { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : r.json().then((d) => Promise.reject(new Error(d.error || "Can't play this video")))))
      .then((d) => {
        setProbe({ compatible: d.compatible, durationSeconds: d.durationSeconds });
        if (d.durationSeconds) setDuration(d.durationSeconds);
      })
      .catch((e) => e.name !== "AbortError" && setError(e.message));
    return () => ctrl.abort();
  }, [adapter, node]);

  const cleanupVideoRef = useRef<(() => void) | null>(null);
  const bindVideo = useCallback((el: HTMLVideoElement | null) => {
    cleanupVideoRef.current?.();
    cleanupVideoRef.current = null;
    videoElRef.current = el;
    if (!el) return;
    const syncMeta = () => {
      if (el.videoWidth && el.videoHeight) setMediaSize({ width: el.videoWidth, height: el.videoHeight });
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
      setMuted(el.muted);
    };
    const syncTime = () => setCurrentTime(el.currentTime);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    el.addEventListener("loadedmetadata", syncMeta);
    el.addEventListener("durationchange", syncMeta);
    el.addEventListener("timeupdate", syncTime);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("volumechange", syncMeta);
    cleanupVideoRef.current = () => {
      el.removeEventListener("loadedmetadata", syncMeta);
      el.removeEventListener("durationchange", syncMeta);
      el.removeEventListener("timeupdate", syncTime);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("volumechange", syncMeta);
    };
    syncMeta();
  }, []);

  const togglePlay = () => {
    const v = videoElRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  };
  const toggleMute = () => {
    const v = videoElRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  };
  const seekTo = (t: number) => {
    const v = videoElRef.current;
    if (!v) return;
    v.currentTime = t;
    setCurrentTime(t);
  };
  const enterFullscreen = () => {
    const v = videoElRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!v) return;
    if (v.requestFullscreen) v.requestFullscreen().catch(() => {});
    else if (typeof v.webkitEnterFullscreen === "function") v.webkitEnterFullscreen();
  };

  const poster = adapter.previewUrl(node) ?? undefined;
  const isZoomed = zoom > 1.01;

  if (error) return <PlaybackError node={node} adapter={adapter} message={error} allowDownload={allowDownload} />;
  if (!probe) return <Loader2 className="animate-spin text-white/60" />;

  return (
    <div className="w-full h-full flex flex-col">
      <ZoomPanStage
        ref={stageRef}
        minZoom={1}
        maxZoom={5}
        doubleTapZoom={2}
        mediaSize={mediaSize}
        onSwipe={onSwipe}
        onZoomChange={setZoom}
      >
        {probe.compatible ? (
          <video
            key={node.id}
            ref={bindVideo}
            src={adapter.serveUrl(node)}
            poster={poster}
            controls={!isZoomed}
            autoPlay
            playsInline
            className="max-w-full max-h-full rounded-lg bg-black"
            onError={() => setError("The browser couldn't play this video.")}
          />
        ) : (
          <HlsPlayer
            manifestUrl={adapter.hlsManifestUrl(node)}
            poster={poster}
            showNativeControls={!isZoomed}
            onVideoRef={bindVideo}
            onFatal={setError}
          />
        )}
      </ZoomPanStage>

      {/* External playback bar shown when zoomed so native <video controls> never clip off-screen */}
      {isZoomed && (
        <div className="shrink-0 max-w-2xl w-full mx-auto px-3 pt-2 flex items-center gap-2.5 text-white" data-zoom-ignore>
          <button onClick={togglePlay} className="p-1.5 rounded-full hover:bg-white/10" aria-label={playing ? "Pause" : "Play"}>
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <span className="text-[11px] tabular-nums text-white/75 shrink-0">{formatTime(currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(0.1, duration || 0)}
            step={0.1}
            value={Math.min(currentTime, duration || 0)}
            onChange={(e) => seekTo(Number(e.target.value))}
            aria-label="Seek video"
            className="flex-1 accent-[hsl(var(--primary))] h-1.5 cursor-pointer"
          />
          <span className="text-[11px] tabular-nums text-white/75 shrink-0">{formatTime(duration)}</span>
          <button onClick={toggleMute} className="p-1.5 rounded-full hover:bg-white/10" aria-label={muted ? "Unmute" : "Mute"}>
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          <button onClick={enterFullscreen} className="p-1.5 rounded-full hover:bg-white/10" aria-label="Fullscreen">
            <Maximize2 size={15} />
          </button>
        </div>
      )}

      {/* Video zoom & rotate toolbar */}
      <div className="flex items-center justify-center gap-1 pt-2 text-white shrink-0" data-zoom-ignore>
        <button onClick={() => stageRef.current?.zoomOut()} className="p-2 rounded-full hover:bg-white/10" aria-label="Zoom out video"><ZoomOut size={17} /></button>
        <span className="text-xs w-12 text-center text-white/70 tabular-nums">{Math.round(zoom * 100)}%</span>
        <button onClick={() => stageRef.current?.zoomIn()} className="p-2 rounded-full hover:bg-white/10" aria-label="Zoom in video"><ZoomIn size={17} /></button>
        {isZoomed && (
          <button onClick={() => stageRef.current?.reset()} className="p-2 rounded-full hover:bg-white/10" aria-label="Reset zoom" title="Reset zoom"><RotateCcw size={16} /></button>
        )}
        <button onClick={() => stageRef.current?.rotate()} className="p-2 rounded-full hover:bg-white/10" aria-label="Rotate video"><RotateCw size={17} /></button>
      </div>
    </div>
  );
}

function HlsPlayer({
  manifestUrl,
  poster,
  showNativeControls,
  onVideoRef,
  onFatal,
}: {
  manifestUrl: string;
  poster?: string;
  showNativeControls: boolean;
  onVideoRef: (el: HTMLVideoElement | null) => void;
  onFatal: (msg: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [preparing, setPreparing] = useState(true);
  const [buffering, setBuffering] = useState(false);
  const onFatalRef = useRef(onFatal);
  onFatalRef.current = onFatal;

  const setRefs = useCallback(
    (el: HTMLVideoElement | null) => {
      videoRef.current = el;
      onVideoRef(el);
    },
    [onVideoRef]
  );

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let destroyed = false;
    let hlsInstance: { destroy: () => void } | null = null;

    const onPlaying = () => {
      setPreparing(false);
      setBuffering(false);
    };
    const onWaiting = () => setBuffering(true);
    const onNativeError = () => {
      if (!hlsInstance) onFatalRef.current("This video couldn't be converted for playback.");
    };
    video.addEventListener("playing", onPlaying);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("loadeddata", onPlaying);
    video.addEventListener("error", onNativeError);

    if (video.canPlayType("application/vnd.apple.mpegurl") && !("MediaSource" in window)) {
      video.src = manifestUrl;
    } else {
      import("hls.js").then(({ default: Hls }) => {
        if (destroyed) return;
        if (!Hls.isSupported()) {
          video.src = manifestUrl;
          return;
        }
        let mediaErrors = 0;
        let networkErrors = 0;
        const hls = new Hls({
          fragLoadingTimeOut: 60_000,
          manifestLoadingTimeOut: 30_000,
          fragLoadingMaxRetry: 8,
          fragLoadingRetryDelay: 1000,
          maxBufferLength: 30,
        });
        hlsInstance = hls;
        hls.on(Hls.Events.ERROR, (_e: unknown, data: ErrorData) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkErrors++ < 5) hls.startLoad();
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaErrors++ < 2) hls.recoverMediaError();
          else onFatalRef.current("This video couldn't be converted for playback.");
        });
        hls.loadSource(manifestUrl);
        hls.attachMedia(video);
        video.play().catch(() => {});
      }).catch(() => {
        if (!destroyed) onFatalRef.current("Couldn't load the video player module. Please refresh and try again.");
      });
    }
    return () => {
      destroyed = true;
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("loadeddata", onPlaying);
      video.removeEventListener("error", onNativeError);
      hlsInstance?.destroy();
    };
  }, [manifestUrl]);

  return (
    <div className="relative max-w-full max-h-full flex items-center justify-center">
      <video ref={setRefs} poster={poster} controls={showNativeControls} playsInline autoPlay className="max-w-full max-h-[calc(100svh-12rem)] rounded-lg bg-black" />
      {(preparing || buffering) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80 pointer-events-none">
          <Loader2 className="animate-spin" />
          {preparing && <p className="text-xs bg-black/50 px-2 py-1 rounded">Preparing video — converting for your browser…</p>}
        </div>
      )}
    </div>
  );
}

function PlaybackError({ node, adapter, message, allowDownload }: { node: LNode; adapter: MediaSourceAdapter; message: string; allowDownload: boolean }) {
  return (
    <div className="text-white/80 flex flex-col items-center gap-2 text-center px-6">
      <AlertTriangle size={30} className="text-amber-400" />
      <p>{message}</p>
      {allowDownload && <a href={adapter.serveUrl(node, true)} download={node.name.toLowerCase().endsWith(".lmenc") ? undefined : node.name} data-loom-name={node.name} className="underline text-sm">Download the file</a>}
    </div>
  );
}

// ─── Audio ───────────────────────────────────────────────────────────────────

function AudioStage({ node, adapter, onEnded }: { node: LNode; adapter: MediaSourceAdapter; onEnded: () => void }) {
  const cover = adapter.previewUrl(node);
  const [audioErr, setAudioErr] = useState(false);
  return (
    <div className="flex flex-col items-center gap-6 w-full max-w-md text-white">
      <div className="w-56 h-56 rounded-2xl bg-white/10 flex items-center justify-center overflow-hidden shadow-2xl">
        {cover ? <img src={cover} alt="" className="w-full h-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} /> : <Music size={72} strokeWidth={1.2} className="text-white/60" />}
      </div>
      <p className="text-base font-medium text-center break-all">{node.name}</p>
      {audioErr ? (
        <p className="text-xs text-amber-400 text-center">The browser could not play this audio file. Use Download above to open it locally.</p>
      ) : (
        <audio key={node.id} src={adapter.serveUrl(node)} controls autoPlay className="w-full" onEnded={onEnded} onError={() => setAudioErr(true)} />
      )}
    </div>
  );
}

// ─── Other ───────────────────────────────────────────────────────────────────

function OtherStage({ node, adapter, allowDownload, extUrl }: { node: LNode; adapter: MediaSourceAdapter; allowDownload: boolean; extUrl: string | null }) {
  const isEnc = node.name.toLowerCase().endsWith(".lmenc");
  return (
    <div className="bg-[hsl(var(--card))] text-[hsl(var(--foreground))] rounded-2xl p-8 flex flex-col items-center gap-3 max-w-sm text-center shadow-2xl">
      <div className="w-20 h-20 rounded-2xl bg-[hsl(var(--accent))] flex items-center justify-center">
        <FileIcon mimeType={node.mimeType} type="FILE" size={40} name={node.name} />
      </div>
      <p className="font-medium break-all">{node.name}</p>
      <p className="text-sm text-[hsl(var(--muted-foreground))] flex items-center gap-1.5">
        <FileQuestion size={14} className="shrink-0" /> {isEnc ? "Encrypted on Drive (.lmenc) — decrypted automatically on download" : "No preview for this type of file"}
      </p>
      <div className="mt-2 flex flex-wrap justify-center gap-2">
        {allowDownload && (
          <a href={adapter.serveUrl(node, true)} download={isEnc ? undefined : node.name} data-loom-name={node.name} className="px-4 py-2 rounded-lg bg-[hsl(var(--primary))] text-white text-sm font-medium flex items-center gap-2">
            <Download size={15} /> {isEnc ? "Decrypt & Download" : "Download"}{node.size != null ? ` (${formatBytes(Number(node.size))})` : ""}
          </a>
        )}
        {extUrl && (
          <a href={extUrl} target="_blank" rel="noopener noreferrer" className="px-4 py-2 rounded-lg border text-sm font-medium flex items-center gap-2 hover:bg-[hsl(var(--accent))]">
            <ExternalLink size={15} /> Open in Drive
          </a>
        )}
      </div>
    </div>
  );
}

// ─── Filmstrip ───────────────────────────────────────────────────────────────

function Filmstrip({ nodes, index, adapter, onPick }: { nodes: LNode[]; index: number; adapter: MediaSourceAdapter; onPick: (i: number) => void }) {
  const WINDOW = 40;
  const start = Math.max(0, index - WINDOW);
  const end = Math.min(nodes.length, index + WINDOW + 1);
  const activeRef = useRef<HTMLButtonElement>(null);
  const items = useMemo(() => nodes.slice(start, end), [nodes, start, end]);
  useEffect(() => {
    activeRef.current?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [index]);
  return (
    <div className="shrink-0 h-20 flex items-center gap-1.5 px-4 overflow-x-auto no-scrollbar bg-black/60">
      {items.map((n, k) => {
        const i = start + k;
        const t = adapter.thumbUrl(n);
        const active = i === index;
        return (
          <button
            key={n.id}
            ref={active ? activeRef : undefined}
            onClick={() => onPick(i)}
            title={n.name}
            className={cn("shrink-0 w-14 h-14 rounded-md overflow-hidden border-2 transition-all bg-white/10 flex items-center justify-center", active ? "border-white scale-105" : "border-transparent opacity-60 hover:opacity-90")}
          >
            {t ? <img src={t} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} /> : <FileIcon mimeType={n.mimeType} type="FILE" size={20} name={n.name} className="!text-white/70" />}
          </button>
        );
      })}
    </div>
  );
}
