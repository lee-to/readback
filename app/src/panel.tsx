import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Side = "sidebar" | "inspector";

function storedWidth(key: string) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch { return undefined; }
}

export function ReviewPanel({ side, children }: { side: Side; children: ReactNode }) {
  const left = side === "sidebar";
  const key = "readback.width." + side;
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | undefined>(undefined);
  const [available, setAvailable] = useState(0);
  const [preferred, setPreferred] = useState(() => storedWidth(key));
  const [dragWidth, setDragWidth] = useState<number>();
  useLayoutEffect(() => {
    const workspace = ref.current!.parentElement!;
    const measure = () => setAvailable(workspace.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  const horizontal = available > (left ? 610 : 930);
  const min = left ? 155 : 235;
  const max = Math.max(min, Math.min(left ? 460 : 580, Math.floor(available * (left ? .30 : .36))));
  const clamp = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  const standard = left ? (available <= 930 ? 165 : available <= 1140 ? 190 : 224) : (available <= 1140 ? 275 : 320);
  const width = clamp(dragWidth ?? preferred ?? standard);
  const label = left ? "Ширина списка сессий" : "Ширина инспектора";

  function save(value?: number) {
    setPreferred(value);
    try {
      if (value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch { /* Keep the chosen size for this visit when storage is unavailable. */ }
  }
  function at(x: number) {
    const start = drag.current!;
    return clamp(start.width + (left ? 1 : -1) * (x - start.x));
  }

  return <aside id={id} ref={ref} className={side} style={horizontal ? { width } : undefined}>
    {horizontal && <div className="panel-divider" role="separator" aria-orientation="vertical" tabIndex={0}
      aria-label={label} aria-controls={id} aria-valuemin={min} aria-valuemax={max}
      aria-valuenow={width} aria-valuetext={width + " пикселей"}
      title={label + " · Двойной щелчок вернёт исходный размер"}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width };
      }}
      onPointerMove={(event) => {
        if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) setDragWidth(at(event.clientX));
      }}
      onPointerUp={(event) => {
        if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) save(at(event.clientX));
      }}
      onLostPointerCapture={() => { drag.current = undefined; setDragWidth(undefined); }}
      onDoubleClick={() => save()}
      onKeyDown={(event) => {
        const delta = left ? 16 : -16;
        const keys: Record<string, number> = { ArrowLeft: width - delta, ArrowRight: width + delta, Home: min, End: max };
        if (!(event.key in keys)) return;
        event.preventDefault();
        save(clamp(keys[event.key]));
      }} />}
    <div className="panel-content" role="region" aria-label={left ? "Сессии и требования" : "Детали блока"}>{children}</div>
  </aside>;
}
