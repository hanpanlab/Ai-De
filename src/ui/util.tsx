import { createContext, useContext } from 'react';
import type { AgentProfile, Role, RoomSettings } from '../core/types';
import type { Action, UiState } from './store';

export interface Ctx {
  state: UiState;
  dispatch: (a: Action) => void;
  act: <T = any>(action: string, body?: Record<string, unknown>) => Promise<T | undefined>;
  toast: (text: string, kind?: 'error' | 'info') => void;
  openFile: (rel: string) => void;
  openAgent: (id: string | 'new') => void;
  showTab: (tab: RightTab) => void;
}

export type RightTab = 'diff' | 'tasks' | 'file' | 'term' | 'logs';

export const AppCtx = createContext<Ctx>(null as any);
export const useApp = () => useContext(AppCtx);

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
  if (!diff.trim()) return <div className="hint">변경 사항이 없어.</div>;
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
