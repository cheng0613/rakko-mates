import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right';

export interface TooltipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipPositionInput {
  trigger: TooltipRect;
  tip: { width: number; height: number };
  viewport: { width: number; height: number };
  preferredSide?: TooltipSide;
  gap?: number;
  edgePadding?: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
  side: TooltipSide;
}

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, v));
}

export function computeTooltipPosition({
  trigger,
  tip,
  viewport,
  preferredSide = 'bottom',
  gap = 8,
  edgePadding = 8,
}: TooltipPositionInput): TooltipPosition {
  let side: TooltipSide = preferredSide;

  if (side === 'bottom') {
    const fitsBottom = trigger.bottom + gap + tip.height <= viewport.height - edgePadding;
    const fitsTop = trigger.top - gap - tip.height >= edgePadding;
    if (!fitsBottom && fitsTop) side = 'top';
  } else if (side === 'top') {
    const fitsTop = trigger.top - gap - tip.height >= edgePadding;
    const fitsBottom = trigger.bottom + gap + tip.height <= viewport.height - edgePadding;
    if (!fitsTop && fitsBottom) side = 'bottom';
  } else if (side === 'right') {
    const fitsRight = trigger.right + gap + tip.width <= viewport.width - edgePadding;
    const fitsLeft = trigger.left - gap - tip.width >= edgePadding;
    if (!fitsRight && fitsLeft) side = 'left';
  } else if (side === 'left') {
    const fitsLeft = trigger.left - gap - tip.width >= edgePadding;
    const fitsRight = trigger.right + gap + tip.width <= viewport.width - edgePadding;
    if (!fitsLeft && fitsRight) side = 'right';
  }

  let left = 0;
  let top = 0;
  if (side === 'bottom') {
    left = trigger.left + (trigger.width - tip.width) / 2;
    top = trigger.bottom + gap;
  } else if (side === 'top') {
    left = trigger.left + (trigger.width - tip.width) / 2;
    top = trigger.top - tip.height - gap;
  } else if (side === 'right') {
    left = trigger.right + gap;
    top = trigger.top + (trigger.height - tip.height) / 2;
  } else {
    left = trigger.left - tip.width - gap;
    top = trigger.top + (trigger.height - tip.height) / 2;
  }

  return {
    left: Math.round(clamp(left, edgePadding, viewport.width - tip.width - edgePadding)),
    top: Math.round(clamp(top, edgePadding, viewport.height - tip.height - edgePadding)),
    side,
  };
}

const SHOW_DELAY_MS = 260;
const WARM_DELAY_MS = 60;
const WARM_WINDOW_MS = 350;

export function findTooltipHost(
  target: EventTarget | null,
  stashedTitles?: WeakMap<HTMLElement, string>,
): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  let cur: Element | null = target;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur instanceof HTMLElement && cur.tagName !== 'IFRAME') {
      const explicit = cur.getAttribute('data-tooltip');
      const nativeTitle = cur.getAttribute('title');
      const stashed = stashedTitles?.get(cur);
      if ((explicit && explicit.trim()) || (nativeTitle && nativeTitle.trim()) || (stashed && stashed.trim())) {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function resolvePreferredSide(el: HTMLElement): TooltipSide {
  const explicit = el.getAttribute('data-tooltip-side');
  if (explicit === 'top' || explicit === 'bottom' || explicit === 'left' || explicit === 'right') {
    return explicit;
  }
  if (el.closest('.rk-sidebar.mini') || el.classList.contains('rk-sb-nav-item')) {
    return 'right';
  }
  return 'bottom';
}

interface ActiveTip {
  el: HTMLElement;
  text: string;
  preferredSide: TooltipSide;
}

export function TooltipLayer() {
  const [active, setActive] = useState<ActiveTip | null>(null);
  const [pos, setPos] = useState<TooltipPosition>({ left: -9999, top: -9999, side: 'bottom' });
  const [open, setOpen] = useState(false);

  const tipRef = useRef<HTMLDivElement | null>(null);
  const stashedTitlesRef = useRef(new WeakMap<HTMLElement, string>());
  const currentHostRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastClosedAtRef = useRef<number>(0);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const restoreNativeTitle = (el: HTMLElement | null) => {
      if (!el) return;
      const stashed = stashedTitlesRef.current.get(el);
      if (stashed !== undefined) {
        stashedTitlesRef.current.delete(el);
        if (el.isConnected && el.getAttribute('title') === null) {
          el.setAttribute('title', stashed);
        }
      }
    };

    const hideNow = () => {
      clearTimer();
      restoreNativeTitle(currentHostRef.current);
      currentHostRef.current = null;
      setOpen(false);
      setActive((prev) => {
        if (prev) lastClosedAtRef.current = Date.now();
        return null;
      });
    };

    const scheduleShow = (el: HTMLElement, immediate = false) => {
      const explicit = el.getAttribute('data-tooltip')?.trim();
      const nativeTitle = el.getAttribute('title')?.trim();
      const stashed = stashedTitlesRef.current.get(el);
      const text = explicit || nativeTitle || stashed || '';
      if (!text) return;

      if (currentHostRef.current && currentHostRef.current !== el) {
        restoreNativeTitle(currentHostRef.current);
      }
      currentHostRef.current = el;

      if (!explicit && nativeTitle) {
        stashedTitlesRef.current.set(el, nativeTitle);
        el.removeAttribute('title');
      }

      clearTimer();
      const isWarm = Date.now() - lastClosedAtRef.current < WARM_WINDOW_MS;
      const delay = immediate ? 0 : isWarm ? WARM_DELAY_MS : SHOW_DELAY_MS;
      const preferredSide = resolvePreferredSide(el);

      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (!el.isConnected || currentHostRef.current !== el) return;
        setActive({ el, text, preferredSide });
      }, delay);
    };

    const onMouseOver = (ev: MouseEvent) => {
      const host = findTooltipHost(ev.target, stashedTitlesRef.current);
      if (!host) {
        if (currentHostRef.current) hideNow();
        return;
      }
      if (host === currentHostRef.current) return;
      scheduleShow(host);
    };

    const onMouseOut = (ev: MouseEvent) => {
      const cur = currentHostRef.current;
      if (!cur) return;
      const next = ev.relatedTarget;
      if (next instanceof Node && cur.contains(next)) return;
      const nextHost = findTooltipHost(next, stashedTitlesRef.current);
      if (nextHost && nextHost === cur) return;
      hideNow();
    };

    const onFocusIn = (ev: FocusEvent) => {
      const host = findTooltipHost(ev.target, stashedTitlesRef.current);
      if (!host) return;
      // Show on keyboard focus only so mouse clicks do not leave tooltips stuck
      try {
        if (!host.matches(':focus-visible')) return;
      } catch {
        return;
      }
      scheduleShow(host, true);
    };

    const onFocusOut = () => {
      if (currentHostRef.current) hideNow();
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' || ev.key === 'Tab') {
        if (currentHostRef.current) hideNow();
      }
    };

    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('pointerdown', hideNow, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', hideNow, true);
    window.addEventListener('blur', hideNow);

    return () => {
      clearTimer();
      restoreNativeTitle(currentHostRef.current);
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('pointerdown', hideNow, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', hideNow, true);
      window.removeEventListener('blur', hideNow);
    };
  }, []);

  useLayoutEffect(() => {
    if (!active || !tipRef.current || !active.el.isConnected) {
      setOpen(false);
      return;
    }
    const triggerRect = active.el.getBoundingClientRect();
    const tipRect = tipRef.current.getBoundingClientRect();
    const nextPos = computeTooltipPosition({
      trigger: {
        left: triggerRect.left,
        top: triggerRect.top,
        right: triggerRect.right,
        bottom: triggerRect.bottom,
        width: triggerRect.width,
        height: triggerRect.height,
      },
      tip: { width: tipRect.width, height: tipRect.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      preferredSide: active.preferredSide,
    });
    setPos(nextPos);
    const raf = window.requestAnimationFrame(() => setOpen(true));
    return () => window.cancelAnimationFrame(raf);
  }, [active]);

  if (!active) return null;

  return (
    <div
      ref={tipRef}
      className="rk-tooltip"
      role="tooltip"
      data-open={open ? 'true' : 'false'}
      data-side={pos.side}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
    >
      {active.text}
    </div>
  );
}
