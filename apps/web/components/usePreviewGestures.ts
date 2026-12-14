import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";

type Point = { x: number; y: number };
type Transform = Point & { scale: number };
const initial: Transform = { scale: 1, x: 0, y: 0 };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

export function usePreviewGestures(imageId: string, onPrevious?: () => void, onNext?: () => void) {
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const start = useRef<Point | null>(null);
  const lastTap = useRef<{ point: Point; timer: number } | null>(null);
  const [controls, setControls] = useState(true);
  const [view, setView] = useState(initial);

  function clearTap() {
    window.clearTimeout(lastTap.current?.timer);
    lastTap.current = null;
  }

  useLayoutEffect(() => {
    const reset = () => {
      pointers.current.clear();
      start.current = null;
      clearTap();
      setView(initial);
      setControls(true);
    };
    reset();
    window.addEventListener("resize", reset);
    return () => {
      clearTap();
      window.removeEventListener("resize", reset);
    };
  }, [imageId]);

  // 以手指中点为缩放中心，限制位移，避免把图片拖出屏幕。
  function transform(from: Point, to: Point, factor: number) {
    const area = stage.current;
    const picture = frame.current;
    if (!area || !picture) return;
    const bounds = area.getBoundingClientRect();
    const width = picture.offsetWidth;
    const height = picture.offsetHeight;
    setView((previous) => {
      const scale = Math.min(4, Math.max(1, previous.scale * factor));
      if (scale === 1) return initial;
      const ratio = scale / previous.scale;
      const limit = (value: number, size: number, viewport: number) => {
        const max = Math.max(0, (size * scale - viewport) / 2);
        return Math.max(-max, Math.min(max, value));
      };
      const cx = bounds.left + bounds.width / 2;
      const cy = bounds.top + bounds.height / 2;
      return {
        scale,
        x: limit(to.x - cx - (from.x - cx - previous.x) * ratio, width, bounds.width),
        y: limit(to.y - cy - (from.y - cy - previous.y) * ratio, height, bounds.height)
      };
    });
  }

  function toggleZoom(point?: Point) {
    if (view.scale > 1) setView(initial);
    else if (point) transform(point, point, 2);
    else setView({ ...initial, scale: 2 });
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    start.current = pointers.current.size === 1 ? point : null;
    if (!start.current) clearTap();
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = pointers.current;
    const from = active.get(event.pointerId);
    if (!from) return;
    const to = { x: event.clientX, y: event.clientY };
    active.set(event.pointerId, to);
    const other = Array.from(active.values()).find((point) => point !== to);
    if (other) {
      transform(midpoint(from, other), midpoint(to, other), distance(to, other) / Math.max(1, distance(from, other)));
    } else if (view.scale > 1) {
      transform(from, to, 1);
    }
  }

  function endPointer(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const origin = start.current;
    start.current = null;
    if (!origin || event.type !== "pointerup") return;
    const point = { x: event.clientX, y: event.clientY };
    const dx = point.x - origin.x;
    const dy = point.y - origin.y;
    if (distance(origin, point) > 10) {
      clearTap();
      if (view.scale === 1 && Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        if (dx < 0) onNext?.();
        else onPrevious?.();
      }
      return;
    }
    const double = lastTap.current && distance(lastTap.current.point, point) < 32;
    clearTap();
    if (double) toggleZoom(point);
    else
      lastTap.current = {
        point,
        timer: window.setTimeout(() => {
          lastTap.current = null;
          setControls((visible) => !visible);
        }, 280)
      };
  }

  return {
    controls,
    setControls,
    view,
    toggleZoom,
    frame,
    stageProps: {
      ref: stage,
      onPointerDown,
      onPointerMove,
      onPointerUp: endPointer,
      onPointerCancel: endPointer,
      onLostPointerCapture: endPointer
    }
  };
}
