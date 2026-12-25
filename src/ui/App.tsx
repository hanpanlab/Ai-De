import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AgentEditor } from './AgentEditor';
import { AiConnectWindow } from './AiConnect';
import { ptyEvent, ptySync } from './Terminal';
import { InstructionsPanel } from './InstructionsPanel';
import { Mascot } from './Mascot';
import { MenuButton, PopButton } from './Menu';
import { PluginsPanel } from './PluginsPanel';
import { UpdatePanel } from './UpdatePanel';
import { call, connectEvents, page, windowId } from './api';
import { Boundary } from './Boundary';
import { Chat } from './Chat';
import { closeStep } from './closing';
import { FolderPicker } from './FolderPicker';
import { Guide } from './Guide';
import { askFindText } from './FindText';
import { editedFiles, editedIn, showFile, useOpenFiles } from './openfiles';
import { drafted, longDraft, unsavedForms } from './unsaved';
import { RightPanel } from './RightPanel';
import { SetupsPanel } from './SetupsPanel';
import { EnvPanel } from './EnvPanel';
import { ReportPanel } from './ReportPanel';
import { Icon } from './icons';
import { SessionBar } from './SessionBar';
import { SessionFind } from './SessionFind';
import { SessionMap } from './SessionMap';
import { nowIn, sectorsOf, summarizer, waitingIn } from './sessions';
import { Sidebar } from './Sidebar';
import { useNotifications } from './notify';
import { afterAwake } from '../core/awake';
import { nowOf } from '../core/now';
import { initialState, reducer, type SessionMeta } from './store';
import type { GitStatus } from '../server/gitops';
import { withTwins } from '../core/twins';
import { agentsIn, AppCtx, Detail, focusMessage, folderName, membersOf, offerDraft, onUiCommand, profileOf, sendUiCommand, subject, useApp, useGitVersion, useModalKeys, useNextShown, useSmall, type Ctx, type DialogOpts, type FolderPickOpts, type Panel, type RightTab } from './util';

interface DialogState extends DialogOpts {
  input?: { value: string; placeholder?: string };
  resolve: (v: string | boolean | null) => void;
}

/** The window went behind its icon by the clock before, and the user was told where it is. */
const HIDDEN_KEY = 'ai-de.hidden';

/** The page runs in the app's own window (installer/Window.cs), not in an Edge one. */
const appWindow = (): { postMessage(m: string): void } | undefined => (window as any).chrome?.webview;

/** What changes the whole view when its answer comes: past half a second, a thin line at the top says that it is coming. */
const OPENING = new Set(['project.open', 'session.switch', 'session.new', 'session.delete']);

/** Once there it stays for a moment: gone at once, it would be a blink. */
function TopLine({ on }: { on: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (on === shown) return;
    const t = window.setTimeout(() => setShown(on), on ? 500 : 400);
    return () => window.clearTimeout(t);
  }, [on, shown]);
  return shown ? <div className="top-line" role="progressbar" aria-label="여는 중" /> : null;
}

const LAYOUT_KEY = 'ai-de.layout';

/** Whether the right panel is open: closed the first time, then as the user left it. */
const RIGHT_KEY = 'ai-de.right';

/** A start setup was applied (server event): keep its preview address for the project, then let the window show it. */
function setupEvent(ev: any): boolean {
  if (ev.type !== 'setup-applied') return false;
  if (ev.previewUrl && ev.projectDir) {
    localStorage.setItem(`ai-de.preview:${ev.projectDir}`, ev.previewUrl);
    // Its dev server was just started: the preview waits for it a while before saying it doesn't answer.
    sessionStorage.setItem(`ai-de.preview.wait:${ev.projectDir}`, String(Date.now() + 30000));
    window.dispatchEvent(new CustomEvent('ai-de-preview', { detail: { projectDir: ev.projectDir, url: ev.previewUrl } }));
  }
  window.dispatchEvent(new CustomEvent('ai-de-setup', { detail: ev }));
  return true;
}

export function App() {
  const [told, dispatch] = useReducer(reducer, initialState);
  const [toastMsg, setToastMsg] = useState<{ text: string; detail?: string; kind: 'error' | 'info'; at: number } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const toastAt = useRef(0);
  /** What the notice says could not be done: it goes when that works after all. */
  const undone = useRef<string | null>(null);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [tab, setTab] = useState<RightTab>('diff');
  const [rightOpen, setRightState] = useState(() => localStorage.getItem(RIGHT_KEY) === '1');
  const setRightOpen = useCallback((open: boolean) => {
    localStorage.setItem(RIGHT_KEY, open ? '1' : '0');
    setRightState(open);
  }, []);
  /** How the sessions are shown: as rooms of a map, or as the list with the open conversation next to it. */
  const [layout, setLayoutState] = useState<'map' | 'list'>(() => (localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'map'));
  /** On the map: the open session's conversation is beside it. The app starts with the map alone. */
  const [inSession, setInSession] = useState(false);
  const inView = told.room && (layout === 'list' || inSession) ? told.sessions?.activeId : undefined;
  const state = useMemo(() => ({ ...told, looking: inView }), [told, inView]);
  // What was answered in the open conversation is no news any more, once its window is in front.
  const shown = inView ? told.sessions?.list.find((x) => x.id === inView) : undefined;
  const news = !!shown && (shown.answered ?? 0) > (shown.seen ?? 0) && shown.answered;
  useEffect(() => {
    if (!news) return;
    const saw = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void call('session.seen', { id: inView }).catch(() => undefined);
    };
    saw();
    window.addEventListener('focus', saw);
    document.addEventListener('visibilitychange', saw);
    return () => {
      window.removeEventListener('focus', saw);
      document.removeEventListener('visibilitychange', saw);
    };
  }, [inView, news]);
  const setLayout = (l: 'map' | 'list') => {
    localStorage.setItem(LAYOUT_KEY, l);
    setLayoutState(l);
    // The list always has a conversation open: that one stays open on the map.
    setInSession(l === 'map');
  };
  const [everConnected, setEverConnected] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  /** The first-run guide: open, out of the way while a terminal login runs, or closed. */
  const [guide, setGuide] = useState<'open' | 'away' | null>(null);
  /** The AI 추가하기 window, the same way. */
  const [connect, setConnect] = useState<'open' | 'away' | null>(null);
  const guideChecked = useRef(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const openDialog = useRef<DialogState | null>(null);
  /** Which question it is: the next one starts afresh, not with what was typed for the one before it. */
  const asked = useRef(0);
  /** One question at a time: a new one takes the place of the one open, which then counts as cancelled. */
  const askedIn = useRef<string>(undefined);
  const ask = useCallback((d: DialogState | null) => {
    if (d) openDialog.current?.resolve(null);
    openDialog.current = d;
    askedIn.current = page.project;
    asked.current++;
    setDialog(d);
  }, []);
  const [picker, setPicker] = useState<(FolderPickOpts & { resolve: (dir: string | null) => void }) | null>(null);
  const firstBuild = useRef<string | undefined>(undefined);
  /** The server runs a newer build than this page, which was not reloaded because something in it isn't saved. */
  const [newBuild, setNewBuild] = useState(false);
  /** The question before the window closes is open. */
  const closing = useRef(false);

  const projectDir = state.room?.projectDir;
  const fileRel = useOpenFiles(projectDir)?.recent[0] ?? null;
  const unsavedHere = editedIn(projectDir).length;
  const findText = useRef<(text?: string) => void>(() => undefined);
  const toggleRight = useRef<() => void>(() => undefined);
  toggleRight.current = () => {
    if (rightOpen && unsavedHere) toast('저장 안 한 편집은 남겨 뒀어요. 패널을 다시 열면 이어서 고칠 수 있어요', 'info');
    setRightOpen(!rightOpen);
  };

  // Another project: an open question was the other one's. So were the open files; edits in them wait there (openfiles.ts).
  const filesWere = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (openDialog.current && askedIn.current !== projectDir) {
      openDialog.current.resolve(null);
      ask(null);
    }
    if (!projectDir) return;
    const left = filesWere.current;
    filesWere.current = projectDir;
    const n = left && left !== projectDir ? editedIn(left).length : 0;
    if (n) toast(`${folderName(left!)}의 저장 안 한 파일 ${n}개는 남겨 뒀어요. 돌아가면 이어서 고칠 수 있어요`, 'info');
    if (editedIn(projectDir).length) setTab('file');
  }, [projectDir]);

  // After an update the server restarts with a new build; reload so the window runs the new UI too.
  useEffect(() => {
    if (!state.buildId) return;
    if (!firstBuild.current) firstBuild.current = state.buildId;
    else if (firstBuild.current !== state.buildId) {
      // Edits and changed settings would go with the page: the user reloads it when they are ready.
      if (editedFiles().length || unsavedForms().length) setNewBuild(true);
      else location.reload();
    }
  }, [state.buildId]);

  // In the Edge fallback window the page has to know by itself whether a terminal runs a command: a browser that closes a
  // page waits for no answer. One begins and ends with output, so that is when to ask.
  const commands = useRef(false);
  const looking = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lookAtCommands = () => {
    if (appWindow() || looking.current) return;
    looking.current = setTimeout(() => {
      looking.current = undefined;
      call<boolean>('app.commands').then((on) => (commands.current = on), () => undefined);
    }, 1000);
  };

  /** What a close or a reload of the page would lose. */
  const unsavedNow = () => [...editedFiles().map((e) => `${e.rel} 편집${e.project === page.project ? '' : ` (${folderName(e.project)})`}`), ...unsavedForms()];

  // The app window's close button (and Alt+F4) asks here first: see installer/Window.cs. The last window hides, with
  // everything in it as it is, and the app goes on; `quit` (the menu, or the icon by the clock) ends it.
  const askClose = useRef<(quit: boolean) => Promise<void>>(async () => undefined);
  askClose.current = async (quit) => {
    const host = appWindow();
    if (!host) return;
    if (closing.current) return host.postMessage('asking');
    // The window closes when nothing comes back in 2 s, and a hidden page's timers run up to a second late.
    host.postMessage('wait');
    try {
      for (let agreed: string[] | undefined; ; ) {
        const w = await Promise.race([
          call<{ work: string[]; keep: boolean }>('app.closing', { quit, win: windowId }).catch(() => undefined),
          new Promise<undefined>((r) => setTimeout(() => r(undefined), 1200)),
        ]);
        const lost = [...unsavedNow(), ...(longDraft() ? ['쓰고 있던 글'] : [])];
        const now = live.current.state;
        const step = closeStep({ quit, said: w, connected: now.connected, keeps: now.config?.keepRunning !== false, lost, agreed });
        if (step.do === 'hide') {
          const told = localStorage.getItem(HIDDEN_KEY);
          localStorage.setItem(HIDDEN_KEY, '1');
          return host.postMessage(told ? 'hide' : 'hide first');
        }
        if (step.do === 'close') return host.postMessage('close');
        closing.current = true;
        host.postMessage('asking');
        // While the question is up this window stays, for another one that is closed meanwhile.
        void call('app.stays', { win: windowId }).catch(() => undefined);
        dialog?.resolve(null);
        const yes = await new Promise<boolean>((resolve) => ask({ title: quit ? 'Ai-De를 끝낼까요?' : '창을 닫을까요?', body: step.body, ok: quit ? '끝내기' : '닫기', danger: true, resolve: (v) => resolve(v === true) }));
        if (!yes) return;
        // The question may have been up for long: this may be the last window by now, and something may run.
        agreed = step.about;
      }
    } finally {
      closing.current = false;
    }
  };
  useEffect(() => {
    const host = (window as any).chrome?.webview;
    const onHost = (e: { data: unknown }) => {
      if (e.data === 'close?' || e.data === 'quit?') void askClose.current(e.data === 'quit?');
    };
    host?.addEventListener('message', onHost);
    // A browser asks with its own words; it can't be told what is at stake.
    const onLeave = (e: BeforeUnloadEvent) => {
      if (unsavedNow().length || (!host && (live.current.busy || live.current.working || commands.current))) e.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      host?.removeEventListener('message', onHost);
      window.removeEventListener('beforeunload', onLeave);
    };
  }, []);

  useEffect(
    () =>
      connectEvents(
        (ev) => {
          if (/^(pty|term)/.test(ev.type)) lookAtCommands();
          // Another window is about to update the app, which may close this one.
          if (ev.type === 'unsaved') return void call('window.unsaved', { ask: ev.ask, win: windowId, lost: [...unsavedNow(), ...(longDraft() ? ['쓰고 있던 글'] : [])] }).catch(() => undefined);
          return ptyEvent(ev) || setupEvent(ev) || dispatch({ type: 'event', ev });
        },
        (c) => {
          dispatch({ type: 'connected', value: c });
          if (c) {
            lookAtCommands();
            setEverConnected(true);
            void ptySync();
          }
        },
      ),
    [],
  );

  // The app's window waits for this before it shows (installer/Window.cs): now there is something to see.
  const drawn = !!state.config;
  useEffect(() => {
    if (drawn) appWindow()?.postMessage('ready');
  }, [drawn]);

  // The server ended without a word while the window was hidden: nothing runs any more, so its icon goes too, unless the
  // page holds something that isn't saved. An update's restart is over long before this, and a PC that slept doesn't count.
  useEffect(() => {
    if (state.connected || !everConnected) return;
    return afterAwake(180_000, 60_000, () => {
      // Nobody is asked here, so even a word or two counts.
      if (!unsavedNow().length && !drafted()) appWindow()?.postMessage('lost');
    });
  }, [state.connected, everConnected]);

  // A start setup was applied: its preview page and tab, here and in every other window of the app.
  useEffect(() => {
    const on = (e: Event) => {
      const ev = (e as CustomEvent).detail;
      if (ev.tab) {
        setTab(ev.tab);
        setRightOpen(true);
      }
    };
    window.addEventListener('ai-de-setup', on);
    return () => window.removeEventListener('ai-de-setup', on);
  }, []);

  const [quickOpen, setQuickOpen] = useState(false);
  const [keysHelp, setKeysHelp] = useState(false);
  // The key handler is set up once; it reads the latest state from here.
  const live = useRef({ state, busy: false, working: false });
  live.current = {
    state,
    busy: !!state.room?.activeAgentId || (state.room?.queue.length ?? 0) > 0,
    working: sectorsOf(state).some((s) => s.list.some((x) => x.busy || Object.values(nowIn(state, x)?.agents ?? {}).some((a) => a.doing === 'work'))) || !!state.room?.tasks.some((t) => t.status === 'running' || t.status === 'queued' || !!t.stage),
  };

  // Window-wide keys. In the Edge fallback window the browser may keep some of them for itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { state: st, busy } = live.current;
      if (e.isComposing || e.keyCode === 229) return;
      // Keys typed into a terminal belong to the shell (Ctrl+L, Ctrl+P, Esc...).
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      const modalOpen = !!document.querySelector('.modal-back');
      if (e.key === 'Escape') {
        // Stops the agents only from the chat itself: never while a dialog, menu or popup takes the key.
        if (e.defaultPrevented || modalOpen || !busy) return;
        const t = e.target as HTMLElement | null;
        const fromChat = !t || t === document.body || t.classList?.contains('composer-input') || !!t.closest?.('.messages');
        if (!fromChat) return;
        e.preventDefault();
        void act('room.stop');
        return;
      }
      // A key the focused editor already used (its own find, select line) stays with it.
      if (!(e.ctrlKey && !e.altKey && !e.metaKey) || modalOpen || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      const hit = (f: () => void) => {
        e.preventDefault();
        f();
      };
      if (!e.shiftKey && k === 'f' && st.room) hit(() => inChat.current('find'));
      else if (e.shiftKey && k === 'f' && st.room) hit(() => findText.current());
      else if (!e.shiftKey && k === 'p' && st.room) hit(() => setQuickOpen(true));
      else if (!e.shiftKey && k === 'n' && st.room)
        hit(() => {
          // On the map one begins with what is to be done.
          if (mapAlone.current) sendUiCommand('focus-composer');
          else void newSession.current();
        });
      else if (!e.shiftKey && k === 'm' && st.room) hit(() => backToMap.current());
      else if (!e.shiftKey && k === 'l' && st.room) hit(() => (mapAlone.current ? sendUiCommand('focus-composer') : inChat.current('focus-composer')));
      else if (k === 'tab' && st.room) hit(() => lastSession.current());
      else if (!e.shiftKey && k === 'b') hit(() => toggleRight.current());
      else if (k === '/' || e.code === 'Slash') hit(() => setKeysHelp(true));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toast = useCallback((what: any, kind: 'error' | 'info' = 'error') => {
    const detail: string | undefined = what?.detail;
    const at = performance.now();
    setToastMsg({ text: String(what?.message ?? what), detail, kind, at });
    const end = (ms: number) => {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = window.setTimeout(() => {
        // Nobody saw it yet: it waits for the window to come to the front.
        if (kind === 'error' && !document.hasFocus()) return window.addEventListener('focus', () => toastAt.current === at && end(8000), { once: true });
        setToastMsg(null);
      }, ms);
    };
    toastAt.current = at;
    undone.current = null;
    end(kind === 'error' ? 20_000 : 2500);
  }, []);

  const [opening, setOpening] = useState(0);

  const act = useCallback(
    async <T,>(action: string, body: Record<string, unknown> = {}): Promise<T | undefined> => {
      for (;;) {
        if (OPENING.has(action)) setOpening((n) => n + 1);
        try {
          const r = await call<T>(action, body).finally(() => OPENING.has(action) && setOpening((n) => n - 1));
          if (undone.current === action) setToastMsg((was) => (was?.kind === 'error' ? null : was));
          if (undone.current === action) undone.current = null;
          return r;
        } catch (e: any) {
          // A folder whose own git settings start programs: opened only when the user says so (asked again if they changed).
          if (e?.code === 'GIT_PROGRAMS') {
            const yes = await new Promise<boolean>((resolve) =>
              ask({ title: '믿는 폴더인가요?', body: e.message, ok: '믿고 열기', danger: true, resolve: (v) => resolve(v === true) }),
            );
            if (!yes) return undefined;
            body = { ...body, trustGit: true };
            continue;
          }
          toast(e);
          undone.current = action;
          return undefined;
        }
      }
    },
    [toast],
  );

  const ctx: Ctx = {
    state,
    dispatch,
    act,
    toast,
    openFile: (rel, at) => {
      if (!projectDir) return;
      showFile(projectDir, rel, at);
      setTab('file');
      setRightOpen(true);
    },
    openAgent: (id) => setEditing(id),
    openConnect: () => setConnect('open'),
    showTab: (t) => {
      setTab(t);
      setRightOpen(true);
    },
    confirm: (o) => new Promise<boolean>((resolve) => ask({ ...o, resolve: (v) => resolve(v === true) })),
    promptText: (o) =>
      new Promise<string | null>((resolve) =>
        ask({ ...o, input: { value: o.value ?? '', placeholder: o.placeholder }, resolve: (v) => resolve(typeof v === 'string' ? v : null) }),
      ),
    openPanel: (p) => setPanel(p),
    pickFolder: (o) => new Promise<string | null>((resolve) => setPicker({ ...o, resolve })),
    openSession: (id) => void openSession(projectDir!, id),
    takeOver: (x) => void newSession.current(x),
  };

  const room = state.room;

  // ---------------------------------------------------------------- the map
  const activeId = state.sessions?.activeId;
  /** The session that is being opened, by the desk of this AI: once it is here, the keyboard goes to where the user answers. */
  const wanted = useRef<{ session: string; agent?: string } | null>(null);
  /** The folder that is being opened from the map: there it goes on in a session, not on the map. */
  const goingTo = useRef<string | null>(null);
  const goTo = async (dir: string, session?: string): Promise<boolean> => {
    if (dir === projectDir) return true;
    goingTo.current = dir;
    if ((await act('project.open', { dir, session })) !== undefined) return true;
    goingTo.current = null;
    return false;
  };
  const openSession = async (dir: string, id: string, agent?: string): Promise<boolean> => {
    wanted.current = { session: id, agent };
    if (!(await goTo(dir, id))) return false;
    if (dir === projectDir && id !== activeId && (await act('session.switch', { id })) === undefined) return false;
    setInSession(true);
    if (id === activeId) arrive.current();
    return true;
  };
  const arrive = useRef<() => void>(() => undefined);
  arrive.current = () => {
    const w = wanted.current;
    if (!w || !room || w.session !== activeId) return;
    wanted.current = null;
    const wait = nowOf(room).wait;
    // A card waits, over the message box: there is nothing to write.
    if (wait && wait.kind !== 'question' && (!w.agent || wait.agentId === w.agent)) return inChat.current('focus-card');
    if (!w.agent) return inChat.current('focus-composer');
    if (membersOf(agentsIn(state), room.settings).length > 1) offerDraft(room.projectDir, `chat:${w.session}:text`, `@${w.agent} `);
    const own = room.messages.filter((m) => !m.side);
    const last = own.findLast((m) => m.author === w.agent);
    if (last && last !== own.at(-1)) focusMessage(last.id);
    inChat.current('focus-composer');
  };
  useEffect(() => arrive.current(), [activeId, room]);
  /** Sessions whose conversation was in the window, the last one first. */
  const lately = useRef<{ dir: string; id: string }[]>([]);
  useEffect(() => {
    if (inView && projectDir) lately.current = [{ dir: projectDir, id: inView }, ...lately.current.filter((x) => x.id !== inView)].slice(0, 10);
  }, [inView, projectDir]);
  const lastSession = useRef<() => void>(() => undefined);
  lastSession.current = () => {
    const to = lately.current.find((x) => x.id !== inView && sectorsOf(state).some((s) => s.dir === x.dir && s.list.some((y) => y.id === x.id)));
    if (to) void openSession(to.dir, to.id);
  };
  const newSession = useRef<(from?: SessionMeta) => Promise<void>>(async () => undefined);
  newSession.current = async (from) => {
    if (from) {
      const cast = { ...state.room!.settings, ...(from.id === activeId ? {} : from.cast) };
      const agentId = summarizer(withTwins(state.config?.profiles ?? [], cast.twins), cast);
      if (!agentId) return toast('이 세션에 참가하는 AI가 없어요');
      const p = profileOf(state, agentId);
      const ok = await ctx.confirm({
        title: '이어받아서 시작하기',
        body: `${subject(p?.name ?? agentId)} 「${from.title}」의 대화를 요약하고, 그 요약으로 새 세션을 시작해요. AI가 한 번 답하는 만큼 사용량이 들어요. 원래 세션은 그대로 남아요.`,
        ok: '이어받기',
      });
      if (!ok) return;
      if (from.id !== activeId && (await act('session.switch', { id: from.id })) === undefined) return;
      setInSession(true);
      toast(`「${from.title}」을 요약하고 있어요. 끝나면 새 세션이 열려요`, 'info');
      await act('session.summarize', { agentId, inSession: from.id });
      return;
    }
    if ((await act('session.new')) !== undefined) inChat.current('focus-composer');
  };
  /** A new session from the map: with these AIs, and this as its first message. */
  const startSession = async (dir: string, text: string, ids: string[]): Promise<boolean> => {
    // The open one was never used: it is the new one.
    const blank = dir === projectDir && !room?.messages.length;
    if (!(await goTo(dir))) return false;
    // Said with each step: another window may open another session meanwhile.
    const inSession = blank ? activeId : await act<string>('session.new');
    if (!inSession) return false;
    inChat.current('focus-composer');
    // A step that fails from here on leaves the words in that session's message box, not behind on the map.
    const keep = () => offerDraft(dir, `chat:${inSession}:text`, text);
    // Those that join come first: a session is never without any.
    const all = (state.config?.profiles ?? []).filter((p) => p.enabled && !(blank && room!.settings.memberIds.includes(p.id) === ids.includes(p.id)));
    for (const on of [true, false]) for (const p of all) if (ids.includes(p.id) === on && (await act('room.member', { id: p.id, on, inSession })) === undefined) return keep();
    return (await act('room.post', { text, inSession })) !== undefined || keep();
  };
  /** For the conversation: opened first when only the map is there. */
  const inChat = useRef<(c: 'find' | 'focus-composer' | 'focus-card') => void>(() => undefined);
  const wantedInChat = useRef<'find' | 'focus-composer' | 'focus-card' | null>(null);
  inChat.current = (c) => {
    if (showChat) return sendUiCommand(c);
    wantedInChat.current = c;
    setInSession(true);
  };
  const backToMap = useRef<() => void>(() => undefined);
  backToMap.current = () => {
    if (layout === 'list') setLayout('map');
    else setInSession(!inSession);
  };
  useEffect(() => onUiCommand((c) => c === 'to-map' && setInSession(false)), []);
  // Another project starts on its map.
  useEffect(() => {
    if (goingTo.current !== projectDir) setInSession(false);
    goingTo.current = null;
  }, [projectDir]);
  const waiting = waitingIn(state);
  const nextWaiting = () => {
    const at = waiting.findIndex((x) => x.id === activeId && (inSession || layout === 'list'));
    const to = waiting[(at + 1) % waiting.length];
    if (to) void openSession(to.dir, to.id);
  };
  const onMap = !!room && layout === 'map';
  const showChat = !onMap || inSession;
  findText.current = (text) => {
    if (filesRight) ctx.showTab('file');
    askFindText(text);
  };
  const mapAlone = useRef(false);
  mapAlone.current = onMap && !inSession;
  // After the conversation is there to hear it.
  useEffect(() => {
    if (!showChat || !wantedInChat.current) return;
    sendUiCommand(wantedInChat.current);
    wantedInChat.current = null;
  });

  // Before a project is open there is nothing to show there but the agents' logs.
  const showRight = rightOpen && (!!room || tab === 'logs');
  /** The files are on the right: beside the map, and in a small window, where the list on the left gives way to the panel. */
  const small = useSmall();
  const filesRight = onMap || small;
  const running = room?.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length ?? 0;
  const bell = useNotifications(state);
  const keeps = state.config?.keepRunning !== false;

  // The guide opens by itself for someone new: it was never closed and no project was ever opened.
  useEffect(() => {
    if (guideChecked.current || !state.config) return;
    guideChecked.current = true;
    if (!state.config.guideSeen && !state.config.recentProjects.length) setGuide('open');
  }, [state.config]);
  const closeGuide = () => {
    setGuide(null);
    void act('guide.seen');
  };

  /** After an error in one of the windows on top of the page: which one it was isn't known. */
  const closeWindows = () => {
    if (guide) closeGuide();
    setConnect(null);
    setEditing(null);
    setPanel(null);
    setQuickOpen(false);
    setKeysHelp(false);
  };

  const pickProject = async () => {
    const dir = await ctx.pickFolder({ title: '프로젝트 폴더 열기', ok: '이 폴더 열기' });
    if (dir) await act('project.open', { dir });
  };

  const [nextShown, showNext] = useNextShown();
  const toggleBell = async () => {
    const err = await bell.click();
    if (err) toast(err);
  };

  return (
    <AppCtx.Provider value={ctx}>
      <div className="app">
        <TopLine on={opening > 0} />
        <header className="header">
          <button className="brand" title="앱 정보와 업데이트" onClick={() => setPanel('update')}>
            <div className="dots">
              <i style={{ background: '#d97757' }} />
              <i style={{ background: '#4285f4' }} />
              <i style={{ background: '#10a37f' }} />
            </div>
            Ai-De
          </button>
          {!!state.update?.behind && state.update.supported && (
            <button className="btn small update-badge" onClick={() => setPanel('update')} title="새 버전이 있어요">
              <Icon name="update" size={14} />
              {state.update.mode === 'release' ? `${state.update.latest} 업데이트` : `업데이트 ${state.update.behind}`}
            </button>
          )}
          <PopButton
            className="head-btn project-btn"
            title={room?.projectDir ?? '프로젝트 열기'}
            popClass="project-pop"
            button={
              <>
                <Icon name="folder" />
                <span>{room ? folderName(room.projectDir) : '프로젝트 열기'}</span>
                <Icon name="chevronDown" size={12} />
              </>
            }
          >
            {(close) => <ProjectMenu onPick={pickProject} onClose={close} />}
          </PopButton>
          {room && <BranchChip />}
          <div className="spacer" />
          {onMap && (
            <SessionFind
              onOpen={async (dir, id, messageId) => {
                if ((await openSession(dir, id)) && messageId) focusMessage(messageId);
              }}
            />
          )}
          {waiting.length > 0 && (
            <button className="head-btn waiting" onClick={nextWaiting} title={`내 답이나 결정을 기다리는 세션이에요. 누르면 급한 것부터 하나씩 열어요\n${waiting.map((x) => `· ${x.title}`).join('\n')}`}>
              <Icon name="alert" />
              <span>기다리는 일</span>
              <span className="count">{waiting.length}</span>
            </button>
          )}
          {!state.connected && everConnected && <span className="conn-off">서버 연결 끊김</span>}
          {running > 0 && !(showRight && tab === 'tasks') && (
            <button className="head-btn" onClick={() => ctx.showTab('tasks')} title="작업 탭 열기">
              <Icon name="split" />
              작업 {running}개 진행 중
            </button>
          )}
          <MenuButton
            title="메뉴"
            items={[
              room && { label: '이 대화에서 찾기', icon: 'search', hint: 'Ctrl+F', onClick: () => inChat.current('find') },
              'line',
              { label: 'AI 추가하기', icon: 'users', title: 'Claude, GPT, Gemini 같은 AI를 추가하거나 연결을 끊어요', onClick: () => setConnect('open') },
              { label: '지침', icon: 'book', title: 'AI가 따를 지침 (전체, 프로젝트, AI별)', onClick: () => setPanel('instructions') },
              { label: '플러그인', icon: 'puzzle', title: '명령, 지침, AI, MCP 서버를 더해요', onClick: () => setPanel('plugins') },
              room && { label: '시작 구성', icon: 'layers', title: '참가할 AI, 모드, 터미널과 명령, 미리보기를 저장해 두고 한 번에 적용해요', onClick: () => setPanel('setups') },
              'line',
              { label: '알림', icon: bell.active ? 'bell' : 'bellOff', hint: bell.active ? '켜짐' : '꺼짐', title: bell.title, onClick: () => void toggleBell() },
              { label: '다음 행동 추천', icon: 'signpost', hint: nextShown ? '켜짐' : '꺼짐', title: nextShown ? '답이 끝나면 AI가 묻는 것과 고를 답을 입력창 위에, 이어서 할 만한 말을 입력창 안에 보여 줘요. 누르면 꺼져요.' : '꺼도 AI가 묻는 말은 대화에 그대로 보여요. 누르면 켜져요.', onClick: () => showNext(!nextShown) },
              { label: '환경 점검', icon: 'pulse', title: 'git, GitHub CLI, Node.js, AI, 터미널이 제대로 준비됐는지 확인해요', onClick: () => setPanel('env') },
              { label: 'AI 로그', icon: 'list', title: 'AI 프로세스의 로그 (문제 진단용)', onClick: () => ctx.showTab('logs') },
              { label: '문제 알리기', icon: 'flag', title: '무슨 일이 있었는지 적고, 버전과 최근 로그를 모아 복사하거나 저장해요', onClick: () => setPanel('report') },
              'line',
              { label: '처음 설정 안내', icon: 'help', title: '폴더 열기, AI 추가, git과 GitHub, 대화 방식', onClick: () => setGuide('open') },
              { label: '단축키', icon: 'keyboard', hint: 'Ctrl+/', onClick: () => setKeysHelp(true) },
              { label: '앱 정보와 업데이트', icon: 'update', onClick: () => setPanel('update') },
              'line',
              !!appWindow() && {
                label: '창을 닫아도 계속 실행',
                icon: 'tray',
                hint: keeps ? '켜짐' : '꺼짐',
                title: '창을 닫으면 작업 표시줄 오른쪽의 아이콘으로 숨어서, 하던 일과 예약 실행이 이어져요',
                onClick: () => void act('app.keepRunning', { on: !keeps }),
              },
              !!appWindow() && keeps && { label: 'Ai-De 끝내기', icon: 'power', title: '창을 닫고 하던 일도 모두 멈춰요', onClick: () => void askClose.current(true) },
            ]}
          />
          {room && (
            <button className="icon-btn" title={layout === 'map' ? '세션을 목록으로 보기' : '세션을 지도로 보기 (Ctrl+M)'} aria-label={layout === 'map' ? '세션을 목록으로 보기' : '세션을 지도로 보기'} onClick={() => setLayout(layout === 'map' ? 'list' : 'map')}>
              <Icon name={layout === 'map' ? 'list' : 'map'} />
            </button>
          )}
          {/* Without a project the panel has nothing to show, except the log once it was asked for. */}
          {(room || tab === 'logs') && (
            <button className={`icon-btn${showRight ? ' on' : ''}`} aria-pressed={showRight} aria-label="오른쪽 패널" title={`오른쪽 패널: 변경, 작업, 미리보기, 터미널, 파일 (Ctrl+B)${!showRight && unsavedHere ? `\n저장 안 한 파일 ${unsavedHere}개` : ''}`} onClick={() => toggleRight.current()}>
              <Icon name="panelRight" />
              {!showRight && unsavedHere > 0 && <i className="dirty-dot" role="img" aria-label={`저장 안 한 파일 ${unsavedHere}개`} />}
            </button>
          )}
        </header>
        <div className={`main${onMap ? ` on-map${inSession ? ' in-session' : ''}` : room ? '' : ' no-side'}${showRight ? '' : ' right-closed'}`}>
          {onMap ? (
            <Boundary name="지도" of={room.projectDir}>
              <SessionMap
                open={inSession}
                onOpen={(dir, id, agent) => void openSession(dir, id, agent)}
                onStart={startSession}
                onFolder={() => void pickProject()}
              />
            </Boundary>
          ) : (
            room && (
              <Boundary name="왼쪽 목록" of={room.projectDir}>
                <Sidebar selectedFile={fileRel} files={!filesRight} />
              </Boundary>
            )
          )}
          {showChat && (
            <Boundary name="대화" of={`${room?.projectDir} ${activeId}`}>
              {onMap ? (
                <div className="session-view">
                  <SessionBar onBack={() => setInSession(false)} />
                  <Chat />
                </div>
              ) : room ? (
                <Chat />
              ) : (
                <Welcome onPick={pickProject} onGuide={() => setGuide('open')} />
              )}
            </Boundary>
          )}
          {showRight && (
            <Boundary name="오른쪽 패널" of={`${room?.projectDir} ${tab} ${fileRel}`}>
              <RightPanel tab={tab} setTab={setTab} fileRel={fileRel} tree={filesRight} />
            </Boundary>
          )}
        </div>
        {/* Before the agent editor, folder picker and dialogs, so the guide's buttons open those on top of it. */}
        <Boundary name="열린 창" onClose={closeWindows}>
          {guide && <Guide hidden={guide === 'away'} onClose={closeGuide} onAway={() => setGuide('away')} />}
          {guide === 'away' && (
            <button className="guide-pill" onClick={() => setGuide('open')}>
              설정 안내로 돌아가기
            </button>
          )}
          {connect && <AiConnectWindow hidden={connect === 'away'} onClose={() => setConnect(null)} onAway={() => setConnect('away')} />}
          {connect === 'away' && (
            <button className="guide-pill" onClick={() => setConnect('open')}>
              AI 추가하기로 돌아가기
            </button>
          )}
          {editing && <AgentEditor id={editing} onClose={() => setEditing(null)} />}
          {panel === 'update' && <UpdatePanel onClose={() => setPanel(null)} />}
          {panel === 'instructions' && <InstructionsPanel onClose={() => setPanel(null)} />}
          {panel === 'plugins' && <PluginsPanel onClose={() => setPanel(null)} />}
          {panel === 'setups' && room && <SetupsPanel onClose={() => setPanel(null)} />}
          {panel === 'env' && <EnvPanel onClose={() => setPanel(null)} />}
          {panel === 'report' && <ReportPanel onClose={() => setPanel(null)} />}
          {quickOpen && room && <QuickOpen onClose={() => setQuickOpen(false)} onFindText={(t) => findText.current(t)} />}
          {keysHelp && <KeysHelp onClose={() => setKeysHelp(false)} />}
        </Boundary>
        {picker && (
          <FolderPicker
            o={picker}
            done={(dir) => {
              setPicker(null);
              picker.resolve(dir);
            }}
          />
        )}
        {dialog && (
          <Dialog
            key={asked.current}
            d={dialog}
            done={(v) => {
              ask(null);
              dialog.resolve(v);
            }}
          />
        )}
        {newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">앱이 새 버전으로 바뀌었어요. 저장하지 않은 것을 저장한 뒤에 새로고침해 주세요.</div>
            <button className="btn" onClick={() => location.reload()}>
              새로고침
            </button>
          </div>
        )}
        {state.warnings.length > 0 && !newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">
              {state.warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <button className="btn" onClick={() => act('warnings.dismiss')}>
              확인
            </button>
          </div>
        )}
        {state.lastCrash && !state.lastCrash.seen && !state.warnings.length && !newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">
              <div>지난번에 앱이 갑자기 꺼졌어요 ({new Date(state.lastCrash.at).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })}쯤).</div>
              <div>{state.lastCrash.why ? state.lastCrash.why.split('\n')[0].slice(0, 200) : 'PC가 꺼지면서 같이 꺼진 거라면 넘어가도 돼요.'}</div>
            </div>
            <button
              className="btn"
              onClick={() => {
                setPanel('report');
                void act('crash.seen');
              }}
            >
              기록 보기
            </button>
            <button className="btn ghost" onClick={() => act('crash.seen')}>
              확인
            </button>
          </div>
        )}
        {toastMsg && (
          <div key={toastMsg.at} className={`toast ${toastMsg.kind === 'info' ? 'info' : ''}`} role={toastMsg.kind === 'info' ? 'status' : 'alert'}>
            <span>{toastMsg.text}</span>
            {/* Being read: it stays until it is closed. */}
            {toastMsg.detail && <Detail text={toastMsg.detail} onOpen={() => window.clearTimeout(toastTimer.current)} />}
            {toastMsg.kind === 'error' && (
              <button className="x" title="닫기" aria-label="닫기" onClick={() => setToastMsg(null)}>
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        )}
      </div>
    </AppCtx.Provider>
  );
}

/** Scores a fuzzy match of the query's letters, in order, in the path; higher is better, -1 is no match. */
function fuzzyScore(path: string, q: string): number {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (name.startsWith(q)) return 1000 - name.length;
  if (name.includes(q)) return 800 - name.length;
  if (p.includes(q)) return 600 - p.length / 10;
  let at = 0;
  let gaps = 0;
  for (const ch of q) {
    const i = p.indexOf(ch, at);
    if (i < 0) return -1;
    gaps += i - at;
    at = i + 1;
  }
  return 300 - gaps - p.length / 10;
}

/** Ctrl+P: open a project file by name. */
function QuickOpen({ onClose, onFindText }: { onClose: () => void; onFindText: (text: string) => void }) {
  const { act, openFile } = useApp();
  const [files, setFiles] = useState<string[] | null>(null);
  const [capped, setCapped] = useState(false);
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void act<{ files: string[]; capped: boolean }>('fs.files').then((r) => {
      setFiles(r?.files ?? []);
      setCapped(!!r?.capped);
    });
  }, []);
  const shown = useMemo(() => {
    if (!files) return [];
    const needle = q.trim().toLowerCase().replace(/\\/g, '/');
    if (!needle) return files.slice(0, 60);
    return files
      .map((f) => ({ f, s: fuzzyScore(f, needle) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60)
      .map((x) => x.f);
  }, [files, q]);
  useEffect(() => {
    listRef.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }, [idx]);
  const inFiles = () => {
    onClose();
    onFindText(q.trim());
  };
  const pick = (rel: string | undefined) => {
    if (!rel) return files && q.trim() ? inFiles() : undefined;
    onClose();
    openFile(rel);
  };
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  return (
    <div ref={back} className="modal-back quick" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal quick-open" role="dialog" aria-label="파일 열기">
        <input
          className="inp"
          autoFocus
          placeholder={files ? `파일 이름으로 찾기 (${files.length}개${capped ? '+' : ''})` : '파일 목록을 읽는 중…'}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const d = e.key === 'ArrowDown' ? 1 : -1;
              if (shown.length) setIdx((i) => (i + d + shown.length) % shown.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(shown[idx]);
            }
          }}
        />
        <div className="quick-list" ref={listRef}>
          {files && !shown.length && <div className="hint">맞는 파일이 없어요</div>}
          {files && !shown.length && q.trim() && (
            <button className="quick-item on" onClick={inFiles}>
              <Icon name="search" size={14} />
              <span className="qn">파일 안에서 「{q.trim()}」 찾기</span>
            </button>
          )}
          {shown.map((f, i) => {
            const cut = f.lastIndexOf('/');
            return (
              <button key={f} className={`quick-item ${i === idx ? 'on' : ''}`} onMouseEnter={() => setIdx(i)} onClick={() => pick(f)}>
                <span className="qn">{f.slice(cut + 1)}</span>
                {cut > 0 && <span className="qd">{f.slice(0, cut)}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Enter', '보내기 (Shift+Enter 줄바꿈)'],
  ['Esc', '답하는 중인 AI 멈추기 (대화 화면에서)'],
  ['Ctrl+F', '대화에서 찾기'],
  ['Ctrl+P', '파일 빠르게 열기'],
  ['Ctrl+Shift+F', '파일 안에서 찾기'],
  ['Ctrl+N', '새 세션'],
  ['Ctrl+M', '지도와 대화 오가기'],
  ['Ctrl+Tab', '방금 보던 세션으로 가기'],
  ['Ctrl+L', '입력창으로 가기'],
  ['Tab', '입력창의 회색 추천 글 넣기'],
  ['Ctrl+B', '오른쪽 패널 열고 닫기'],
  ['Ctrl+/', '이 단축키 목록'],
  ['@이름', '특정 AI 부르기'],
  ['/', '명령 고르기'],
];

function KeysHelp({ onClose }: { onClose: () => void }) {
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal dialog" role="dialog" aria-label="단축키" tabIndex={-1} ref={(el) => el?.focus()}>
        <h2>단축키</h2>
        <table className="keys">
          <tbody>
            {SHORTCUTS.map(([k, d]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{d}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="modal-foot">
          <div className="spacer" />
          <button className="btn primary" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}

/** The project's current branch; opens the changes tab. */
function BranchChip() {
  const { state, act, showTab } = useApp();
  const gv = useGitVersion();
  const [st, setSt] = useState<GitStatus | null>(null);
  useEffect(() => {
    void act<GitStatus>('git.status').then((r) => setSt(r ?? null));
  }, [gv, state.room?.projectDir]);
  if (!st?.isRepo) return null;
  return (
    <button className="head-btn branch-chip" title={`브랜치${st.upstream ? ` · 원격 ${st.upstream}` : ''} · 바뀐 파일 ${st.files.length}개 (누르면 변경 탭)`} onClick={() => showTab('diff')}>
      <Icon name="branch" />
      <span>{st.detached ? '(브랜치 아님)' : st.branch}</span>
      {st.files.length > 0 && <span className="count">변경 {st.files.length}</span>}
      {st.ahead > 0 && <span className="ahead">↑{st.ahead}</span>}
    </button>
  );
}

function ProjectMenu({ onPick, onClose }: { onPick: () => void; onClose: () => void }) {
  const { state, act } = useApp();
  const [path, setPath] = useState('');
  const open = async (dir: string) => {
    onClose();
    await act('project.open', { dir });
  };
  return (
    <>
      <button
        className="btn primary"
        onClick={() => {
          onClose();
          onPick();
        }}
      >
        폴더 고르기
      </button>
      <div className="row" style={{ marginBottom: 8 }}>
        <input className="inp" placeholder="경로 붙여넣기 (예: C:\Users\...\MyGame)" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && path && open(path)} />
        <button className="btn" disabled={!path} onClick={() => open(path)}>
          열기
        </button>
      </div>
      {!!state.config?.recentProjects.length && <div className="menu-text">최근 프로젝트</div>}
      {(state.config?.recentProjects ?? []).map((p) => (
        <button key={p} type="button" onClick={() => open(p)} title={p}>
          <RecentPath dir={p} />
        </button>
      ))}
    </>
  );
}


/** A recent project as its folder name, then the folder it is in (the end of that path when it is cut). */
function RecentPath({ dir }: { dir: string }) {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/);
  const name = parts.pop() || dir;
  return (
    <span className="recent-path">
      <b>{name}</b>
      {parts.length > 0 && <span>{parts.join('\\')}</span>}
    </span>
  );
}

function Welcome({ onPick, onGuide }: { onPick: () => void; onGuide: () => void }) {
  const { state, act } = useApp();
  const [path, setPath] = useState('');
  return (
    <div className="welcome">
      <div className="welcome-card">
        <div className="welcome-hero">
          <Mascot pose="star" size={128} />
          <div>
            <h1>여러 AI와 함께 개발하기</h1>
            <p>프로젝트 폴더를 열면 Claude, GPT, Gemini 같은 AI들이 한 대화방에서 서로 의견을 나누고 코드를 고쳐요.</p>
          </div>
        </div>
        <div className="row">
          <button className="btn primary" onClick={onPick}>
            프로젝트 폴더 열기
          </button>
          <input className="inp" placeholder="또는 경로 붙여넣기" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && path && act('project.open', { dir: path })} />
          <button className="btn" disabled={!path} onClick={() => act('project.open', { dir: path })}>
            열기
          </button>
        </div>
        {!!state.config?.recentProjects.length && (
          <div className="recent">
            <div className="hint">최근 프로젝트</div>
            {state.config.recentProjects.map((p) => (
              <button key={p} onClick={() => act('project.open', { dir: p })} title={p}>
                <RecentPath dir={p} />
              </button>
            ))}
          </div>
        )}
        <button className="btn ghost welcome-guide" onClick={onGuide}>
          처음이세요? 설정 안내 보기
        </button>
      </div>
    </div>
  );
}

function Dialog({ d, done }: { d: DialogState; done: (v: string | boolean | null) => void }) {
  const [value, setValue] = useState(d.input?.value ?? '');
  const back = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const cancel = () => done(d.input ? null : false);
  useModalKeys(back, cancel);
  // Something that can't be taken back starts on 「취소」: an Enter meant for the message box must not confirm it.
  useEffect(() => {
    if (!d.input) first.current?.focus();
  }, []);
  const ok = () => done(d.input ? value : true);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="modal dialog" role="dialog" aria-modal="true" aria-label={d.title}>
        <h2>{d.title}</h2>
        {d.body && <p className="dialog-body">{d.body}</p>}
        {d.input && (
          <input
            className="inp"
            style={{ width: '100%' }}
            autoFocus
            value={value}
            placeholder={d.input.placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && value.trim() && ok()}
          />
        )}
        <div className="modal-foot">
          <div className="spacer" />
          <button ref={d.danger ? first : undefined} className="btn" onClick={cancel}>
            취소
          </button>
          <button ref={d.danger ? undefined : first} className={`btn ${d.danger ? 'danger-fill' : 'primary'}`} disabled={!!d.input && !value.trim()} onClick={ok}>
            {d.ok ?? '확인'}
          </button>
        </div>
      </div>
    </div>
  );
}
