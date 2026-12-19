// Environment check: runs when the button is pressed (git, gh, Node.js, the app window, terminal, PowerShell, the data
// folder, the project's git, and each switched-on agent started up to its session, without a prompt).
import { useEffect, useRef, useState } from 'react';
import type { AgentProfile } from '../core/types';
import type { EnvItem, EnvStatus } from '../server/envcheck';
import { call } from './api';
import { useApp, useEscClose } from './util';

const GROUPS: { id: EnvItem['group'] | 'agents'; label: string }[] = [
  { id: 'tools', label: '도구' },
  { id: 'agents', label: '에이전트' },
  { id: 'app', label: '앱' },
  { id: 'project', label: '프로젝트' },
];
const MARK: Record<EnvStatus | 'run', string> = {
  ok: '✓',
  warn: '!',
  err: '✕',
  info: '·',
  run: '…',
};

interface Row {
  id: string;
  label: string;
  status: EnvStatus | 'run';
  detail: string;
  fix?: EnvItem['fix'] | 'agent';
  agentId?: string;
}

function GitIdentity({ done }: { done: () => void }) {
  const { act, toast } = useApp();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  return (
    <div className="env-fix">
      <input className="inp" placeholder="이름 (예: 홍길동)" value={name} onChange={(e) => setName(e.target.value)} />
      <input className="inp" placeholder="이메일 (GitHub에 쓰는 주소)" value={email} onChange={(e) => setEmail(e.target.value)} />
      <button
        className="btn small primary"
        disabled={!name.trim() || !email.trim()}
        onClick={async () => {
          if ((await act('env.gitIdentity', { name, email })) === undefined) return;
          toast('git 사용자 이름과 이메일을 저장했어요 (git config --global)', 'info');
          done();
        }}
      >
        저장
      </button>
    </div>
  );
}

export function EnvPanel({ onClose }: { onClose: () => void }) {
  const { state, act, toast, confirm, showTab, openAgent } = useApp();
  const back = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<EnvItem[] | null>(null);
  const [agents, setAgents] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [at, setAt] = useState<number | undefined>();
  const [identity, setIdentity] = useState(false);
  const run = useRef(0);
  const room = state.room;
  useEscClose(back, onClose);
  // Agents still starting when the window closes are stopped.
  const pending = useRef(new Set<string>());
  useEffect(() => () => pending.current.forEach((checkId) => void call('agents.checkCancel', { checkId }).catch(() => undefined)), []);

  const start = async () => {
    const n = ++run.current;
    // A check run again (after a fix) stops the agents the last run is still starting, rather than starting more.
    for (const checkId of pending.current) void call('agents.checkCancel', { checkId }).catch(() => undefined);
    pending.current.clear();
    setRunning(true);
    setIdentity(false);
    const on = (state.config?.profiles ?? []).filter((p) => p.enabled);
    setAgents(
      on.length
        ? on.map((p) => ({
            id: `agent:${p.id}`,
            label: p.name,
            status: 'run',
            detail: '시작해 보는 중… (프롬프트는 보내지 않아요)',
            agentId: p.id,
          }))
        : [
            {
              id: 'agents',
              label: '켜진 에이전트',
              status: 'warn',
              detail: '켜진 에이전트가 없어요. 왼쪽 에이전트 목록에서 켜 주세요.',
            },
          ],
    );
    const checkOne = async (p: AgentProfile) => {
      let row: Row;
      const checkId = `env-${p.id}-${n}`;
      pending.current.add(checkId);
      try {
        const r = await call<{ agent: string; ms: number; models: unknown[] }>('agents.check', { profile: p, checkId });
        row = {
          id: `agent:${p.id}`,
          label: p.name,
          status: 'ok',
          detail: `${r.agent} · ${(r.ms / 1000).toFixed(1)}초${r.models.length ? ` · 모델 ${r.models.length}개` : ''}`,
          agentId: p.id,
        };
      } catch (e: any) {
        row = {
          id: `agent:${p.id}`,
          label: p.name,
          status: 'err',
          detail: String(e?.message ?? e),
          fix: 'agent',
          agentId: p.id,
        };
      } finally {
        pending.current.delete(checkId);
      }
      if (run.current === n) setAgents((a) => a.map((x) => (x.id === row.id ? row : x)));
    };
    const tools = act<EnvItem[]>('env.check', {
      inAppWindow: !!(window as any).chrome?.webview,
    }).then((r) => {
      if (run.current === n) setItems(r ?? []);
    });
    await Promise.all([tools, ...on.map(checkOne)]);
    if (run.current === n) {
      setRunning(false);
      setAt(Date.now());
    }
  };

  const gitInit = async () => {
    const ok = await confirm({
      title: 'git 저장소와 첫 커밋',
      body: `${room?.projectDir}\n\n이 폴더를 git 저장소로 만들고(이미 저장소면 그대로 써요), 지금 있는 파일을 모두 첫 커밋으로 담아요. .gitignore에 적힌 건 빠져요. node_modules, .env, 키 파일, 폴더 밖을 가리키는 링크가 들어갈 것 같으면 커밋하지 않고 알려 드려요.`,
      ok: '만들기',
    });
    if (!ok) return;
    const r = await act<{
      initialized: boolean;
      committed: boolean;
      files: number;
      risky: string[];
    }>('env.gitInit');
    if (!r) return;
    if (r.committed) toast(`${r.initialized ? '저장소를 만들고 ' : ''}파일 ${r.files}개로 첫 커밋을 했어요`, 'info');
    else if (r.risky.length)
      toast(
        `${r.initialized ? '저장소는 만들었지만 ' : ''}첫 커밋은 하지 않았어요. 이것들이 들어갈 뻔했어요: ${r.risky.join(', ')}\n.gitignore에 넣은 뒤 다시 눌러 주세요. 커밋해도 되는 파일이면 터미널에서 직접 커밋해 주세요.`,
      );
    else toast(r.initialized ? '저장소를 만들었어요. 담을 파일이 없어서 커밋은 하지 않았어요.' : '담을 파일이 없어요', 'info');
    void start();
  };

  const ghLogin = async () => {
    if ((await act('env.ghLogin')) === undefined) return;
    onClose();
    showTab('term');
    toast('터미널에서 gh auth login 안내를 따라 주세요. 끝나면 환경 점검을 다시 눌러 주세요.', 'info');
  };

  const rows = (g: (typeof GROUPS)[number]['id']): Row[] => (g === 'agents' ? agents : (items ?? []).filter((x) => x.group === g));
  const counts = [...(items ?? []), ...agents].reduce((c, x) => ((c[x.status] = (c[x.status] ?? 0) + 1), c), {} as Record<string, number>);

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide env">
        <h2>환경 점검</h2>
        <div className="hint" style={{ marginBottom: 10 }}>
          이 컴퓨터에서 앱이 쓰는 도구와 설정을 확인해요: git, GitHub CLI, Node.js, 켜진 에이전트(시작만 해 보고 프롬프트는 보내지 않아요), 앱 창, 터미널, 작업
          명령, 데이터 폴더
          {room ? ', 이 프로젝트의 git 상태' : ''}. 바꾸는 건 아래 버튼을 눌렀을 때만이에요.
        </div>
        <div className="env-body">
          {!items && !running ? (
            <div className="note">「점검 시작」을 누르면 확인해요. 에이전트를 띄워 보느라 몇십 초 걸릴 수 있어요.</div>
          ) : (
            GROUPS.filter((g) => g.id !== 'project' || room).map((g) => (
              <div key={g.id} className="env-group">
                <div className="env-head">{g.label}</div>
                {g.id !== 'agents' && !items && <div className="env-row run">… 확인하는 중</div>}
                {rows(g.id).map((x) => (
                  <div key={x.id} className={`env-row ${x.status}`}>
                    <span className="env-mark">{MARK[x.status]}</span>
                    <span className="env-label">{x.label}</span>
                    <span className="env-detail">{x.detail}</span>
                    <span className="env-act">
                      {x.fix === 'git-identity' && !identity && (
                        <button className="btn small" onClick={() => setIdentity(true)}>
                          이름·이메일 입력
                        </button>
                      )}
                      {x.fix === 'gh-login' && room && (
                        <button className="btn small" onClick={ghLogin} title="프로젝트 터미널에서 gh auth login을 실행해요">
                          터미널에서 로그인
                        </button>
                      )}
                      {x.fix === 'git-init' && room && (
                        <button className="btn small" disabled={running} onClick={gitInit}>
                          저장소·첫 커밋 만들기
                        </button>
                      )}
                      {x.fix === 'agent' && x.agentId && (
                        <button
                          className="btn small"
                          onClick={() => {
                            onClose();
                            openAgent(x.agentId!);
                          }}
                        >
                          에이전트 설정
                        </button>
                      )}
                    </span>
                    {x.fix === 'git-identity' && identity && <GitIdentity done={() => void start()} />}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="modal-foot">
          {at && !running && (
            <span className="hint">
              {new Date(at).toLocaleTimeString()} 점검 · 문제 {counts.err ?? 0}개 · 확인 필요 {counts.warn ?? 0}개
            </span>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose}>
            닫기
          </button>
          <button className="btn primary" disabled={running} onClick={start}>
            {running ? '점검하는 중…' : items ? '다시 점검' : '점검 시작'}
          </button>
        </div>
      </div>
    </div>
  );
}
