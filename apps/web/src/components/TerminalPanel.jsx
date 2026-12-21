import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { MSG } from '../lib/protocol.js';

const QUICK_KEYS = [
  { label: 'Ctrl+C', seq: '\x03' },
  { label: 'Ctrl+D', seq: '\x04' },
  { label: 'Tab', seq: '\t' },
  { label: '↑', seq: '\x1b[A' },
  { label: '↓', seq: '\x1b[B' },
  { label: '←', seq: '\x1b[D' },
  { label: '→', seq: '\x1b[C' },
  { label: 'Esc', seq: '\x1b' },
  { label: '|', seq: '|' },
  { label: '~', seq: '~' },
];

const THEME = {
  background: '#0b0c0e',
  foreground: '#e4e6eb',
  cursor: '#3b82f6',
  selectionBackground: 'rgba(59, 130, 246, 0.28)',
  black: '#111214',
  red: '#ef4444',
  green: '#22c55e',
  yellow: '#eab308',
  blue: '#3b82f6',
  magenta: '#a855f7',
  cyan: '#06b6d4',
  white: '#e4e6eb',
  brightBlack: '#6b7280',
  brightRed: '#f87171',
  brightGreen: '#4ade80',
  brightYellow: '#facc15',
  brightBlue: '#60a5fa',
  brightMagenta: '#c084fc',
  brightCyan: '#22d3ee',
  brightWhite: '#ffffff',
};

function defaultShellFor(platform) {
  const p = String(platform || '').toLowerCase();
  if (p) return p.includes('win') ? 'powershell' : 'bash';
  return typeof navigator !== 'undefined' && navigator.userAgent.includes('Win') ? 'powershell' : 'bash';
}

function createTermId() {
  return `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function TerminalPanel({ tier, transport, authSeq = 0, ptyEventsRef, ptyTick, remotePlatform = '' }) {
  const termIdRef = useRef(createTermId());
  const [shell, setShell] = useState(() => defaultShellFor(remotePlatform));
  const shellTouchedRef = useRef(false);
  const [status, setStatus] = useState('已断开');
  const hostRef = useRef(null);
  const termRef = useRef(null);
  const fitRef = useRef(null);
  const openedRef = useRef(false);
  const historyRef = useRef('');
  const transportRef = useRef(transport);
  const shellRef = useRef(shell);
  const lastTransportRef = useRef(null);
  const lastAuthSeqRef = useRef(0);

  transportRef.current = transport;
  shellRef.current = shell;

  useEffect(() => {
    if (!shellTouchedRef.current && remotePlatform) {
      setShell(defaultShellFor(remotePlatform));
    }
  }, [remotePlatform]);

  const sendRaw = (data) => {
    transportRef.current?.sendJson({ type: MSG.PTY_INPUT, id: termIdRef.current, data });
  };

  const fitNow = () => {
    const fit = fitRef.current;
    const term = termRef.current;
    if (!fit || !term) return;
    try {
      fit.fit();
      transportRef.current?.sendJson({
        type: MSG.PTY_RESIZE,
        id: termIdRef.current,
        cols: term.cols,
        rows: term.rows,
      });
    } catch {}
  };

  // Create the xterm instance once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      scrollback: 8000,
      fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, monospace',
      fontSize: tier === 'phone' ? 11 : 12.5,
      lineHeight: 1.2,
      theme: THEME,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    if (historyRef.current) {
      term.write(historyRef.current);
    }

    // All keystrokes (incl. arrows, Ctrl combos, IME-committed text) go straight to the PTY.
    term.onData((data) => sendRaw(data));
    term.onResize(() => {
      transportRef.current?.sendJson({
        type: MSG.PTY_RESIZE,
        id: termIdRef.current,
        cols: term.cols,
        rows: term.rows,
      });
    });

    const timer = setTimeout(() => {
      try {
        fit.fit();
      } catch {}
      term.focus();
    }, 60);

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {}
      });
      ro.observe(host);
    }
    window.addEventListener('resize', fitNow);

    return () => {
      clearTimeout(timer);
      ro?.disconnect();
      window.removeEventListener('resize', fitNow);
      try {
        term.dispose();
      } catch {}
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tier]);

  // Re-open the shell once the terminal exists and transport is authenticated
  // (including after auto-reconnect or Relay <-> WebRTC channel switch where authSeq increments).
  useEffect(() => {
    const term = termRef.current;
    if (!term || !transport || authSeq <= 0) return;
    if (openedRef.current && lastTransportRef.current === transport && lastAuthSeqRef.current === authSeq) return;
    lastTransportRef.current = transport;
    lastAuthSeqRef.current = authSeq;
    const nextId = createTermId();
    termIdRef.current = nextId;
    openedRef.current = true;
    setStatus('连接中');
    transport.sendJson({
      type: MSG.PTY_OPEN,
      id: nextId,
      shell: shellRef.current,
      cols: term.cols || (tier === 'phone' ? 60 : 110),
      rows: term.rows || (tier === 'phone' ? 20 : 30),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport, authSeq]);

  // Close whichever PTY is currently active when unmounting or swapping transport objects.
  useEffect(() => () => {
    if (openedRef.current) {
      openedRef.current = false;
      transport?.sendJson({ type: MSG.PTY_CLOSE, id: termIdRef.current });
    }
  }, [transport]);

  // Stream PTY output into the terminal emulator (full ANSI/VT support).
  useEffect(() => {
    const events = ptyEventsRef.current || [];
    const term = termRef.current;
    if (!events.length) return;
    for (const ev of events.splice(0)) {
      if (ev.id !== termIdRef.current) continue;
      if (ev.kind === 'opened') {
        setStatus('已连接');
      } else if (ev.kind === 'output') {
        historyRef.current += ev.text;
        if (historyRef.current.length > 200000) {
          historyRef.current = historyRef.current.slice(-120000);
        }
        term?.write(ev.text);
      } else if (ev.kind === 'exit') {
        setStatus(`已退出 (${ev.code ?? 0})`);
        term?.write(`\r\n\x1b[33m[进程已退出，退出码 ${ev.code ?? 0}]\x1b[0m\r\n`);
      }
    }
  }, [ptyTick, ptyEventsRef]);

  const restart = (targetShell = shell) => {
    const term = termRef.current;
    setStatus('连接中');
    const prevId = termIdRef.current;
    const nextId = createTermId();
    termIdRef.current = nextId;
    openedRef.current = true;
    historyRef.current = '';
    transportRef.current?.sendJson({ type: MSG.PTY_CLOSE, id: prevId });
    term?.reset();
    transportRef.current?.sendJson({
      type: MSG.PTY_OPEN,
      id: nextId,
      shell: targetShell,
      cols: term?.cols || 110,
      rows: term?.rows || 30,
    });
    term?.focus();
  };

  return (
    <div className={`terminal-panel tier-${tier}`}>
      <div className="panel-toolbar">
        <div className="panel-title">
          <strong>终端</strong>
          <span className="status-pill">{status}</span>
        </div>
        <div className="panel-controls">
          <select
            className="compact-select"
            value={shell}
            onChange={(e) => {
              shellTouchedRef.current = true;
              setShell(e.target.value);
              restart(e.target.value);
            }}
          >
            <option value="powershell">PowerShell</option>
            <option value="cmd">CMD</option>
            <option value="pwsh">pwsh / sh</option>
            <option value="bash">bash</option>
          </select>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              historyRef.current = '';
              termRef.current?.reset();
            }}
          >
            清屏
          </button>
          <button type="button" className="btn-secondary" onClick={() => restart(shell)}>
            重启
          </button>
        </div>
      </div>

      <div className="xterm-host" ref={hostRef} onClick={() => termRef.current?.focus()} />

      <div className="term-quick-strip">
        {QUICK_KEYS.map((item) => (
          <button
            key={item.label}
            type="button"
            className="vkey-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              sendRaw(item.seq);
              termRef.current?.focus();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}
