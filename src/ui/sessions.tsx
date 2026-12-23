// What can be done with a session wherever it is shown: on the map, in the list, over its conversation.
import { WAITS, type SessionNow, nowOf } from '../core/now';
import { listens, type AgentProfile, type RoomSettings } from '../core/types';
import type { MenuEntry } from './Menu';
import type { SectorState, SessionMeta, UiState } from './store';
import { exportConversation, leaderOf, membersOf, sendUiCommand, useApp } from './util';

/** An AI is at work in the open session. */
export const isBusy = (state: UiState): boolean => !!state.room?.activeAgentId || (state.room?.queue.length ?? 0) > 0;

/** Another session can be opened or begun now: always, once the server lets several work at the same time. */
export const canLeave = (state: UiState): boolean => !!state.sessions?.parallel || !isBusy(state);

const DAY = 86_400_000;
/** Nobody has worked here since the day before yesterday or so. */
export const isAsleep = (x: SessionMeta, now: SessionNow | undefined): boolean => Date.now() - x.updatedAt > 1.5 * DAY && !now?.wait && !Object.values(now?.agents ?? {}).some((a) => a.doing === 'work');

/** What goes on in a session: the open one from what the window has of it, the others as the server tells it. */
export function nowIn(state: UiState, x: SessionMeta): SessionNow | undefined {
  if (x.now) return x.now;
  return x.id === state.sessions?.activeId && state.room ? nowOf(state.room) : undefined;
}

/** Who takes part in a session. */
export function castIn(state: UiState, x: SessionMeta): AgentProfile[] {
  const ids = x.id === state.sessions?.activeId ? state.room?.settings.memberIds : x.cast?.memberIds;
  return (state.config?.profiles ?? []).filter((p) => p.enabled && ids?.includes(p.id));
}

/** The folders with their sessions, the open one first. */
export function sectorsOf(state: UiState): SectorState[] {
  const dir = state.room?.projectDir ?? '';
  return [{ dir, list: state.sessions?.list ?? [] }, ...(state.sessions?.others ?? []).filter((o) => o.dir !== dir)];
}

/** The sessions that wait for the user, of all folders, the most urgent first, then the one that waits longest. */
export function waitingIn(state: UiState): (SessionMeta & { dir: string })[] {
  const rank = (x: SessionMeta) => WAITS.indexOf(nowIn(state, x)!.wait!.kind);
  return sectorsOf(state)
    .flatMap((s) => s.list.map((x) => ({ ...x, dir: s.dir })))
    .filter((x) => nowIn(state, x)?.wait)
    .sort((a, b) => rank(a) - rank(b) || a.updatedAt - b.updatedAt);
}

/** Who sums a conversation up. One that only listens does it only when there is nobody else. */
export function summarizer(profiles: AgentProfile[], settings: RoomSettings): string | undefined {
  const lead = leaderOf(profiles, settings);
  return [lead, ...membersOf(profiles, settings).map((x) => x.id)].find((x) => x && !listens(settings, x)) ?? lead;
}

export function useSessionActs() {
  const { state, act, confirm, promptText } = useApp();
  const rename = async (x: SessionMeta) => {
    const t = await promptText({ title: '세션 이름 바꾸기', value: x.title, ok: '바꾸기' });
    if (t) await act('session.rename', { id: x.id, title: t });
  };
  const remove = async (x: SessionMeta) => {
    const ok = await confirm({ title: '세션 삭제', body: `"${x.title}" 세션의 대화 기록을 지울까요? 되돌릴 수 없어요. (병렬 작업과 파일은 그대로예요)`, ok: '삭제', danger: true });
    if (!ok) return;
    // Its conversation was open: another one in its place would look like the one that was to go.
    if (x.id === state.sessions?.activeId) sendUiCommand('to-map');
    await act('session.delete', { id: x.id });
  };
  const menu = (x: SessionMeta): MenuEntry[] => [
    { label: '이름 바꾸기', icon: 'pencil', onClick: () => void rename(x) },
    { label: 'Markdown으로 내보내기', icon: 'download', onClick: () => void exportConversation(act, x.id) },
    { label: '삭제', icon: 'trash', danger: true, onClick: () => void remove(x) },
  ];
  return { menu };
}
