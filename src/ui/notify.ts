// Desktop notifications while the window is in the background: agents finished, an approval is waiting, a task ended.
import { useEffect, useRef, useState } from 'react';
import { stuckParts } from '../core/jobs';
import { nowOf, type SessionNow } from '../core/now';
import { nowIn, sectorsOf, standing } from './sessions';
import type { UiState } from './store';
import { profileOf } from './util';

const PREF_KEY = 'ai-de.notify';

export type NotifyPref = 'on' | 'off';

function readPref(): NotifyPref {
  try {
    return localStorage.getItem(PREF_KEY) === 'off' ? 'off' : 'on';
  } catch {
    return 'on';
  }
}

function permission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** What a session waits for, and whether an AI is at work in it. */
interface Seen {
  wait?: string;
  work: boolean;
}
const seenOf = (now: SessionNow | undefined): Seen => ({ wait: now?.wait && `${now.wait.kind}:${now.wait.text}`, work: Object.values(now?.agents ?? {}).some((a) => a.doing === 'work') });

const BASE_TITLE = document.title || 'Ai-De';

/** Notifications for the room's events; returns the bell's state and its click handler. */
export function useNotifications(state: UiState) {
  const [pref, setPref] = useState<NotifyPref>(readPref);
  const [perm, setPerm] = useState(permission);
  const unseen = useRef(0);
  const prev = useRef<{ busy: boolean; perms: Set<string>; tasks: Map<string, string>; job?: string; session?: string } | null>(null);
  /** The sessions as last seen, the one in the window too: it may ask something just as the user leaves it. */
  const elsewhere = useRef(new Map<string, Seen>());
  /** Sessions whose failed task was just told of: that it is over is no more news. */
  const toldFailed = useRef(new Set<string>());

  // Back in front: clear the count in the title.
  useEffect(() => {
    const clear = () => {
      unseen.current = 0;
      document.title = BASE_TITLE;
    };
    window.addEventListener('focus', clear);
    return () => window.removeEventListener('focus', clear);
  }, []);

  const show = (title: string, body: string, tag: string) => {
    // A window hidden behind its icon may still count as focused.
    if (document.hasFocus() && document.visibilityState === 'visible') return;
    unseen.current++;
    document.title = `(${unseen.current}) ${BASE_TITLE}`;
    if (pref !== 'on' || permission() !== 'granted') return;
    try {
      const n = new Notification(title, { body: body.slice(0, 180), tag, icon: '/favicon.ico' });
      n.onclick = () => {
        window.focus();
        // The app's own window (WebView2) brings itself forward: a page can't raise the window it sits in.
        (window as any).chrome?.webview?.postMessage('focus');
        n.close();
      };
    } catch {
      /* the page can't show notifications */
    }
  };

  const room = state.room;
  const session = state.sessions?.activeId;
  // The latest job the leader split, and where it is: its card asks the user when a part is stuck and when all is ready.
  const job = room?.messages.findLast((m) => m.job)?.job;
  const jobAt = job && `${job.id}:${stuckParts(job).length ? 'stuck' : job.state}`;
  useEffect(() => {
    if (!room) {
      prev.current = null;
      return;
    }
    const busy = !!room.activeAgentId || room.queue.length > 0 || !!room.asking;
    const perms = new Set(room.permissions.map((p) => p.id));
    const tasks = new Map(room.tasks.map((t) => [t.id, t.status]));
    const was = prev.current;
    prev.current = { busy, perms, tasks, job: jobAt, session };
    if (session) elsewhere.current.set(session, seenOf(nowOf(room)));
    // First look at a room (connect, another session): what is already there is not news.
    if (!was || was.session !== session) return;
    const name = (id: string) => profileOf(state, id)?.name ?? id;

    for (const p of room.permissions) {
      if (!was.perms.has(p.id)) show(`승인이 필요해요 · ${name(p.agentId)}`, p.about ?? p.title, 'ai-de-perm');
    }
    if (job && jobAt !== was.job) {
      if (jobAt!.endsWith(':stuck')) show('막힌 작업이 있어요. 어떻게 할지 정해 주세요', job.title, 'ai-de-job');
      if (job.state === 'ready') show('다 됐어요. 합칠지 정해 주세요', job.title, 'ai-de-job');
    }
    for (const t of room.tasks) {
      // A part of a job: its card says it all.
      if (t.job) continue;
      const before = was.tasks.get(t.id);
      if (before === t.status) continue;
      // One of another session is told of below, when that session is done.
      if (t.status === 'done' && (!t.session || t.session === session)) show(`작업 #${t.id} 끝났어요 · ${name(t.agentId)}`, t.description, 'ai-de-task');
      if (t.status === 'failed') {
        show(`작업 #${t.id} 실패했어요 · ${name(t.agentId)}`, t.error ?? t.description, 'ai-de-task');
        if (t.session && t.session !== session) toldFailed.current.add(t.session);
      }
    }
    if (was.busy && !busy) {
      const last = [...room.messages].reverse().find((m) => m.author !== 'user' && m.author !== 'system' && !m.side);
      show(last?.job?.state === 'plan' ? '계획이 나왔어요. 확인해 주세요' : last?.kind === 'error' ? `${name(last.author)} 오류로 멈췄어요` : last ? `${name(last.author)} 답이 끝났어요` : 'AI 답이 끝났어요', (last?.text || last?.reacted?.join(' ') || '').replace(/\s+/g, ' ').trim(), 'ai-de-done');
    }
  }, [room?.activeAgentId, room?.queue.length, room?.asking, room?.permissions, room?.tasks, session, jobAt]);

  // The sessions that go on out of sight: one asks something, or is done.
  useEffect(() => {
    const was = elsewhere.current;
    const seen = new Map<string, Seen>();
    elsewhere.current = seen;
    if (!state.sessions) return;
    for (const x of sectorsOf(state).flatMap((s) => s.list)) {
      const now = nowIn(state, x);
      const at = seenOf(now);
      seen.set(x.id, at);
      const before = was.get(x.id);
      const told = toldFailed.current.delete(x.id);
      if (x.id === session || !before) continue;
      if (now?.wait && at.wait !== before.wait) show(`「${x.title}」 · ${standing(state, x, now).text}`, now.wait.text, `ai-de-${x.id}`);
      else if (before.work && !at.work && !now?.wait && !told) show(`「${x.title}」 ${Object.values(now?.agents ?? {}).some((a) => a.doing === 'error') ? '오류로 멈췄어요' : '하던 일이 끝났어요'}`, '', `ai-de-${x.id}`);
    }
  }, [state.sessions, session]);

  const click = async (): Promise<string | undefined> => {
    const p = permission();
    if (p === 'unsupported') return '이 창에서는 알림을 쓸 수 없어요';
    if (p === 'denied') {
      // The app's own window allows notifications each time it starts; an Edge window keeps the choice in its menu.
      return (window as any).chrome?.webview
        ? '이 창의 알림이 차단돼 있어요. 앱을 닫았다가 다시 열면 다시 허용돼요.'
        : 'Edge에서 이 앱의 알림이 차단돼 있어요. 창 오른쪽 위 메뉴(…)의 사이트 권한에서 알림을 허용해 주세요.';
    }
    if (p === 'default') {
      const r = await Notification.requestPermission();
      setPerm(r);
      if (r !== 'granted') return '알림 권한을 받지 못했어요';
      setPref('on');
      localStorage.setItem(PREF_KEY, 'on');
      return;
    }
    const next: NotifyPref = pref === 'on' ? 'off' : 'on';
    setPref(next);
    try {
      localStorage.setItem(PREF_KEY, next);
    } catch {
      /* private mode */
    }
  };

  const active = pref === 'on' && perm === 'granted';
  const title =
    perm === 'granted'
      ? active
        ? '알림 켜짐: 창이 뒤에 있을 때 답이 끝나거나 승인이 필요하면 알려 드려요. 누르면 꺼져요.'
        : '알림 꺼짐. 누르면 켜져요.'
      : perm === 'denied'
        ? '알림이 차단돼 있어요'
        : '알림 권한이 필요해요. 누르면 물어봐요.';
  return { active, title, click };
}
