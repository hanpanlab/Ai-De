import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { RoomMode } from '../core/types';
import { AgentEditor } from './AgentEditor';
import { ptyEvent } from './Terminal';
import { InstructionsPanel } from './InstructionsPanel';
import { Mascot, MascotFace } from './Mascot';
import { PluginsPanel } from './PluginsPanel';
import { UpdatePanel } from './UpdatePanel';
import { call, connectEvents } from './api';
import { Chat } from './Chat';
import { FolderPicker } from './FolderPicker';
import { Guide } from './Guide';
import { editorGuard } from './FileEditor';
import { RightPanel } from './RightPanel';
import { SetupsPanel } from './SetupsPanel';
import { EnvPanel } from './EnvPanel';
import { Sidebar } from './Sidebar';
import { useNotifications } from './notify';
import { initialState, reducer } from './store';
import type { GitStatus } from '../server/gitops';
import { AppCtx, leaderOf, profileOf, sendUiCommand, useApp, useGitVersion, type Ctx, type DialogOpts, type FolderPickOpts, type Panel, type RightTab } from './util';

interface DialogState extends DialogOpts {
  input?: { value: string; placeholder?: string };
  resolve: (v: string | boolean | null) => void;
}

const MODES: { id: RoomMode; label: string; tip: string }[] = [
  { id: 'chat', label: '그룹 채팅', tip: '멘션이 없으면 켜진 에이전트 전원이 차례로 답해요. 실행 권한은 지정한 에이전트만.' },
  { id: 'lead', label: '리더 + 자문', tip: '리더만 파일을 고치고, 자문들은 의견만 내요. 자문 답은 리더에게 돌아가요.' },
  { id: 'parallel', label: '병렬 개발', tip: '리더나 사용자가 /task @이름 으로 작업을 나누면 각자 별도 git worktree에서 작업해요. /task @이름 @이름 은 같은 일을 여럿이 따로 해서 비교해요.' },
];

/** A start setup was applied (server event): keep its preview address for the project, then let the window show it. */
function setupEvent(ev: any): boolean {
  if (ev.type !== 'setup-applied') return false;
  if (ev.previewUrl && ev.projectDir) {
    localStorage.setItem(`agentide.preview:${ev.projectDir}`, ev.previewUrl);
    // Its dev server was just started: the preview waits for it a while before saying it doesn't answer.
    sessionStorage.setItem(`agentide.preview.wait:${ev.projectDir}`, String(Date.now() + 30000));
    window.dispatchEvent(new CustomEvent('agentide-preview', { detail: { projectDir: ev.projectDir, url: ev.previewUrl } }));
  }
  window.dispatchEvent(new CustomEvent('agentide-setup', { detail: ev }));
  return true;
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [toastMsg, setToastMsg] = useState<{ text: string; kind: 'error' | 'info' } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [tab, setTab] = useState<RightTab>('diff');
  const [fileRel, setFileRel] = useState<string | null>(null);
  const [rightOpen, setRightOpen] = useState(true);
  const [projMenu, setProjMenu] = useState(false);
  const [everConnected, setEverConnected] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  /** The first-run guide: open, out of the way while a terminal login runs, or closed. */
  const [guide, setGuide] = useState<'open' | 'away' | null>(null);
  const guideChecked = useRef(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [picker, setPicker] = useState<(FolderPickOpts & { resolve: (dir: string | null) => void }) | null>(null);
  const firstBuild = useRef<string | undefined>(undefined);
  const fileRelRef = useRef<string | null>(null);
  fileRelRef.current = fileRel;

  /**
   * Unsaved edits in the open file are asked about before they are dropped. True: none, or the user lets them go. The
   * editor clears its own flag when it really drops them (another file, unmounted), so a switch that then fails leaves
   * them guarded.
   */
  const dropEdits = useCallback(async (then: string): Promise<boolean> => {
    if (!editorGuard.dirty) return true;
    return new Promise<boolean>((resolve) =>
      setDialog({ title: '저장 안 한 편집', body: `${fileRelRef.current ?? ''}\n저장하지 않은 편집을 버리고 ${then}?`, ok: '버리고 계속', danger: true, resolve: (v) => resolve(v === true) }),
    );
  }, []);

  // The editor lives in the right panel: closing the panel drops it, so its unsaved edits are asked about first.
  const toggleRight = useRef<() => Promise<void>>(async () => undefined);
  toggleRight.current = async () => {
    if (rightOpen && !(await dropEdits('오른쪽 패널을 닫을까요'))) return;
    setRightOpen(!rightOpen);
  };

  // Another project: the open file was this project's (its edits were asked about before the switch).
  const projectDir = state.room?.projectDir;
  useEffect(() => setFileRel(null), [projectDir]);

  // After an update the server restarts with a new build; reload so the window runs the new UI too.
  useEffect(() => {
    if (!state.buildId) return;
    if (!firstBuild.current) firstBuild.current = state.buildId;
    else if (firstBuild.current !== state.buildId) location.reload();
  }, [state.buildId]);

  useEffect(
    () =>
      connectEvents(
        (ev) => ptyEvent(ev) || setupEvent(ev) || dispatch({ type: 'event', ev }),
        (c) => {
          dispatch({ type: 'connected', value: c });
          if (c) setEverConnected(true);
        },
      ),
    [],
  );

  // A start setup was applied: its preview page and tab, here and in every other window of the app.
  useEffect(() => {
    const on = (e: Event) => {
      const ev = (e as CustomEvent).detail;
      if (ev.tab) {
        setTab(ev.tab);
        setRightOpen(true);
      }
    };
    window.addEventListener('agentide-setup', on);
    return () => window.removeEventListener('agentide-setup', on);
  }, []);

  const [quickOpen, setQuickOpen] = useState(false);
  const [keysHelp, setKeysHelp] = useState(false);
  // The key handler is set up once; it reads the latest state from here.
  const live = useRef({ state, busy: false });
  live.current = { state, busy: !!state.room?.activeAgentId || (state.room?.queue.length ?? 0) > 0 };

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
      if (!e.shiftKey && k === 'f' && st.room) hit(() => sendUiCommand('find'));
      else if (!e.shiftKey && k === 'p' && st.room) hit(() => setQuickOpen(true));
      else if (!e.shiftKey && k === 'n' && st.room)
        hit(() => {
          if (busy) toast('에이전트가 답하는 중에는 새 대화를 만들 수 없어요');
          else void act('session.new');
        });
      else if (!e.shiftKey && k === 'l' && st.room) hit(() => sendUiCommand('focus-composer'));
      else if (!e.shiftKey && k === 'b') hit(() => void toggleRight.current());
      else if (k === '/' || e.code === 'Slash') hit(() => setKeysHelp(true));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toast = useCallback((text: string, kind: 'error' | 'info' = 'error') => {
    setToastMsg({ text, kind });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), kind === 'error' ? 6000 : 2500);
  }, []);

  const act = useCallback(
    async <T,>(action: string, body: Record<string, unknown> = {}): Promise<T | undefined> => {
      // Wherever a project switch starts, the open file's unsaved edits are asked about first.
      if (action === 'project.open' && !(await dropEdits('다른 프로젝트를 열까요'))) return undefined;
      try {
        return await call<T>(action, body);
      } catch (e: any) {
        toast(e?.message ?? String(e));
        return undefined;
      }
    },
    [toast, dropEdits],
  );

  const ctx: Ctx = {
    state,
    dispatch,
    act,
    toast,
    openFile: async (rel) => {
      if (rel !== fileRel && !(await dropEdits('다른 파일을 열까요'))) return;
      setFileRel(rel);
      if (rel) {
        setTab('file');
        setRightOpen(true);
      }
    },
    openAgent: (id) => setEditing(id),
    showTab: (t) => {
      setTab(t);
      setRightOpen(true);
    },
    confirm: (o) => new Promise<boolean>((resolve) => setDialog({ ...o, resolve: (v) => resolve(v === true) })),
    promptText: (o) =>
      new Promise<string | null>((resolve) =>
        setDialog({ ...o, input: { value: o.value ?? '', placeholder: o.placeholder }, resolve: (v) => resolve(typeof v === 'string' ? v : null) }),
      ),
    openPanel: (p) => setPanel(p),
    pickFolder: (o) => new Promise<string | null>((resolve) => setPicker({ ...o, resolve })),
  };

  const room = state.room;
  const profiles = state.config?.profiles ?? [];
  const busy = !!room?.activeAgentId || (room?.queue.length ?? 0) > 0 || !!room?.asking;
  const nameOf = (id: string) => profileOf(state, id)?.name ?? id;
  const activeName = room?.activeAgentId ? nameOf(room.activeAgentId) : '';
  const bell = useNotifications(state);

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

  const pickProject = async () => {
    setProjMenu(false);
    const dir = await ctx.pickFolder({ title: '프로젝트 폴더 열기', ok: '이 폴더 열기' });
    if (dir) await act('project.open', { dir });
  };

  const setMode = (mode: RoomMode) => act('room.settings', { patch: { mode } });

  return (
    <AppCtx.Provider value={ctx}>
      <div className="app">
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
              ⬆ {state.update.mode === 'release' ? `${state.update.latest} 업데이트` : `업데이트 ${state.update.behind}`}
            </button>
          )}
          <div style={{ position: 'relative', minWidth: 0 }}>
            <button className="project-btn" onClick={() => setProjMenu((v) => !v)} title={room?.projectDir ?? '프로젝트 열기'}>
              📁 <span>{room ? room.projectDir : '프로젝트 열기'}</span> ▾
            </button>
            {projMenu && <ProjectMenu onPick={pickProject} onClose={() => setProjMenu(false)} />}
          </div>
          {room && <BranchChip />}
          {room && (
            <>
              <div className="seg" role="tablist">
                {MODES.map((m) => (
                  <button key={m.id} className={room.settings.mode === m.id ? 'on' : ''} title={m.tip} onClick={() => setMode(m.id)}>
                    {m.label}
                  </button>
                ))}
              </div>
              {room.settings.mode !== 'chat' && (
                <label className="check" title="파일을 고치는 에이전트">
                  리더
                  <select className="sel" value={leaderOf(profiles, room.settings) ?? ''} onChange={(e) => act('room.settings', { patch: { leaderId: e.target.value } })}>
                    {profiles
                      .filter((p) => p.enabled)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <label className="check" title="리더·작업자의 파일 수정 요청을 묻지 않고 허용">
                <input type="checkbox" checked={room.settings.autoApproveEdits} onChange={(e) => act('room.settings', { patch: { autoApproveEdits: e.target.checked } })} />
                편집 자동 승인
              </label>
              <label className="check" title="리더·작업자의 명령 실행 요청을 묻지 않고 허용 (주의)">
                <input type="checkbox" checked={room.settings.autoApproveCommands} onChange={(e) => act('room.settings', { patch: { autoApproveCommands: e.target.checked } })} />
                명령 자동 승인
              </label>
              {room.settings.mode === 'parallel' && (
                <label className="check" title="리더가 /task로 나눈 작업을 바로 시작하지 않고, 대화에 계획 카드로 보여 줘요. 고치고 승인하면 시작해요.">
                  <input type="checkbox" checked={!!room.settings.taskApproval} onChange={(e) => act('room.settings', { patch: { taskApproval: e.target.checked } })} />
                  작업 계획 승인
                </label>
              )}
              <label className="check" title="에이전트가 파일을 바꾸면 다른 에이전트가 그 변경을 읽기 전용으로 리뷰해요. 고칠 게 있으면 작성자에게 돌려보내요.">
                <input type="checkbox" checked={!!room.settings.autoReview} onChange={(e) => act('room.settings', { patch: { autoReview: e.target.checked } })} />
                자동 리뷰
              </label>
              {room.settings.autoReview && (
                <select className="sel" title="리뷰할 에이전트" value={room.settings.reviewerId ?? ''} onChange={(e) => act('room.settings', { patch: { reviewerId: e.target.value } })}>
                  <option value="">리뷰어 자동</option>
                  {profiles
                    .filter((p) => p.enabled)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              )}
              <label className="check" title="사용자 메시지 하나에 에이전트끼리 주고받을 수 있는 최대 횟수">
                왕복
                <select className="sel" value={room.settings.maxHops} onChange={(e) => act('room.settings', { patch: { maxHops: Number(e.target.value) } })}>
                  {[2, 4, 8, 12, 20].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <div className="spacer" />
          {!state.connected && everConnected && <span className="conn-off">● 서버 연결 끊김</span>}
          {busy && (
            <span className="status-pill">
              <MascotFace size={16} busy />
              {room?.asking ? `${nameOf(room.asking.from)} → ${nameOf(room.asking.to)}에게 묻는 중` : activeName ? `${activeName} 응답 중` : '대기 중'}
              {room && room.queue.length > 0 && ` · 대기 ${room.queue.length}`}
            </span>
          )}
          {room && (
            <button className="btn danger" disabled={!busy} onClick={() => act('room.stop')} title="진행 중인 턴과 대기열을 모두 멈춰요">
              ■ 중단
            </button>
          )}
          <button
            className={`icon-btn bell ${bell.active ? 'on' : ''}`}
            title={bell.title}
            onClick={async () => {
              const err = await bell.click();
              if (err) toast(err);
            }}
          >
            {bell.active ? '🔔' : '🔕'}
          </button>
          {room && (
            <button className="icon-btn" title="대화에서 찾기 (Ctrl+F)" onClick={() => sendUiCommand('find')}>
              🔍
            </button>
          )}
          <button className="icon-btn" title="환경 점검: git, GitHub CLI, Node.js, 에이전트, 터미널이 제대로 준비됐는지 확인해요" onClick={() => setPanel('env')}>
            🩺
          </button>
          <button className="btn ghost" onClick={() => setGuide('open')} title="처음 설정 안내: 폴더 열기, 에이전트 로그인, git 이름, 대화 방식">
            안내
          </button>
          <button className="btn ghost" onClick={() => setPanel('instructions')} title="에이전트가 따를 지침 (전체, 프로젝트, 에이전트별)">
            지침
          </button>
          <button className="btn ghost" onClick={() => setPanel('plugins')} title="명령, 지침, 에이전트, MCP 서버를 더하는 플러그인">
            플러그인
          </button>
          {room && (
            <button className="btn ghost" onClick={() => setPanel('setups')} title="켤 에이전트, 모드, 터미널과 명령, 미리보기를 저장해 두고 한 번에 적용해요">
              시작 구성
            </button>
          )}
          {room && (
            <button className="btn ghost" disabled={busy} onClick={() => act('session.new')} title="새 대화를 시작해요. 지금 대화는 왼쪽 대화 목록에 남아요.">
              ＋ 새 대화
            </button>
          )}
          <button className="icon-btn" title="오른쪽 패널 (Ctrl+B)" onClick={() => void toggleRight.current()}>
            {rightOpen ? '⇥' : '⇤'}
          </button>
        </header>
        <div className={`main ${rightOpen ? '' : 'right-closed'}`}>
          <Sidebar selectedFile={fileRel} />
          {room ? <Chat /> : <Welcome onPick={pickProject} onGuide={() => setGuide('open')} />}
          {rightOpen ? <RightPanel tab={tab} setTab={setTab} fileRel={fileRel} /> : <div />}
        </div>
        {/* Before the agent editor, folder picker and dialogs, so the guide's buttons open those on top of it. */}
        {guide && <Guide hidden={guide === 'away'} onClose={closeGuide} onAway={() => setGuide('away')} />}
        {guide === 'away' && (
          <button className="guide-pill" onClick={() => setGuide('open')}>
            📋 설정 안내로 돌아가기
          </button>
        )}
        {editing && <AgentEditor id={editing} onClose={() => setEditing(null)} />}
        {panel === 'update' && <UpdatePanel onClose={() => setPanel(null)} />}
        {panel === 'instructions' && <InstructionsPanel onClose={() => setPanel(null)} />}
        {panel === 'plugins' && <PluginsPanel onClose={() => setPanel(null)} />}
        {panel === 'setups' && room && <SetupsPanel onClose={() => setPanel(null)} />}
        {panel === 'env' && <EnvPanel onClose={() => setPanel(null)} />}
        {quickOpen && room && <QuickOpen onClose={() => setQuickOpen(false)} />}
        {keysHelp && <KeysHelp onClose={() => setKeysHelp(false)} />}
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
            d={dialog}
            done={(v) => {
              setDialog(null);
              dialog.resolve(v);
            }}
          />
        )}
        {state.warnings.length > 0 && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">
              {state.warnings.map((w) => (
                <div key={w}>⚠ {w}</div>
              ))}
            </div>
            <button className="btn" onClick={() => act('warnings.dismiss')}>
              확인
            </button>
          </div>
        )}
        {toastMsg && <div className={`toast ${toastMsg.kind === 'info' ? 'info' : ''}`}>{toastMsg.text}</div>}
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
function QuickOpen({ onClose }: { onClose: () => void }) {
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
  const pick = (rel: string | undefined) => {
    if (!rel) return;
    onClose();
    void openFile(rel);
  };
  return (
    <div className="modal-back quick" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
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
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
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
  ['Esc', '답하는 중인 에이전트 멈추기 (대화 화면에서)'],
  ['Ctrl+F', '대화에서 찾기'],
  ['Ctrl+P', '파일 빠르게 열기'],
  ['Ctrl+N', '새 대화'],
  ['Ctrl+L', '입력창으로 가기'],
  ['Ctrl+B', '오른쪽 패널 열고 닫기'],
  ['Ctrl+/', '이 단축키 목록'],
  ['@이름', '특정 에이전트 부르기'],
  ['/', '명령 고르기'],
];

function KeysHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal dialog" role="dialog" aria-label="단축키" tabIndex={-1} ref={(el) => el?.focus()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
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
    <button className="branch-chip" title={`브랜치${st.upstream ? ` · 원격 ${st.upstream}` : ''} · 바뀐 파일 ${st.files.length}개 (누르면 변경 탭)`} onClick={() => showTab('diff')}>
      ⎇ {st.detached ? '(브랜치 아님)' : st.branch}
      {st.files.length > 0 && ` · ${st.files.length}`}
      {st.ahead > 0 && ` ↑${st.ahead}`}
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
    <div className="mention-pop" style={{ top: 34, bottom: 'auto', left: 0, width: 420, padding: 8 }} onMouseLeave={onClose}>
      <button className="btn primary" style={{ width: '100%', marginBottom: 8 }} onClick={onPick}>
        폴더 선택…
      </button>
      <div className="row" style={{ marginBottom: 8 }}>
        <input className="inp" placeholder="경로 붙여넣기 (예: C:\Users\...\MyGame)" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && path && open(path)} />
        <button className="btn" disabled={!path} onClick={() => open(path)}>
          열기
        </button>
      </div>
      {!!state.config?.recentProjects.length && <div className="hint pm-head">최근 프로젝트</div>}
      {(state.config?.recentProjects ?? []).map((p) => (
        <div key={p} onClick={() => open(p)} title={p}>
          🕘 <RecentPath dir={p} />
        </div>
      ))}
    </div>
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
            <h1>여러 AI 에이전트와 함께 개발하기</h1>
            <p>프로젝트 폴더를 열면 Claude, Gemini 같은 에이전트들이 한 대화방에서 서로 의견을 나누고 코드를 고쳐요.</p>
          </div>
        </div>
        <div className="row">
          <button className="btn primary" onClick={onPick}>
            📁 프로젝트 폴더 열기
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
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!d.input) okRef.current?.focus();
  }, []);
  const ok = () => done(d.input ? value : true);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && done(d.input ? null : false)}>
      <div className="modal dialog" role="dialog" aria-label={d.title} onKeyDown={(e) => e.key === 'Escape' && done(d.input ? null : false)}>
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
          <button className="btn" onClick={() => done(d.input ? null : false)}>
            취소
          </button>
          <button ref={okRef} className={`btn ${d.danger ? 'danger-fill' : 'primary'}`} disabled={!!d.input && !value.trim()} onClick={ok}>
            {d.ok ?? '확인'}
          </button>
        </div>
      </div>
    </div>
  );
}
