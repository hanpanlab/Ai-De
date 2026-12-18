import { useEffect, useRef, useState } from 'react';
import type { TaskInfo } from '../core/types';
import { DiffView, timeText, useApp, type RightTab } from './util';

const TABS: { id: RightTab; label: string }[] = [
  { id: 'diff', label: '변경' },
  { id: 'tasks', label: '작업' },
  { id: 'file', label: '파일' },
  { id: 'term', label: '명령' },
  { id: 'logs', label: '로그' },
];

export function RightPanel({ tab, setTab, fileRel }: { tab: RightTab; setTab: (t: RightTab) => void; fileRel: string | null }) {
  const { state } = useApp();
  const running = state.room?.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length ?? 0;
  return (
    <aside className="right">
      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
            {t.label}
            {t.id === 'tasks' && running > 0 ? ` (${running})` : ''}
          </button>
        ))}
      </div>
      <div className="tab-body">
        {!state.room && tab !== 'logs' ? (
          <div className="hint">프로젝트를 열면 보여.</div>
        ) : tab === 'diff' ? (
          <WorkingDiff />
        ) : tab === 'tasks' ? (
          <Tasks />
        ) : tab === 'file' ? (
          <FilePreview rel={fileRel} />
        ) : tab === 'term' ? (
          <Terminal />
        ) : (
          <Logs />
        )}
      </div>
    </aside>
  );
}

function WorkingDiff() {
  const { state, act } = useApp();
  const [data, setData] = useState<{ diff: string; status: string; isRepo: boolean } | null>(null);
  const load = () => act<{ diff: string; status: string; isRepo: boolean }>('git.diff').then((r) => r && setData(r));
  const lastActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    void load();
  }, [state.room?.projectDir]);
  // Refresh when an agent finishes a turn.
  useEffect(() => {
    if (lastActive.current && !state.room?.activeAgentId) void load();
    lastActive.current = state.room?.activeAgentId;
  }, [state.room?.activeAgentId]);
  if (!data) return <div className="hint">불러오는 중…</div>;
  if (!data.isRepo) return <div className="hint">git 저장소가 아니라서 변경 내역을 보여 줄 수 없어. 프로젝트 폴더에서 git init을 해 줘.</div>;
  return (
    <>
      <div className="tab-tools">
        <button className="btn small" onClick={load}>
          ↻ 새로고침
        </button>
        <span className="hint">커밋 안 된 변경 (git diff HEAD)</span>
      </div>
      {data.status && <div className="status-list">{data.status}</div>}
      <DiffView diff={data.diff} />
    </>
  );
}

const ST_LABEL: Record<string, string> = { queued: '대기', running: '진행 중', done: '완료', failed: '실패', cancelled: '중단', merged: '병합됨', discarded: '폐기됨' };

function Tasks() {
  const { state, act, toast } = useApp();
  const room = state.room!;
  const enabled = (state.config?.profiles ?? []).filter((p) => p.enabled);
  const [agentId, setAgentId] = useState(enabled[0]?.id ?? '');
  const [desc, setDesc] = useState('');
  const [diffOf, setDiffOf] = useState<{ id: string; diff: string } | null>(null);

  const showDiff = async (t: TaskInfo) => {
    const r = await act<{ diff: string }>('task.diff', { id: t.id });
    if (r) setDiffOf({ id: t.id, diff: r.diff });
  };
  const merge = async (t: TaskInfo) => {
    if (!confirm(`작업 #${t.id}의 브랜치를 현재 브랜치에 병합할까?`)) return;
    const ok = await act('task.merge', { id: t.id });
    if (ok !== undefined) toast(`작업 #${t.id}을 병합했어`, 'info');
  };

  return (
    <>
      {!room.isGitRepo && <div className="note" style={{ marginBottom: 10 }}>병렬 작업은 git 저장소에서만 돼. 프로젝트 폴더에서 git init 후 첫 커밋을 만들어 줘.</div>}
      <div className="task">
        <div className="row" style={{ marginBottom: 6 }}>
          <span className="hint">새 작업</span>
          <select className="sel" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            {enabled.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <textarea className="inp" style={{ width: '100%', minHeight: 60 }} placeholder="할 일을 적어. 에이전트가 별도 worktree에서 작업해." value={desc} onChange={(e) => setDesc(e.target.value)} />
        <div className="t-actions">
          <button
            className="btn primary small"
            disabled={!desc.trim() || !agentId || !room.isGitRepo}
            onClick={async () => {
              await act('task.create', { agentId, description: desc.trim() });
              setDesc('');
            }}
          >
            작업 맡기기
          </button>
        </div>
      </div>
      {[...room.tasks].reverse().map((t) => (
        <div key={t.id} className="task">
          <div className="t-head">
            <span className={`st ${t.status}`}>{ST_LABEL[t.status]}</span>
            <span className="t-title" title={t.description}>
              #{t.id} @{t.agentId} · {t.title}
            </span>
            <span className="hint">{timeText(t.createdAt)}</span>
          </div>
          <div className="hint">브랜치 {t.branch}</div>
          {t.diffStat && <pre>{t.diffStat}</pre>}
          {t.error && <pre style={{ color: 'var(--err)' }}>{t.error}</pre>}
          <div className="t-actions">
            {(t.status === 'running' || t.status === 'done' || t.status === 'cancelled' || t.status === 'failed') && (
              <button className="btn small" onClick={() => showDiff(t)}>
                diff 보기
              </button>
            )}
            {t.status === 'done' && (
              <button className="btn small primary" onClick={() => merge(t)}>
                병합
              </button>
            )}
            {(t.status === 'running' || t.status === 'queued') && (
              <button className="btn small danger" onClick={() => act('task.cancel', { id: t.id })}>
                중단
              </button>
            )}
            {t.status !== 'merged' && t.status !== 'discarded' && (
              <button
                className="btn small ghost"
                onClick={() => {
                  if (confirm(`작업 #${t.id}의 worktree와 브랜치를 지울까?`)) act('task.discard', { id: t.id });
                }}
              >
                폐기
              </button>
            )}
          </div>
          {diffOf?.id === t.id && (
            <div style={{ marginTop: 8 }}>
              <DiffView diff={diffOf.diff} />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

function FilePreview({ rel }: { rel: string | null }) {
  const { act, toast } = useApp();
  const [data, setData] = useState<{ text: string; truncated: boolean; binary: boolean; size: number } | null>(null);
  useEffect(() => {
    setData(null);
    if (rel) act<any>('fs.read', { rel }).then((r) => r && setData(r));
  }, [rel]);
  if (!rel) return <div className="hint">왼쪽 파일 트리에서 파일을 골라.</div>;
  return (
    <>
      <div className="tab-tools">
        <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }} title={rel}>
          {rel}
        </b>
        <button
          className="btn small"
          onClick={async () => {
            const opened = await act<boolean>('fs.openInCode', { rel });
            if (opened === false) toast('VS Code(code 명령)를 못 찾아서 탐색기로 열었어', 'info');
          }}
        >
          VS Code로 열기
        </button>
        <button className="btn small ghost" onClick={() => act('fs.reveal', { rel })}>
          탐색기
        </button>
      </div>
      {!data ? (
        <div className="hint">불러오는 중…</div>
      ) : data.binary ? (
        <div className="hint">바이너리 파일이야 ({data.size.toLocaleString()} 바이트).</div>
      ) : (
        <>
          <div className="file-view">{data.text}</div>
          {data.truncated && <div className="hint">앞 200KB만 보여 줘.</div>}
        </>
      )}
    </>
  );
}

function Terminal() {
  const { state, act, dispatch } = useApp();
  const [cmd, setCmd] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [hIdx, setHIdx] = useState(-1);
  const run = async () => {
    const c = cmd.trim();
    if (!c) return;
    setHistory((h) => [c, ...h.filter((x) => x !== c)].slice(0, 50));
    setHIdx(-1);
    setCmd('');
    const r = await act<{ id: string }>('term.run', { command: c });
    if (r) dispatch({ type: 'term-start', id: r.id, command: c });
  };
  return (
    <>
      <div className="tab-tools" style={{ flexWrap: 'nowrap' }}>
        <input
          className="inp"
          style={{ flex: 1, fontFamily: 'var(--mono)' }}
          placeholder="PowerShell 명령 (프로젝트 폴더에서 실행)"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') void run();
            if (e.key === 'ArrowUp' && history.length) {
              const i = Math.min(history.length - 1, hIdx + 1);
              setHIdx(i);
              setCmd(history[i]);
            }
            if (e.key === 'ArrowDown') {
              const i = hIdx - 1;
              setHIdx(i);
              setCmd(i >= 0 ? history[i] : '');
            }
          }}
        />
        <button className="btn small" onClick={run}>
          실행
        </button>
      </div>
      <div className="hint" style={{ marginBottom: 8 }}>
        대화형 입력은 안 돼. 결과만 보여 주는 실행창이야.
      </div>
      {[...state.terms].reverse().map((t) => (
        <div key={t.id}>
          <div className="term-cmd">
            <span>&gt; {t.command}</span>
            {t.done ? (
              <span className="hint">종료 코드 {t.code ?? '?'}</span>
            ) : (
              <button className="btn small danger" onClick={() => act('term.kill', { id: t.id })}>
                중지
              </button>
            )}
          </div>
          <div className="term-out">{t.output || (t.done ? '(출력 없음)' : '…')}</div>
        </div>
      ))}
    </>
  );
}

function Logs() {
  const { state, act } = useApp();
  const profiles = state.config?.profiles ?? [];
  const [agentId, setAgentId] = useState(profiles[0]?.id ?? '');
  const [initial, setInitial] = useState<string[]>([]);
  useEffect(() => {
    if (agentId) act<string[]>('agents.logs', { agentId }).then((r) => setInitial(r ?? []));
  }, [agentId]);
  const live = state.logs[agentId] ?? [];
  const lines = live.length ? live : initial;
  return (
    <>
      <div className="tab-tools">
        <select className="sel" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="hint">에이전트 프로세스 로그 (문제 진단용)</span>
      </div>
      <div className="log-view">{lines.length ? lines.join('\n') : '로그 없음'}</div>
    </>
  );
}
