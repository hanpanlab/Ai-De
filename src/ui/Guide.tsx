// First-run guide: what a new user sets up once (a project folder, the agents' logins, git's name), each done right in
// its step, then the conversation modes. It opens by itself the first time (no guideSeen and no recent project) and
// from the top bar's 안내 button after that. Pictures: src/ui/assets/guide (drawn with Gemini) and the mascot.
import { useEffect, useRef, useState } from 'react';
import type { LoginMethod } from '../core/acp-driver';
import type { AgentProfile, RoomMode } from '../core/types';
import { call } from './api';
import { Mascot } from './Mascot';
import { useApp, useEscClose } from './util';

type StepId = 'hello' | 'folder' | 'login' | 'git' | 'done';
const STEPS: { id: StepId; label: string }[] = [
  { id: 'hello', label: '시작' },
  { id: 'folder', label: '폴더' },
  { id: 'login', label: '로그인' },
  { id: 'git', label: 'git 이름' },
  { id: 'done', label: '대화' },
];

const MODES: { id: RoomMode; label: string; text: string }[] = [
  { id: 'chat', label: '그룹 채팅', text: '켜진 에이전트가 모두 차례로 답해요. 의견을 두루 들을 때 좋아요.' },
  { id: 'lead', label: '리더 + 자문', text: '리더 한 명이 답하고 파일을 고쳐요. 필요하면 다른 에이전트에게 의견을 물어요.' },
  { id: 'parallel', label: '병렬 개발', text: '/task @이름 할 일 로 일을 나누면 각자 자기 브랜치에서 작업해요. 결과를 보고 골라서 합쳐요.' },
];

/** Agents the login step lists even when they are off: the two that come switched on (and any it has checked). */
const DEFAULT_ON = ['claude', 'gemini'];

type LoginInfo = { agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string };
interface AgentRow {
  phase: 'checking' | 'ok' | 'login' | 'terminal' | 'err' | 'api';
  text?: string;
  methods?: LoginMethod[];
  /** The method being tried. */
  busy?: string;
  /** What the last try said. */
  note?: string;
}

export function Guide({ hidden, onClose, onAway }: { hidden: boolean; onClose: () => void; onAway: () => void }) {
  const { state, act, toast, showTab, pickFolder, openAgent } = useApp();
  const back = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<StepId>('hello');
  const [agents, setAgents] = useState<Record<string, AgentRow>>({});
  const [git, setGit] = useState<{ name: string; email: string } | null | undefined>();
  const [gitEdit, setGitEdit] = useState<{ name: string; email: string } | null>(null);
  const pending = useRef(new Set<string>());
  const room = state.room;
  const profiles = state.config?.profiles ?? [];
  // An agent switched off here stays in the list, so it can be switched on again.
  const shown = profiles.filter((p) => p.enabled || DEFAULT_ON.includes(p.id) || agents[p.id]);
  const on = profiles.filter((p) => p.enabled);
  useEscClose(back, hidden ? () => undefined : onClose);
  // Agents still starting when the guide closes are stopped.
  useEffect(() => () => pending.current.forEach((checkId) => void call('agents.checkCancel', { checkId }).catch(() => undefined)), []);

  const setRow = (id: string, row: AgentRow | ((r: AgentRow) => AgentRow)) =>
    setAgents((a) => ({ ...a, [id]: typeof row === 'function' ? row(a[id] ?? { phase: 'checking' }) : row }));

  /** Whether the agent is logged in: its auth/status when it has one, else a session opened without a prompt. */
  const checkAgent = async (p: AgentProfile) => {
    if (p.driver !== 'acp') return setRow(p.id, { phase: 'api', text: 'API 키로 써요. 키는 에이전트 설정에서 넣어요.' });
    setRow(p.id, { phase: 'checking' });
    try {
      const info = await call<LoginInfo>('agents.loginInfo', { profile: p });
      if (info.status === 'authenticated') return setRow(p.id, { phase: 'ok', text: `로그인돼 있어요${info.account ? ` (${info.account})` : ''}` });
      if (info.status === 'unauthenticated') return setRow(p.id, { phase: 'login', methods: info.methods });
      const checkId = `guide-${p.id}-${Date.now()}`;
      pending.current.add(checkId);
      try {
        await call('agents.check', { profile: p, checkId });
        setRow(p.id, { phase: 'ok', text: '쓸 수 있어요' });
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        setRow(p.id, /로그인이 필요해요/.test(msg) ? { phase: 'login', methods: info.methods } : { phase: 'err', text: msg });
      } finally {
        pending.current.delete(checkId);
      }
    } catch (e: any) {
      setRow(p.id, { phase: 'err', text: String(e?.message ?? e) });
    }
  };

  const runLogin = async (p: AgentProfile, m: LoginMethod) => {
    setRow(p.id, (r) => ({ ...r, busy: m.id, note: undefined }));
    try {
      const r = await call<{ terminal?: string; notYet?: string }>('agents.login', { profile: p, methodId: m.id });
      if (r.terminal) {
        setRow(p.id, (x) => ({ ...x, phase: 'terminal', busy: undefined }));
        onAway();
        showTab('term');
        toast(`터미널에서 ${p.name}의 로그인 안내를 따라 주세요. 끝나면 왼쪽 아래 「설정 안내로 돌아가기」를 눌러 주세요.`, 'info');
        return;
      }
      if (r.notYet) {
        setRow(p.id, (x) => ({ ...x, busy: undefined, note: `${m.name}을(를) 골랐지만 아직 쓸 수 없어요. API 키 방법이면 에이전트 설정의 환경 변수에 키를 넣어 주세요.` }));
        return;
      }
      setRow(p.id, { phase: 'ok', text: `${m.name}(으)로 로그인했어요` });
    } catch (e: any) {
      setRow(p.id, (x) => ({ ...x, busy: undefined, note: String(e?.message ?? e) }));
    }
  };

  const toggle = async (p: AgentProfile) => {
    // Switched on: marked as checking first, so the step's own check below leaves it to this one (one check, not two).
    if (!p.enabled) setRow(p.id, { phase: 'checking' });
    const saved = (await act('agents.save', { profiles: profiles.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x)) })) !== undefined;
    if (saved && !p.enabled) void checkAgent({ ...p, enabled: true });
  };

  // The login step checks each switched-on agent it has not checked; coming back from a terminal login checks that
  // agent again.
  useEffect(() => {
    if (step !== 'login') return;
    for (const p of on) if (!agents[p.id]) void checkAgent(p);
  }, [step, on.map((p) => p.id).join()]);
  useEffect(() => {
    if (hidden) return;
    for (const p of on) if (agents[p.id]?.phase === 'terminal') void checkAgent(p);
  }, [hidden]);
  useEffect(() => {
    if (step === 'git' && git === undefined) call<{ name: string; email: string } | null>('env.gitUser').then(setGit, () => setGit(null));
  }, [step]);

  const done: Record<StepId, boolean> = {
    hello: true,
    folder: !!room,
    login: on.length > 0 && on.every((p) => agents[p.id]?.phase === 'ok' || agents[p.id]?.phase === 'api'),
    git: !!git?.name && !!git?.email,
    done: false,
  };
  const i = STEPS.findIndex((s) => s.id === step);
  const go = (n: number) => setStep(STEPS[Math.max(0, Math.min(STEPS.length - 1, n))].id);

  const openFolder = async () => {
    const dir = await pickFolder({ title: '프로젝트 폴더 열기', ok: '이 폴더 열기' });
    if (dir) await act('project.open', { dir });
  };

  const saveGit = async () => {
    if (!gitEdit) return;
    if ((await act('env.gitIdentity', { name: gitEdit.name, email: gitEdit.email })) === undefined) return;
    setGit({ name: gitEdit.name.trim(), email: gitEdit.email.trim() });
    setGitEdit(null);
  };

  const pic = (name: string) => <img className="guide-pic" src={`/assets/guide/${name}.png`} alt="" draggable={false} />;

  const agentRow = (p: AgentProfile) => {
    const r = agents[p.id];
    return (
      <div key={p.id} className={`guide-agent ${p.enabled ? '' : 'off'}`}>
        <div className="guide-agent-head">
          <span className="guide-dot" style={{ background: p.color ?? 'var(--text-3)' }} />
          <b>{p.name}</b>
          <span className={`guide-state ${p.enabled ? (r?.phase ?? 'checking') : 'off'}`}>
            {!p.enabled
              ? '꺼져 있어요'
              : !r || r.phase === 'checking'
                ? '확인하는 중…'
                : r.phase === 'ok' || r.phase === 'api'
                  ? `✓ ${r.text}`
                  : r.phase === 'terminal'
                    ? '터미널에서 로그인하는 중'
                    : r.phase === 'login'
                      ? '로그인이 필요해요'
                      : '시작하지 못했어요'}
          </span>
          <span className="spacer" />
          <label className="check" title={p.enabled ? '이 에이전트를 꺼요. 꺼진 에이전트는 대화에 참여하지 않아요.' : '이 에이전트를 켜요'}>
            <input type="checkbox" checked={!!p.enabled} onChange={() => void toggle(p)} />
            켜기
          </label>
        </div>
        {p.enabled && (r?.phase === 'login' || r?.phase === 'terminal') && (
          <div className="guide-methods">
            {(r.methods ?? []).length === 0 && <span className="hint">이 에이전트는 앱에서 로그인할 방법을 알려 주지 않아요. 에이전트의 CLI에서 직접 로그인해 주세요.</span>}
            {(r.methods ?? []).map((m) => (
              <button
                key={m.id}
                className="btn small"
                disabled={!!r.busy || (m.kind === 'terminal' && !room)}
                onClick={() => void runLogin(p, m)}
                title={`${m.description ? m.description + '\n' : ''}${m.kind === 'terminal' ? (room ? '오른쪽 터미널 탭에서 로그인 명령을 실행해요' : '터미널 로그인은 폴더를 연 뒤에 할 수 있어요') : '에이전트에게 로그인을 맡겨요. 브라우저가 열릴 수 있어요.'}`}
              >
                {r.busy === m.id ? '로그인하는 중…' : m.name}
                {m.kind === 'terminal' && <span className="hint"> · 터미널</span>}
              </button>
            ))}
            <button className="btn small ghost" disabled={!!r.busy} title="로그인을 마쳤으면 눌러서 다시 확인해요" onClick={() => void checkAgent(p)}>
              다시 확인
            </button>
          </div>
        )}
        {p.enabled && r?.busy && <div className="hint">로그인하는 중이에요. 브라우저가 열리면 거기서 마쳐 주세요. 4분 안에 끝나지 않으면 멈춰요.</div>}
        {p.enabled && r?.note && <div className="guide-note bad">{r.note}</div>}
        {p.enabled && (r?.phase === 'err' || r?.phase === 'api') && (
          <div className="guide-methods">
            {r.phase === 'err' && <div className="guide-note bad">{r.text}</div>}
            <button className="btn small" onClick={() => openAgent(p.id)}>
              에이전트 설정
            </button>
            {r.phase === 'err' && (
              <button className="btn small ghost" onClick={() => void checkAgent(p)}>
                다시 확인
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div ref={back} className={hidden ? 'guide-hidden' : 'modal-back'}>
      <div className="modal guide" role="dialog" aria-label="처음 설정 안내">
        <button className="icon-btn guide-x" title="닫기 (Esc)" onClick={onClose}>
          ✕
        </button>
        <ol className="guide-steps">
          {STEPS.map((s, n) => (
            <li key={s.id} className={`${s.id === step ? 'on' : ''} ${done[s.id] && n > 0 ? 'done' : ''}`}>
              <button onClick={() => setStep(s.id)}>
                <span className="guide-num">{done[s.id] && n > 0 && s.id !== step ? '✓' : n + 1}</span>
                {s.label}
              </button>
            </li>
          ))}
        </ol>

        {step === 'hello' && (
          <div className="guide-body">
            <Mascot pose="hello" size={150} />
            <h2>반가워요, Ai-De예요</h2>
            <p>여러 AI 에이전트가 한 대화방에서 함께 코드를 보고 고쳐요. Claude와 git은 앱에 들어 있고, Gemini는 Antigravity CLI를 따로 설치해서 써요. 시작 전에 세 가지만 정하면 돼요.</p>
            <ul className="guide-list">
              <li>
                <b>프로젝트 폴더</b> 에이전트가 함께 작업할 곳
              </li>
              <li>
                <b>에이전트 로그인</b> Claude, Gemini 계정 연결
              </li>
              <li>
                <b>git 이름</b> 커밋에 남길 이름과 이메일 (건너뛰어도 돼요)
              </li>
            </ul>
          </div>
        )}

        {step === 'folder' && (
          <div className="guide-body">
            {pic('folder')}
            <h2>프로젝트 폴더 열기</h2>
            <p>에이전트가 함께 작업할 폴더를 골라 주세요. 빈 폴더로 새로 시작해도 돼요.</p>
            {room ? (
              <div className="guide-done" title={room.projectDir}>
                <span className="guide-ok">✓ 열린 폴더</span>
                <span className="guide-path">{room.projectDir}</span>
                <button className="btn small ghost" onClick={() => void openFolder()}>
                  다른 폴더
                </button>
              </div>
            ) : (
              <button className="btn primary" onClick={() => void openFolder()}>
                📁 폴더 고르기
              </button>
            )}
            {room && !room.isGitRepo && <div className="hint">이 폴더는 아직 git 저장소가 아니에요. 병렬 개발을 쓰려면 위쪽 🩺 환경 점검에서 저장소로 만들 수 있어요.</div>}
          </div>
        )}

        {step === 'login' && (
          <div className="guide-body">
            {pic('login')}
            <h2>에이전트 로그인</h2>
            <p>쓸 에이전트를 켜고 각자 계정으로 로그인해 주세요. 로그인은 에이전트가 직접 하고, 앱은 비밀번호나 토큰을 보지 않아요.</p>
            {!room && <div className="guide-note">터미널 로그인은 폴더를 연 뒤에 할 수 있어요. 터미널이 프로젝트 폴더에서 열리기 때문이에요.</div>}
            <div className="guide-agents">{shown.map(agentRow)}</div>
            {on.length === 0 && <div className="guide-note bad">켜진 에이전트가 없어요. 하나 이상 켜 주세요.</div>}
            <div className="hint">로그인하지 않은 에이전트를 켜 두면 대화 중에 오류가 나요. 안 쓸 에이전트는 꺼 두세요.</div>
          </div>
        )}

        {step === 'git' && (
          <div className="guide-body">
            {pic('git')}
            <h2>커밋에 남길 이름</h2>
            <p>변경 탭에서 직접 커밋할 때 작성자로 남는 이름과 이메일이에요. 에이전트 로그인 계정과는 따로예요. 직접 커밋하지 않을 거면 건너뛰어도 돼요.</p>
            {git === undefined && <div className="hint">확인하는 중…</div>}
            {git === null && <div className="guide-note bad">git을 찾지 못했어요. 위쪽 🩺 환경 점검을 열어 확인해 주세요.</div>}
            {git && !gitEdit && (done.git ? (
              <div className="guide-done">
                ✓ {git.name} &lt;{git.email}&gt;
                <button className="btn small ghost" onClick={() => setGitEdit({ ...git })}>
                  바꾸기
                </button>
              </div>
            ) : (
              <button className="btn primary" onClick={() => setGitEdit({ ...git })}>
                이름과 이메일 정하기
              </button>
            ))}
            {gitEdit && (
              <div className="guide-form">
                <input className="inp" autoFocus placeholder="이름 (예: 홍길동)" value={gitEdit.name} onChange={(e) => setGitEdit({ ...gitEdit, name: e.target.value })} />
                <input className="inp" placeholder="이메일 (GitHub에 쓰는 주소)" value={gitEdit.email} onChange={(e) => setGitEdit({ ...gitEdit, email: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void saveGit()} />
                <button className="btn primary" disabled={!gitEdit.name.trim() || !gitEdit.email.trim()} onClick={() => void saveGit()}>
                  저장
                </button>
              </div>
            )}
          </div>
        )}

        {step === 'done' && (
          <div className="guide-body">
            <Mascot pose="star" size={140} />
            <h2>준비 끝! 이제 말을 걸어 보세요</h2>
            <p>아래 대화창에 하고 싶은 일을 적으면 돼요. 대화 방식은 위쪽에서 언제든 바꿀 수 있어요{room ? '. 여기서 골라도 돼요.' : '.'}</p>
            <div className="guide-modes">
              {MODES.map((m) => (
                <button key={m.id} className={`guide-mode ${room?.settings.mode === m.id ? 'on' : ''}`} disabled={!room} onClick={() => void act('room.settings', { patch: { mode: m.id } })}>
                  <b>{m.label}</b>
                  <span>{m.text}</span>
                </button>
              ))}
            </div>
            <div className="hint">이 안내는 위쪽 「안내」 버튼으로 다시 볼 수 있어요.</div>
          </div>
        )}

        <div className="modal-foot">
          {i === 0 ? (
            <button className="btn ghost" onClick={onClose}>
              나중에 하기
            </button>
          ) : (
            <button className="btn" onClick={() => go(i - 1)}>
              이전
            </button>
          )}
          <div className="spacer" />
          {step === 'done' ? (
            <button className="btn primary" onClick={onClose}>
              대화 시작하기
            </button>
          ) : (
            <button className={`btn ${i === 0 || done[step] ? 'primary' : ''}`} onClick={() => go(i + 1)}>
              {i === 0 ? '안내 시작' : done[step] ? '다음' : '건너뛰기'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
