// What can be done with a session wherever it is shown: on the map, in the list, over its conversation.
import { useEffect, useState } from 'react';
import { WAITS, isOld, nowOf, oldOf, type SessionNow, type WaitKind } from '../core/now';
import { listens, type AgentProfile, type RoomSettings } from '../core/types';
import type { MenuEntry } from './Menu';
import type { SectorState, SessionMeta, UiState } from './store';
import { withTwins } from '../core/twins';
import { ago, exportConversation, leaderOf, membersOf, profileOf, sendUiCommand, useApp } from './util';

/** What goes on in a session: the open one from what the window has of it, the others as the server tells it. */
export function nowIn(state: UiState, x: SessionMeta): SessionNow | undefined {
  if (x.now) return x.now;
  return x.id === state.sessions?.activeId && state.room ? nowOf(state.room) : undefined;
}

/** Who takes part in a session. */
export function castIn(state: UiState, x: SessionMeta): AgentProfile[] {
  const cast = x.id === state.sessions?.activeId ? state.room?.settings : x.cast;
  return withTwins(state.config?.profiles ?? [], cast?.twins).filter((p) => p.enabled && cast?.memberIds?.includes(p.id));
}

/** Another session of the open folder where an agent answers: what changes the project's files or its git waits for it. */
export const answering = (state: UiState): SessionMeta | undefined => state.sessions?.list.find((x) => x.busy === 'turn');

/** The folders with their sessions, the open one first. */
export function sectorsOf(state: UiState): SectorState[] {
  const dir = state.room?.projectDir ?? '';
  return [{ dir, list: state.sessions?.list ?? [] }, ...(state.sessions?.others ?? [])];
}

/** Only what is current has a room on the map: the old sessions of a folder are counted on its sign. One is always there, and so is the open one. */
export function foldOld(state: UiState, s: SectorState): SectorState & { past: SessionMeta[] } {
  const past = oldOf(s.list, (x) => x.id !== state.sessions?.activeId && isOld(x, nowIn(state, x)));
  return { ...s, list: s.list.filter((x) => !past.includes(x)), past };
}

/** What a session waits for. Who asks is told by the robot with its hand up. */
const WAIT_TEXT: Record<WaitKind, string> = {
  careful: '위험한 명령 확인',
  command: '허락을 기다려요',
  question: '답을 기다려요',
  stuck: '막혔어요',
  ready: '결과를 봐 주세요',
  plan: '계획을 봐 주세요',
};

export interface Standing {
  text: string;
  tone: '' | 'on' | 'warn' | 'err' | 'new';
}

/** An AI has answered, or stopped with an error, since the user last had the session before their eyes. */
export const isNew = (state: UiState, x: SessionMeta): boolean => x.id !== state.looking && (x.answered ?? 0) > (x.seen ?? 0);

/**
 * How urgently a session waits for the user, 0 the most; undefined when it doesn't. One that stopped with an error waits
 * until it was looked at: then the user knows, and may leave it so.
 */
export function urgency(state: UiState, x: SessionMeta, now: SessionNow | undefined): number | undefined {
  if (now?.wait) return WAITS.indexOf(now.wait.kind);
  return isNew(state, x) && failedIn(now) !== undefined ? WAITS.indexOf('stuck') : undefined;
}
/** The AI whose last answer ended in an error, with nobody at work since. */
export function failedIn(now: SessionNow | undefined): string | undefined {
  const at = Object.entries(now?.agents ?? {});
  return at.some(([, a]) => a.doing === 'work') ? undefined : at.find(([, a]) => a.doing === 'error')?.[0];
}
/** An agent has to let another session of the folder change its files first. */
export const WAITS_FILES = '파일 차례 대기 중';

/** One line on how a session stands. */
export function standing(state: UiState, x: SessionMeta, now: SessionNow | undefined): Standing {
  const nameOf = (id: string | undefined) => profileOf(state, id)?.name ?? 'AI';
  if (now?.wait) return { text: WAIT_TEXT[now.wait.kind], tone: now.wait.kind === 'careful' ? 'err' : 'warn' };
  const at = Object.entries(now?.agents ?? {});
  const works = at.filter(([, a]) => a.doing === 'work');
  if (now?.job && works.length) return { text: now.job.step === 1 ? `작업 ${now.job.parts.length}개 중 ${now.job.done}개 끝남` : now.job.step === 2 ? '합쳐서 확인하는 중' : '계획을 짜는 중', tone: 'on' };
  if (now?.after !== undefined && works.length === 1) return { text: WAITS_FILES, tone: 'on' };
  if (works.length) return { text: works.length > 1 ? `AI ${works.length}명이 일하는 중` : `${nameOf(works[0][0])} 일하는 중`, tone: 'on' };
  if (now?.job?.stopped) return { text: '하던 중에 멈췄어요', tone: '' };
  if (at.some(([, a]) => a.doing === 'error')) return { text: '오류로 멈췄어요', tone: 'err' };
  if (isNew(state, x)) return { text: '새 답이 왔어요', tone: 'new' };
  return { text: x.count ? ago(x.updatedAt) : '아직 비어 있어요', tone: '' };
}

/** The sessions that wait for the user, of all folders, the most urgent first, then the one that waits longest. */
export function waitingIn(state: UiState): (SessionMeta & { dir: string })[] {
  return sectorsOf(state)
    .flatMap((s) => foldOld(state, s).list.map((x) => ({ x: { ...x, dir: s.dir }, rank: urgency(state, x, nowIn(state, x)) })))
    .filter((r) => r.rank !== undefined)
    .sort((a, b) => a.rank! - b.rank! || a.x.updatedAt - b.x.updatedAt)
    .map((r) => r.x);
}

/** Who sums a conversation up. One that only listens does it only when there is nobody else. */
export function summarizer(profiles: AgentProfile[], settings: RoomSettings): string | undefined {
  const lead = leaderOf(profiles, settings);
  return [lead, ...membersOf(profiles, settings).map((x) => x.id)].find((x) => x && !listens(settings, x)) ?? lead;
}

/** A line of a conversation, or a session's name (`messageId` is empty), that has the words looked for. */
export type Hit = { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string };
/** What is found in the sessions of the open folder; null while nothing is looked for, or not known yet. */
export function useSessionHits(query: string): Hit[] | null {
  const { state, act } = useApp();
  const [hits, setHits] = useState<Hit[] | null>(null);
  const dir = state.room?.projectDir;
  // They are the open folder's.
  useEffect(() => setHits(null), [dir]);
  useEffect(() => {
    const q = query.trim();
    setHits((was) => (q ? was : null));
    if (!q) return;
    let gone = false;
    const t = window.setTimeout(() => void act<Hit[]>('session.search', { query: q }).then((r) => gone || setHits(r ?? [])), 250);
    return () => {
      gone = true;
      window.clearTimeout(t);
    };
  }, [query, dir]);
  return hits;
}

export function useSessionActs() {
  const { state, act, confirm, promptText, takeOver } = useApp();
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
    x.count > 0 && { label: '이어받아 새 세션', icon: 'redo', title: 'AI가 이 대화를 요약하고, 그 요약으로 새 세션을 시작해요', onClick: () => takeOver(x) },
    { label: 'Markdown으로 내보내기', icon: 'download', onClick: () => void exportConversation(act, x.id) },
    { label: '삭제', icon: 'trash', danger: true, onClick: () => void remove(x) },
  ];
  return { menu };
}
