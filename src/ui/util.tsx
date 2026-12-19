import { createContext, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import type { AgentProfile, Role, RoomSettings, UsageInfo } from '../core/types';
import type { Action, UiState } from './store';

export interface Ctx {
  state: UiState;
  dispatch: (a: Action) => void;
  act: <T = any>(action: string, body?: Record<string, unknown>) => Promise<T | undefined>;
  toast: (text: string, kind?: 'error' | 'info') => void;
  openFile: (rel: string | null) => void;
  openAgent: (id: string | 'new') => void;
  showTab: (tab: RightTab) => void;
  /** In-app confirm dialog (window.confirm can't be clicked by automation and looks out of place). */
  confirm: (o: DialogOpts) => Promise<boolean>;
  /** In-app one-line text prompt; null when cancelled. */
  promptText: (o: DialogOpts & { value?: string; placeholder?: string }) => Promise<string | null>;
  openPanel: (p: Panel) => void;
  /** In-app folder picker; null when cancelled. */
  pickFolder: (o: FolderPickOpts) => Promise<string | null>;
}

export interface FolderPickOpts {
  title: string;
  hint?: string;
  ok?: string;
  /** Folder to start in (default: next to the last project). */
  start?: string;
}

export type Panel = 'instructions' | 'plugins' | 'update' | 'setups' | 'env';

export interface DialogOpts {
  title: string;
  body?: string;
  ok?: string;
  danger?: boolean;
}

export type RightTab = 'diff' | 'tasks' | 'file' | 'preview' | 'term' | 'logs';

export const AppCtx = createContext<Ctx>(null as any);

// The file tree reloads its open folders when files are created, renamed or deleted in the app.
let fsVersion = 0;
const fsListeners = new Set<(v: number) => void>();
export function bumpFs(): void {
  fsVersion++;
  for (const l of fsListeners) l(fsVersion);
}
export function useFsVersion(): number {
  const [v, setV] = useState(fsVersion);
  useEffect(() => {
    fsListeners.add(setV);
    return () => {
      fsListeners.delete(setV);
    };
  }, []);
  return v;
}
export const useApp = () => useContext(AppCtx);

// Git state is read in the header and the changes tab; any git action or finished turn asks both to read it again.
let gitVersion = 0;
const gitListeners = new Set<(v: number) => void>();
export function bumpGit(): void {
  gitVersion++;
  for (const l of gitListeners) l(gitVersion);
}
export function useGitVersion(): number {
  const [v, setV] = useState(gitVersion);
  useEffect(() => {
    gitListeners.add(setV);
    return () => {
      gitListeners.delete(setV);
    };
  }, []);
  return v;
}

export function profileOf(state: UiState, id: string): AgentProfile | undefined {
  return state.config?.profiles.find((p) => p.id === id);
}

export function leaderOf(profiles: AgentProfile[], settings: RoomSettings): string | undefined {
  const enabled = profiles.filter((p) => p.enabled);
  if (settings.leaderId && enabled.some((p) => p.id === settings.leaderId)) return settings.leaderId;
  return enabled[0]?.id;
}

export function roleOf(profiles: AgentProfile[], settings: RoomSettings, id: string): Role {
  if (settings.mode === 'chat') return settings.executorIds.includes(id) ? 'leader' : 'advisor';
  return id === leaderOf(profiles, settings) ? 'leader' : 'advisor';
}

export function Avatar({ name, color, size = 28 }: { name: string; color: string; size?: number }) {
  const ch = (name.trim()[0] ?? '?').toUpperCase();
  return (
    <div className="avatar" style={{ background: color, width: size, height: size }}>
      {ch}
    </div>
  );
}

export function DiffView({ diff }: { diff: string }) {
  if (!diff.trim()) return <div className="hint">변경 사항이 없어요.</div>;
  const lines = diff.split('\n').slice(0, 6000);
  return (
    <div className="diff">
      {lines.map((l, i) => {
        let cls = '';
        if (l.startsWith('diff --git')) cls = 'file';
        else if (l.startsWith('@@')) cls = 'hunk';
        else if (l.startsWith('+') && !l.startsWith('+++')) cls = 'add';
        else if (l.startsWith('-') && !l.startsWith('---')) cls = 'del';
        return (
          <div key={i} className={cls}>
            {l || ' '}
          </div>
        );
      })}
    </div>
  );
}

export function timeText(ts: number): string {
  return new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

export const ROLE_LABEL: Record<Role, string> = { leader: '리더', advisor: '자문', worker: '작업자' };

// A search result asks the chat to show one message; the chat scrolls to it once it is there (maybe after a switch).
let wantedMessage: string | null = null;
const focusListeners = new Set<(id: string | null) => void>();
export function focusMessage(id: string): void {
  wantedMessage = id;
  for (const l of focusListeners) l(id);
}
export function takeWantedMessage(): string | null {
  return wantedMessage;
}
export function clearWantedMessage(): void {
  wantedMessage = null;
}
export function onFocusMessage(l: (id: string | null) => void): () => void {
  focusListeners.add(l);
  return () => {
    focusListeners.delete(l);
  };
}

// Commands the keyboard shortcuts send to parts of the window.
type UiCommand = 'find' | 'focus-composer' | 'quick-open';
const commandListeners = new Set<(c: UiCommand) => void>();
export function sendUiCommand(c: UiCommand): void {
  for (const l of commandListeners) l(c);
}
export function onUiCommand(l: (c: UiCommand) => void): () => void {
  commandListeners.add(l);
  return () => {
    commandListeners.delete(l);
  };
}

export const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const money = (c: { amount: number; currency: string }) => `${c.currency === 'USD' ? '$' : c.currency + ' '}${c.amount.toFixed(c.amount < 1 ? 3 : 2)}`;

export function usageText(u: UsageInfo): string {
  const parts: string[] = [];
  if (u.used && u.size) parts.push(`컨텍스트 ${tokens(u.used)}/${tokens(u.size)} (${Math.round((u.used / u.size) * 100)}%)`);
  else if (u.used) parts.push(`컨텍스트 ${tokens(u.used)}`);
  if (u.input || u.output) parts.push(`이번 답 입력 ${tokens(u.input ?? 0)} · 출력 ${tokens(u.output ?? 0)}`);
  if (u.cost) parts.push(`비용 ${money(u.cost)}`);
  return parts.join(' · ');
}

/** Saves text as a file through the browser's download (the app window's download list). */
export function downloadText(name: string, text: string, mime = 'text/markdown'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function exportConversation(act: <T>(a: string, b?: Record<string, unknown>) => Promise<T | undefined>, id: string): Promise<void> {
  const r = await act<{ name: string; markdown: string }>('session.export', { id });
  if (r) downloadText(r.name, r.markdown);
}

/**
 * Esc closes an in-app window wherever the focus is, unless a window opened over it is the one on top (that one closes).
 * `back` is the window's .modal-back.
 */
export function useEscClose(back: RefObject<HTMLElement | null>, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // By now React may have taken a window over this one out of the page already, so look at where the key came from.
      const from = (e.target as Element | null)?.closest?.('.modal-back');
      if (from && from !== back.current) return;
      const all = document.querySelectorAll('.modal-back');
      if (!from && all[all.length - 1] !== back.current) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
