import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  RP_MAX_WIDTH,
  RP_MIN_WIDTH,
  RP_SNAP_CLOSE_THRESHOLD,
  SB_MAX_WIDTH,
  SB_MIN_EXPANDED,
  SB_SNAP_MINI_THRESHOLD,
} from '../app-types.js';

export function useResizablePanels() {
  const [sbWidth, setSbWidth] = useState(308);
  const [sbMini, setSbMini] = useState(false);
  const [sbResizing, setSbResizing] = useState(false);

  const [rpOpen, setRpOpen] = useState(false);
  const [rpWidth, setRpWidth] = useState(360);
  const [rpResizing, setRpResizing] = useState(false);

  const getRightPanelMaxAllowed = useCallback(() => {
    const leftW = sbMini ? 64 : sbWidth;
    return Math.min(RP_MAX_WIDTH, Math.max(RP_MIN_WIDTH, window.innerWidth - leftW - 340));
  }, [sbMini, sbWidth]);

  useEffect(() => {
    const onResize = () => {
      if (rpOpen) {
        setRpWidth((prev) => Math.max(RP_MIN_WIDTH, Math.min(getRightPanelMaxAllowed(), prev)));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [rpOpen, getRightPanelMaxAllowed]);

  const handleLeftResizerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setSbResizing(true);
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: PointerEvent) => {
      if (ev.clientX < SB_SNAP_MINI_THRESHOLD) {
        setSbMini(true);
      } else {
        setSbMini(false);
        setSbWidth(Math.max(SB_MIN_EXPANDED, Math.min(SB_MAX_WIDTH, Math.round(ev.clientX))));
      }
    };
    const onUp = () => {
      setSbResizing(false);
      document.body.style.cursor = '';
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const handleRightResizerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setRpResizing(true);
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: PointerEvent) => {
      const desired = window.innerWidth - ev.clientX;
      if (desired < RP_SNAP_CLOSE_THRESHOLD) {
        setRpOpen(false);
      } else {
        setRpOpen(true);
        setRpWidth(Math.max(RP_MIN_WIDTH, Math.min(getRightPanelMaxAllowed(), Math.round(desired))));
      }
    };
    const onUp = () => {
      setRpResizing(false);
      document.body.style.cursor = '';
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  return {
    sbWidth,
    setSbWidth,
    sbMini,
    setSbMini,
    sbResizing,
    rpOpen,
    setRpOpen,
    rpWidth,
    setRpWidth,
    rpResizing,
    getRightPanelMaxAllowed,
    handleLeftResizerDown,
    handleRightResizerDown,
  };
}
