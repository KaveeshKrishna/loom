"use client";

/**
 * ZoomPanStage — unified pointer-event zoom, pan, pinch, rotate & double-tap
 * surface used for BOTH images and videos (local SSD & Google Drive).
 *
 * Fixes every touchscreen bug that plagued the old ImageStage:
 *  - `touch-action: none` so the browser never hijacks 1-finger drag panning
 *    or cancels pointermove events mid-gesture.
 *  - Single Pointer Events map tracking all active contacts (`pointerId -> {x,y}`):
 *      • 1 pointer while zoomed in: smooth 1:1 clamped panning.
 *      • 2 pointers: simultaneous pinch zoom AND pan anchored at midpoint.
 *      • 2 -> 1 handoff: lifting one finger immediately re-anchors panning on
 *        the remaining finger with zero jump or dropped drag.
 *      • `pointercancel` / `lostpointercapture` remove only the cancelled contact.
 *  - Focal-point zoom for wheel, pinch, and double-tap / double-click.
 *  - Pan bounds clamped accurately to the fitted media rect (accounting for
 *    90° / 270° rotation swaps) whenever panning OR zooming back out.
 *  - State-driven `isGesturing` disables CSS transition only during active
 *    drags/pinches (never reads a stale ref in render!).
 *  - Safe swipe-to-prev/next callback only at 1× zoom, with a cooldown after
 *    pinch/zoom finishes so releasing a pinch never accidentally flips items.
 */

import { useCallback, useEffect, useImperativeHandle, useRef, useState, forwardRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface ZoomPanState {
  zoom: number;
  rotation: number;
  panX: number;
  panY: number;
}

export interface ZoomPanHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  reset: () => void;
  rotate: () => void;
  setZoom: (z: number) => void;
}

interface Props {
  minZoom?: number;
  maxZoom?: number;
  doubleTapZoom?: number;
  /** Intrinsic width/height of the underlying media (optional; improves clamp precision). */
  mediaSize?: { width: number; height: number } | null;
  /** Disable swipe callbacks (e.g., when only 1 item). */
  onSwipe?: (delta: -1 | 1) => void;
  /** Notifies parent when zoom > 1 changes. */
  onZoomChange?: (zoom: number) => void;
  /** Notifies parent on rotation change. */
  onRotationChange?: (deg: number) => void;
  /** Ignore single-tap clicks below controls when false. */
  className?: string;
  children: ReactNode;
}

const SWIPE_MIN_PX = 60;
const SWIPE_MAX_MS = 600;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST_PX = 28;
const PINCH_COOLDOWN_MS = 350;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export const ZoomPanStage = forwardRef<ZoomPanHandle, Props>(function ZoomPanStage(
  {
    minZoom = 1,
    maxZoom = 8,
    doubleTapZoom = 2.5,
    mediaSize,
    onSwipe,
    onZoomChange,
    onRotationChange,
    className,
    children,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoomState] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPanState] = useState({ x: 0, y: 0 });
  const [isGesturing, setIsGesturing] = useState(false);

  const zoomRef = useRef(zoom);
  const rotRef = useRef(rotation);
  const panRef = useRef(pan);
  zoomRef.current = zoom;
  rotRef.current = rotation;
  panRef.current = pan;

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const singleDragRef = useRef<{ startX: number; startY: number; panX: number; panY: number; t: number; pointerType: string } | null>(null);
  const pinchRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
    startZoom: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);
  const lastTapRef = useRef<{ t: number; x: number; y: number } | null>(null);
  const pinchCooldownUntilRef = useRef(0);
  const movedDuringPointerRef = useRef(false);

  useEffect(() => {
    onZoomChange?.(zoom);
  }, [zoom, onZoomChange]);

  useEffect(() => {
    onRotationChange?.(rotation);
  }, [rotation, onRotationChange]);

  /** Compute maximum allowed screen-pixel pan offset along X/Y for a given zoom & rotation. */
  const clampPan = useCallback(
    (px: number, py: number, z: number, rot: number): { x: number; y: number } => {
      if (z <= 1.001) return { x: 0, y: 0 };
      const el = containerRef.current;
      if (!el) return { x: px, y: py };
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (cw <= 0 || ch <= 0) return { x: 0, y: 0 };

      const rotated = Math.abs(rot % 180) === 90;
      let baseW = cw;
      let baseH = ch;
      if (mediaSize && mediaSize.width > 0 && mediaSize.height > 0) {
        // Fit unrotated media inside container FIRST (matching CSS scale() -> rotate()), then swap bounding box for 90/270 deg.
        const fit = Math.min(cw / mediaSize.width, ch / mediaSize.height);
        const fittedW = mediaSize.width * fit;
        const fittedH = mediaSize.height * fit;
        baseW = rotated ? fittedH : fittedW;
        baseH = rotated ? fittedW : fittedH;
      } else if (rotated) {
        baseW = cw;
        baseH = ch;
      }

      const maxX = Math.max(0, (baseW * z - cw) / 2);
      const maxY = Math.max(0, (baseH * z - ch) / 2);
      return { x: clamp(px, -maxX, maxX), y: clamp(py, -maxY, maxY) };
    },
    [mediaSize]
  );

  /** Zoom around a viewport point `(clientX, clientY)` so the pixel under it stays anchored. */
  const applyZoomAt = useCallback(
    (nextZoomRaw: number, clientX?: number, clientY?: number) => {
      const nextZoom = clamp(nextZoomRaw, minZoom, maxZoom);
      const prevZoom = zoomRef.current;
      if (nextZoom <= minZoom + 0.001) {
        zoomRef.current = minZoom;
        panRef.current = { x: 0, y: 0 };
        setZoomState(minZoom);
        setPanState({ x: 0, y: 0 });
        return;
      }
      const el = containerRef.current;
      if (el && clientX !== undefined && clientY !== undefined && prevZoom > 0) {
        const rect = el.getBoundingClientRect();
        const cx = clientX - (rect.left + rect.width / 2);
        const cy = clientY - (rect.top + rect.height / 2);
        const ratio = nextZoom / prevZoom;
        const rawX = cx - (cx - panRef.current.x) * ratio;
        const rawY = cy - (cy - panRef.current.y) * ratio;
        const nextPan = clampPan(rawX, rawY, nextZoom, rotRef.current);
        zoomRef.current = nextZoom;
        panRef.current = nextPan;
        setZoomState(nextZoom);
        setPanState(nextPan);
      } else {
        const ratio = prevZoom > 0 ? nextZoom / prevZoom : 1;
        const nextPan = clampPan(panRef.current.x * ratio, panRef.current.y * ratio, nextZoom, rotRef.current);
        zoomRef.current = nextZoom;
        panRef.current = nextPan;
        setZoomState(nextZoom);
        setPanState(nextPan);
      }
    },
    [minZoom, maxZoom, clampPan]
  );

  const reset = useCallback(() => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoomState(1);
    setPanState({ x: 0, y: 0 });
  }, []);

  const rotate = useCallback(() => {
    setRotation((r) => {
      const next = (r + 90) % 360;
      rotRef.current = next;
      const nextPan = clampPan(panRef.current.x, panRef.current.y, zoomRef.current, next);
      panRef.current = nextPan;
      setPanState(nextPan);
      return next;
    });
  }, [clampPan]);

  useImperativeHandle(
    ref,
    () => ({
      zoomIn: () => applyZoomAt(zoomRef.current * 1.5),
      zoomOut: () => applyZoomAt(zoomRef.current / 1.5),
      reset,
      rotate,
      setZoom: (z: number) => applyZoomAt(z),
    }),
    [applyZoomAt, reset, rotate]
  );

  // Re-clamp when viewport resizes or intrinsic media dimensions arrive.
  useEffect(() => {
    setPanState((p) => clampPan(p.x, p.y, zoomRef.current, rotRef.current));
  }, [clampPan]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      setPanState((p) => clampPan(p.x, p.y, zoomRef.current, rotRef.current));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [clampPan]);

  // Non-passive wheel listener for smooth cursor-anchored zoom.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement)?.closest("[data-zoom-ignore]")) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      applyZoomAt(zoomRef.current * factor, e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoomAt]);

  const startPinchFromMap = () => {
    const pts = [...pointersRef.current.values()];
    if (pts.length < 2) return;
    const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;
    pinchRef.current = {
      dist,
      midX,
      midY,
      startZoom: zoomRef.current,
      startPanX: panRef.current.x,
      startPanY: panRef.current.y,
    };
    singleDragRef.current = null;
    setIsGesturing(true);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Ignore primary mouse buttons outside left click or explicit interactive overlays.
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement)?.closest("[data-zoom-ignore]")) return;

    const el = containerRef.current;
    // Keep native <video controls> taps & scrubs completely untouched at 1× zoom;
    // only capture once zoomed in or when a 2nd finger starts a pinch.
    const isVideoEl = (e.target as HTMLElement)?.tagName === "VIDEO";
    if (!isVideoEl || zoomRef.current > 1.001) {
      try {
        el?.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }

    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    movedDuringPointerRef.current = false;

    if (pointersRef.current.size === 2) {
      // Capture BOTH pointers (finger 1 may have been uncaptured on <video> at 1x zoom).
      for (const pid of pointersRef.current.keys()) {
        try {
          el?.setPointerCapture(pid);
        } catch {
          /* ignore */
        }
      }
      startPinchFromMap();
      return;
    }

    if (pointersRef.current.size === 1) {
      singleDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        panX: panRef.current.x,
        panY: panRef.current.y,
        t: Date.now(),
        pointerType: e.pointerType,
      };
      if (zoomRef.current > 1) setIsGesturing(true);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size >= 2 && pinchRef.current) {
      movedDuringPointerRef.current = true;
      const pts = [...pointersRef.current.values()];
      const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const p = pinchRef.current;
      const nextZoom = clamp(p.startZoom * (dist / p.dist), minZoom, maxZoom);
      if (nextZoom <= minZoom + 0.001) {
        zoomRef.current = minZoom;
        panRef.current = { x: 0, y: 0 };
        setZoomState(minZoom);
        setPanState({ x: 0, y: 0 });
        return;
      }
      const el = containerRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const cx0 = p.midX - (rect.left + rect.width / 2);
        const cy0 = p.midY - (rect.top + rect.height / 2);
        const cx1 = midX - (rect.left + rect.width / 2);
        const cy1 = midY - (rect.top + rect.height / 2);
        const ratio = nextZoom / p.startZoom;
        const rawX = cx1 - (cx0 - p.startPanX) * ratio;
        const rawY = cy1 - (cy0 - p.startPanY) * ratio;
        const nextPan = clampPan(rawX, rawY, nextZoom, rotRef.current);
        zoomRef.current = nextZoom;
        panRef.current = nextPan;
        setZoomState(nextZoom);
        setPanState(nextPan);
      }
      return;
    }

    const drag = singleDragRef.current;
    if (!drag || pointersRef.current.size !== 1) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 6) movedDuringPointerRef.current = true;

    if (zoomRef.current > 1.001) {
      const nextPan = clampPan(drag.panX + dx, drag.panY + dy, zoomRef.current, rotRef.current);
      panRef.current = nextPan;
      setPanState(nextPan);
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, isCancel: boolean) => {
    // Ignore duplicate lostpointercapture fired right after pointerup releases capture.
    if (!pointersRef.current.has(e.pointerId)) return;
    const hadPinch = pinchRef.current !== null;
    const wasSingle = singleDragRef.current;
    pointersRef.current.delete(e.pointerId);

    try {
      if (containerRef.current?.hasPointerCapture(e.pointerId)) {
        containerRef.current.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }

    // Seamless 2 -> 1 handoff: re-anchor panning on the remaining finger immediately!
    if (pointersRef.current.size === 1) {
      pinchRef.current = null;
      pinchCooldownUntilRef.current = Date.now() + PINCH_COOLDOWN_MS;
      const [[, remaining]] = [...pointersRef.current.entries()];
      singleDragRef.current = {
        startX: remaining.x,
        startY: remaining.y,
        panX: panRef.current.x,
        panY: panRef.current.y,
        t: Date.now(),
        pointerType: e.pointerType,
      };
      setIsGesturing(zoomRef.current > 1);
      return;
    }

    if (pointersRef.current.size >= 2) {
      startPinchFromMap();
      return;
    }

    // 0 pointers left
    if (hadPinch) {
      pinchRef.current = null;
      pinchCooldownUntilRef.current = Date.now() + PINCH_COOLDOWN_MS;
    }
    singleDragRef.current = null;
    setIsGesturing(false);

    if (isCancel || hadPinch) return;

    // Swipe-to-prev/next ONLY when at 1× zoom and outside pinch cooldown.
    if (wasSingle && zoomRef.current <= 1.001 && Date.now() > pinchCooldownUntilRef.current) {
      const dx = e.clientX - wasSingle.startX;
      const dy = e.clientY - wasSingle.startY;
      const dt = Date.now() - wasSingle.t;
      if (
        onSwipe &&
        dt < SWIPE_MAX_MS &&
        Math.abs(dx) > SWIPE_MIN_PX &&
        Math.abs(dx) > Math.abs(dy) * 1.5
      ) {
        onSwipe(dx < 0 ? 1 : -1);
        return;
      }

      // Double-tap zoom detector (touch & pen; skip <video> so native controls aren't disrupted).
      if (!movedDuringPointerRef.current && wasSingle.pointerType !== "mouse" && (e.target as HTMLElement)?.tagName !== "VIDEO") {
        const now = Date.now();
        const prev = lastTapRef.current;
        if (prev && now - prev.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < DOUBLE_TAP_DIST_PX) {
          lastTapRef.current = null;
          if (zoomRef.current > 1.05) reset();
          else applyZoomAt(doubleTapZoom, e.clientX, e.clientY);
        } else {
          lastTapRef.current = { t: now, x: e.clientX, y: e.clientY };
        }
      }
    } else if (wasSingle && !movedDuringPointerRef.current && wasSingle.pointerType !== "mouse") {
      // Double-tap while zoomed in resets cleanly to 1×.
      const now = Date.now();
      const prev = lastTapRef.current;
      if (prev && now - prev.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < DOUBLE_TAP_DIST_PX) {
        lastTapRef.current = null;
        reset();
      } else {
        lastTapRef.current = { t: now, x: e.clientX, y: e.clientY };
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement)?.closest("[data-zoom-ignore]")) return;
    if ((e.target as HTMLElement)?.tagName === "VIDEO") return; // avoid fighting native video fullscreen dblclick
    if (zoomRef.current > 1.05) reset();
    else applyZoomAt(doubleTapZoom, e.clientX, e.clientY);
  };

  return (
    <div
      ref={containerRef}
      style={{ touchAction: "none" }}
      className={cn(
        "relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden select-none",
        zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
        className
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onLostPointerCapture={(e) => finishPointer(e, true)}
      onDoubleClick={onDoubleClick}
    >
      <div
        className="w-full h-full flex items-center justify-center will-change-transform"
        style={{
          // Translate in screen pixels FIRST, then scale & rotate around center.
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
          transition: isGesturing ? "none" : "transform 0.16s cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      >
        {children}
      </div>
    </div>
  );
});
