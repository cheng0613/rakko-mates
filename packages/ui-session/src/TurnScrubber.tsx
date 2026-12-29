import { useCallback, useEffect, useRef, useState } from 'react';

export interface ScrubberTurnItem {
  id: string;
  index: number;
  prompt: string;
  reply: string;
  timeLabel: string;
  sourceLabel: string;
}

/** Pure Gaussian fisheye curve (8px baseline -> 30px peak) matching Cindy's left-edge ruler. */
export function computeFisheyeFactor(distancePx: number, sigmaPx = 26): number {
  return Math.exp(-(distancePx * distancePx) / (2 * sigmaPx * sigmaPx));
}

export function computeFisheyeWidthPx(distancePx: number, basePx = 8, extraPx = 22, sigmaPx = 26): number {
  return basePx + extraPx * computeFisheyeFactor(distancePx, sigmaPx);
}

export interface TurnScrubberProps {
  items: ScrubberTurnItem[];
  activeIndex: number;
  onJumpTo: (turnId: string, index: number) => void;
}

export function TurnScrubber({ items, activeIndex, onJumpTo }: TurnScrubberProps) {
  const [pointerY, setPointerY] = useState<number | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [previewTop, setPreviewTop] = useState(16);
  const railRef = useRef<HTMLElement | null>(null);
  const tickRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  const cancelHide = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(() => {
    cancelHide();
    hideTimerRef.current = setTimeout(() => {
      setPointerY(null);
      setHoveredIdx(null);
    }, 150);
  }, [cancelHide]);

  const handlePointerMove = useCallback(
    (clientY: number) => {
      cancelHide();
      setPointerY(clientY);
      const railRect = railRef.current?.getBoundingClientRect();
      let closest = 0;
      let minDist = Infinity;
      let closestCenterY = clientY;
      for (let i = 0; i < items.length; i += 1) {
        const btn = tickRefs.current[i];
        if (!btn) continue;
        const r = btn.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        const dist = Math.abs(clientY - cy);
        if (dist < minDist) {
          minDist = dist;
          closest = i;
          closestCenterY = cy;
        }
      }
      setHoveredIdx(closest);
      if (railRect) {
        const relY = closestCenterY - railRect.top - 78;
        setPreviewTop(Math.max(8, Math.min(relY, Math.max(8, railRect.height - 176))));
      }
    },
    [cancelHide, items.length],
  );

  if (items.length === 0) return null;

  const previewItem = hoveredIdx !== null ? items[hoveredIdx] : null;

  return (
    <>
      <nav
        ref={railRef}
        className="rk-scrubber"
        aria-label="对话轮次快捷跳转"
        onPointerMove={(e) => handlePointerMove(e.clientY)}
        onPointerLeave={scheduleHide}
      >
        <div className="rk-scrubber-track">
          {items.map((item, idx) => {
            let widthPx = idx === activeIndex ? 14 : 8;
            let tone: 'peak' | 'mid' | 'base' = idx === activeIndex ? 'mid' : 'base';
            if (pointerY !== null) {
              const btn = tickRefs.current[idx];
              if (btn) {
                const r = btn.getBoundingClientRect();
                const dist = Math.abs(pointerY - (r.top + r.height / 2));
                const factor = computeFisheyeFactor(dist);
                widthPx = computeFisheyeWidthPx(dist);
                tone = factor > 0.85 ? 'peak' : factor > 0.35 ? 'mid' : 'base';
              }
            }
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tickRefs.current[idx] = el;
                }}
                type="button"
                className="rk-scrubber-tick"
                aria-label={`跳转到第 ${idx + 1} 轮：${item.prompt.slice(0, 32)}`}
                onClick={() => {
                  onJumpTo(item.id, idx);
                  scheduleHide();
                }}
              >
                <span
                  className="rk-scrubber-bar"
                  data-tone={tone}
                  style={{ width: `${widthPx.toFixed(1)}px` }}
                />
              </button>
            );
          })}
        </div>
      </nav>

      {previewItem && (
        <div
          className="rk-scrubber-preview"
          role="tooltip"
          style={{ top: `${Math.round(previewTop)}px` }}
          onPointerEnter={cancelHide}
          onPointerLeave={scheduleHide}
          onClick={() => {
            onJumpTo(previewItem.id, previewItem.index);
            scheduleHide();
          }}
        >
          <div className="rk-sp-meta tabular-nums">
            <span>你</span>
            <span className="rk-sp-sep">·</span>
            <span>{previewItem.sourceLabel}</span>
            <span className="rk-sp-sep">·</span>
            <span>{previewItem.timeLabel}</span>
          </div>
          <div className="rk-sp-prompt">{previewItem.prompt}</div>
          <div className="rk-sp-reply">{previewItem.reply || '等待助手回复…'}</div>
          <div className="rk-sp-foot tabular-nums">
            <span>
              第 {previewItem.index + 1} / {items.length} 轮
            </span>
            <span>点击立即跳转 ↵</span>
          </div>
        </div>
      )}
    </>
  );
}
