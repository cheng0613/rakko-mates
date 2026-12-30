import { useEffect, useState } from 'react';
import type { DesktopBridge } from '@rakko/ui-host-sdk';

export interface WindowControlsProps {
  bridge: DesktopBridge | null;
  platform?: string;
}

/** Custom frameless window caption controls matching Atom One Light/Dark theme (Windows/Linux only; macOS uses native hiddenInset traffic lights). */
export function WindowControls({ bridge, platform }: WindowControlsProps) {
  const [maximized, setMaximized] = useState(false);
  const isMac =
    platform !== undefined
      ? platform === 'darwin'
      : typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);

  useEffect(() => {
    if (!bridge || isMac) return;
    let active = true;
    void bridge.windowIsMaximized().then((m) => {
      if (active) setMaximized(m);
    }).catch(() => {});
    const unsub = bridge.onWindowStateChange(({ maximized: next }) => {
      setMaximized(next);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [bridge, isMac]);

  if (!bridge || isMac) return null;

  return (
    <div className="rk-win-ctrls" role="group" aria-label="窗口控制">
      <button
        type="button"
        className="rk-win-btn"
        title="最小化"
        aria-label="最小化"
        onClick={() => void bridge.windowMinimize()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round">
          <path d="M1 5h8" />
        </svg>
      </button>
      <button
        type="button"
        className="rk-win-btn"
        title={maximized ? '向下还原' : '最大化'}
        aria-label={maximized ? '向下还原' : '最大化'}
        onClick={() => {
          void bridge.windowToggleMaximize().then((next) => setMaximized(next));
        }}
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1">
            <rect x="1.2" y="2.8" width="5.8" height="5.8" rx="0.8" />
            <path d="M3 2.8V1.8a.6.6 0 0 1 .6-.6h4.6a.6.6 0 0 1 .6.6v4.6a.6.6 0 0 1-.6.6H7" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1">
            <rect x="1.5" y="1.5" width="7" height="7" rx="0.9" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="rk-win-btn close"
        title="关闭"
        aria-label="关闭"
        onClick={() => void bridge.windowClose()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
          <path d="M1.5 1.5 8.5 8.5M8.5 1.5 1.5 8.5" />
        </svg>
      </button>
    </div>
  );
}
