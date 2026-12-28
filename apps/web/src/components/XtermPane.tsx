import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { RakkoWsClient } from '@rakko/ui-host-sdk';

export interface XtermPaneProps {
  client: RakkoWsClient | null;
  connected: boolean;
  cwd: string;
  theme: 'light' | 'dark';
}

function readTokenColor(varName: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return value || fallback;
}

/**
 * Interactive xterm.js terminal bound to workspace-node ConPTY / PTY over WebSocket (WN-07).
 * Theme colors are derived dynamically from @rakko/design-system CSS custom properties.
 */
export function XtermPane({ client, connected, cwd, theme }: XtermPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const closePtyRef = useRef<(() => void) | null>(null);
  const ptyIdRef = useRef<string | null>(null);

  const [running, setRunning] = useState(false);
  const [statusNote, setStatusNote] = useState('点击「启动终端」进入实时交互式 Shell');

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontSize: 12,
      lineHeight: 1.35,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      theme: {
        background: readTokenColor('--surface', ''),
        foreground: readTokenColor('--text-primary', ''),
        cursor: readTokenColor('--accent', ''),
        selectionBackground: readTokenColor('--surface-selected', ''),
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    fitAddon.fit();

    const dataDisp = term.onData((data) => {
      if (client && ptyIdRef.current) {
        client.sendPtyData(ptyIdRef.current, data);
      }
    });

    const ro = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (client && ptyIdRef.current) {
          client.resizePty(ptyIdRef.current, term.cols, term.rows);
        }
      } catch {
        // Ignore transient resize errors
      }
    });
    ro.observe(el);

    termRef.current = term;
    fitRef.current = fitAddon;

    return () => {
      ro.disconnect();
      dataDisp.dispose();
      closePtyRef.current?.();
      closePtyRef.current = null;
      ptyIdRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = {
      background: readTokenColor('--surface', ''),
      foreground: readTokenColor('--text-primary', ''),
      cursor: readTokenColor('--accent', ''),
      selectionBackground: readTokenColor('--surface-selected', ''),
    };
  }, [theme]);

  const startTerminal = () => {
    if (!client || !connected || !termRef.current) return;
    closePtyRef.current?.();
    const term = termRef.current;
    fitRef.current?.fit();
    term.reset();
    const id = `pty_${Date.now()}`;
    ptyIdRef.current = id;
    setRunning(true);
    setStatusNote(`已连接 · ${cwd}`);
    closePtyRef.current = client.openPty({
      ptyId: id,
      cwd,
      cols: term.cols || 90,
      rows: term.rows || 24,
      onData: (chunk) => term.write(chunk),
      onExit: (code) => {
        term.writeln(`\r\n[终端进程已退出 code=${code}]`);
        ptyIdRef.current = null;
        closePtyRef.current = null;
        setRunning(false);
        setStatusNote(`已退出 (code=${code})`);
      },
    });
    term.focus();
  };

  const stopTerminal = () => {
    closePtyRef.current?.();
    closePtyRef.current = null;
    ptyIdRef.current = null;
    setRunning(false);
    setStatusNote('终端已关闭');
  };

  const sendCtrlC = () => {
    if (client && ptyIdRef.current) {
      client.sendPtyData(ptyIdRef.current, '\x03');
    }
  };

  return (
    <div className="rk-xterm-wrap">
      <div className="rk-capsules">
        {!running ? (
          <button
            type="button"
            className="rk-capsule"
            data-accent="true"
            disabled={!connected}
            onClick={startTerminal}
          >
            启动终端
          </button>
        ) : (
          <>
            <button type="button" className="rk-capsule" onClick={sendCtrlC}>
              Ctrl+C
            </button>
            <button type="button" className="rk-capsule rk-capsule-danger" onClick={stopTerminal}>
              关闭终端
            </button>
          </>
        )}
        <button type="button" className="rk-capsule" onClick={() => termRef.current?.clear()}>
          清屏
        </button>
      </div>
      <div className="rk-section-label font-mono rk-truncate">{statusNote}</div>
      <div ref={hostRef} className="rk-xterm-host" />
    </div>
  );
}
