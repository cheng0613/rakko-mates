import { useCallback, useEffect, useRef, useState } from 'react';

export interface ScrubberTurnItem {
  id: string;
  index: number;
  prompt: string;
  reply: string;
  timeLabel: string;
  sourceLabel: string;
}

/** Pure Gaussian fisheye curve (6px baseline -> 26px peak). */
export function computeFisheyeFactor(distancePx: number, sigmaPx = 26): number {
  return Math.exp(-(distancePx * distancePx) / (2 * sigmaPx * sigmaPx));
}

export function computeFisheyeWidthPx(distancePx: number, basePx = 6, extraPx = 20, sigmaPx = 26): number {
  return basePx + extraPx * computeFisheyeFactor(distancePx, sigmaPx);
}

/** Symmetric discrete step widths matching Cindy's crisp left-edge ruler (6 / 10 / 14 / 20 / 26px). */
export function computeScrubberStepWidthPx(stepDistance: number): number {
  const d = Math.abs(Math.round(stepDistance));
  if (d === 0) return 26;
  if (d === 1) return 20;
  if (d === 2) return 14;
  if (d === 3) return 10;
  return 6;
}

export interface TurnScrubberProps {
  items: ScrubberTurnItem[];
  activeIndex: number;
  onJumpTo: (turnId: string, index: number) => void;
}

export function TurnScrubber({ items, activeIndex, onJumpTo }: TurnScrubberProps) {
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
      setHoveredIdx(null);
    }, 150);
  }, [cancelHide]);

  const handlePointerMove = useCallback(
    (clientY: number) => {
      cancelHide();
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
        const relY = closestCenterY - railRect.top - 72;
        setPreviewTop(Math.max(8, Math.min(relY, Math.max(8, railRect.height - 160))));
      }
    },
    [cancelHide, items.length],
  );

  if (items.length === 0) return null;

  const isHovering = hoveredIdx !== null;
  const previewItem = hoveredIdx !== null ? items[hoveredIdx] : null;

  return (
    <>
      <nav
        ref={railRef}
        className={`rk-scrubber${isHovering ? ' hovering' : ''}`}
        aria-label="对话轮次快捷跳转"
        onPointerMove={(e) => handlePointerMove(e.clientY)}
        onPointerLeave={scheduleHide}
      >
        <div className="rk-scrubber-track">
          {items.map((item, idx) => {
            const widthPx = isHovering
              ? computeScrubberStepWidthPx(idx - hoveredIdx)
              : idx === activeIndex
                ? 10
                : 6;
            const tone: 'peak' | 'active' | 'idle' = isHovering
              ? idx === hoveredIdx
                ? 'peak'
                : 'idle'
              : idx === activeIndex
                ? 'active'
                : 'idle';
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
                  style={{ width: `${widthPx}px` }}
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
            <span>{previewItem.timeLabel}</span>
          </div>
          <div className="rk-sp-prompt">{previewItem.prompt}</div>
          <div className="rk-sp-reply">{previewItem.reply || '等待助手回复…'}</div>
        </div>
      )}
    </>
  );
}
