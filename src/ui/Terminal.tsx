// The terminal tab: shells in a pseudo console (server/terminals.ts), drawn with xterm.js. Terminals outlive the tab:
// their xterm instances live here, and the server keeps recent output for a window that reconnects.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { call } from './api';
import { EmptyState } from './Mascot';
import { PtyFeeds, type Copy } from './ptyfeed';
import { useApp } from './util';

interface TermInfo {
  id: string;
  shell: string;
  title: string;
  cwd: string;
  alive: boolean;
  code?: number;
}

interface Live {
  xterm: XTerm;
  fit: FitAddon;
  host: HTMLDivElement;
  /** Input not sent yet: keys go out in order, one request at a time. */
  queue: string;
  sending: boolean;
}

const lives = new Map<string, Live>();
const listeners = new Set<(list: TermInfo[]) => void>();
const pty = new PtyFeeds<TermInfo>(
  () => call('pty.info'),
  (list) => listeners.forEach((l) => l(list)),
);
/** Terminals this window has listed: one that appears later (a task's dev server) is brought to the front. */
const known = new Set<string>();

/** Feeds terminal events in from the app's event stream; returns false for other events. */
export const ptyEvent = (ev: any): boolean => pty.event(ev);
/** Gets what came while this window had no connection. */
export const ptySync = (): Promise<void> => pty.sync();

function sendInput(id: string, live: Live): void {
  if (live.sending || !live.queue) return;
  const data = live.queue;
  live.queue = '';
  live.sending = true;
  void call('pty.input', { id, data })
    .catch(() => undefined)
    .finally(() => {
      live.sending = false;
      sendInput(id, live);
    });
}

/** The view of a terminal, with what is known of its output. */
function makeLive(id: string): Live {
  const xterm = new XTerm({
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "D2Coding", monospace',
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    theme: { background: '#0f1218', foreground: '#d6dae3', cursor: '#d6dae3', selectionBackground: '#3a4a6a' },
  });
  const fit = new FitAddon();
  xterm.loadAddon(fit);
  const host = document.createElement('div');
  host.className = 'xterm-host';
  const live: Live = { xterm, fit, host, queue: '', sending: false };
  pty.attach(id, xterm);
  xterm.onData((d) => {
    live.queue += d;
    sendInput(id, live);
  });
  // Ctrl+C copies when text is selected (otherwise it interrupts); Ctrl+V pastes through the browser's paste event.
  xterm.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
    const k = e.key.toLowerCase();
    if (k === 'c' && xterm.hasSelection()) {
      void navigator.clipboard?.writeText(xterm.getSelection()).catch(() => undefined);
      xterm.clearSelection();
      return false;
    }
    if (k === 'v' && !e.shiftKey) return false;
    return true;
  });
  xterm.onResize(({ cols, rows }) => void call('pty.resize', { id, cols, rows }).catch(() => undefined));
  lives.set(id, live);
  return live;
}

function TermView({ id, active }: { id: string; active: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const live = lives.get(id);
    const el = box.current;
    if (!live || !el) return;
    el.appendChild(live.host);
    if (!live.xterm.element) live.xterm.open(live.host);
    const refit = () => {
      if (el.offsetWidth > 0 && el.offsetHeight > 0) {
        try {
          live.fit.fit();
        } catch {
          /* not laid out yet */
        }
      }
    };
    refit();
    const ro = new ResizeObserver(() => refit());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (live.host.parentElement === el) el.removeChild(live.host);
    };
  }, [id]);
  useEffect(() => {
    if (!active) return;
    const live = lives.get(id);
    requestAnimationFrame(() => {
      try {
        live?.fit.fit();
      } catch {
        /* hidden */
      }
      live?.xterm.focus();
    });
  }, [active, id]);
  return <div className="term-box" ref={box} style={active ? undefined : { display: 'none' }} />;
}

export function TerminalPanel({ fallback }: { fallback: React.ReactNode }) {
  const { state, act } = useApp();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [shells, setShells] = useState<{ id: string; name: string }[]>([]);
  const [shell, setShell] = useState(() => localStorage.getItem('ai-de.shell') ?? 'powershell');
  const [list, setList] = useState<TermInfo[]>(pty.list);
  const [current, setCurrent] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  // Until the server's list (with each terminal's earlier output) is in, no terminal is made empty from a list event.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const l = (x: TermInfo[]) => setList([...x]);
    listeners.add(l);
    void pty
      .load(() => call<{ available: boolean; shells: { id: string; name: string }[]; terms: Copy<TermInfo>[] }>('pty.info'))
      .then((r) => {
        setAvailable(r.available);
        setShells(r.shells);
        setList(pty.list);
        setReady(true);
      })
      .catch(() => setAvailable(false));
    return () => {
      listeners.delete(l);
    };
  }, []);

  // Forget terminals the server closed; show ones opened elsewhere (a task card's terminal).
  useEffect(() => {
    if (!ready) return;
    let added: string | undefined;
    for (const t of list) {
      if (!lives.has(t.id)) makeLive(t.id);
      if (!known.has(t.id)) {
        known.add(t.id);
        added = t.id;
      }
    }
    for (const id of [...known]) if (!list.some((t) => t.id === id)) known.delete(id);
    for (const id of [...lives.keys()])
      if (!list.some((t) => t.id === id)) {
        lives.get(id)!.xterm.dispose();
        lives.delete(id);
      }
    if (added) setCurrent(added);
    else if (!current || !list.some((t) => t.id === current)) setCurrent(list.at(-1)?.id ?? null);
  }, [list, ready]);

  const open = async () => {
    setOpening(true);
    try {
      const r = await act<TermInfo>('pty.open', { shell, cols: 80, rows: 24 });
      if (r) {
        if (!lives.has(r.id)) makeLive(r.id);
        pty.setList([...pty.list.filter((t) => t.id !== r.id), r]);
        setCurrent(r.id);
      }
    } finally {
      setOpening(false);
    }
  };
  const close = (id: string) => void act('pty.close', { id });

  if (available === null) return <div className="hint">터미널을 준비하는 중…</div>;
  if (!available) return <>{fallback}</>;
  return (
    <div className="terminal">
      <div className="term-tabs">
        {list.map((t) => (
          <span key={t.id} className={`term-tab ${t.id === current ? 'on' : ''} ${t.alive ? '' : 'dead'}`} onClick={() => setCurrent(t.id)} title={t.cwd}>
            {/* A button, so the keyboard reaches it; its click is the tab's. */}
            <button type="button" className="row-main" aria-current={t.id === current || undefined}>
              {t.title}
            </button>
            <button
              className="x"
              title="닫기 (셸과 그 안에서 띄운 프로그램을 모두 끝내요)"
              aria-label={`${t.title} 닫기`}
              onClick={(e) => {
                e.stopPropagation();
                close(t.id);
              }}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        ))}
        <div className="spacer" />
        <select
          className="sel"
          value={shell}
          onChange={(e) => {
            setShell(e.target.value);
            localStorage.setItem('ai-de.shell', e.target.value);
          }}
        >
          {shells.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <button className="btn small" disabled={opening || !state.room} onClick={open} title="프로젝트 폴더에서 새 터미널을 열어요">
          {opening ? '여는 중…' : '새 터미널'}
        </button>
      </div>
      {list.length === 0 && <EmptyState face>「새 터미널」을 누르면 프로젝트 폴더에서 셸이 열려요. 에이전트가 띄운 개발 서버를 직접 돌려 보거나 git, npm 명령을 칠 수 있어요.</EmptyState>}
      {list.map((t) => lives.has(t.id) && <TermView key={t.id} id={t.id} active={t.id === current} />)}
    </div>
  );
}
