import { useEffect, useRef, useState } from 'react';
import type { TaskInfo } from '../core/types';
import { FileEditor } from './FileEditor';
import { Preview } from './Preview';
import { TerminalPanel } from './Terminal';
import type { GitStatus } from '../server/gitops';
import { bumpGit, DiffView, leaderOf, timeText, useApp, useGitVersion, type RightTab } from './util';

const TABS: { id: RightTab; label: string }[] = [
  { id: 'diff', label: '변경' },
  { id: 'tasks', label: '작업' },
  { id: 'file', label: '파일' },
  { id: 'preview', label: '미리보기' },
  { id: 'term', label: '터미널' },
  { id: 'logs', label: '로그' },
];

export function RightPanel({ tab, setTab, fileRel }: { tab: RightTab; setTab: (t: RightTab) => void; fileRel: string | null }) {
  const { state } = useApp();
  const running = state.room?.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length ?? 0;
  // The preview stays loaded behind other tabs once opened, so the page keeps its state; a new project starts over.
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  useEffect(() => {
    if (tab === 'preview' && state.room) setPreviewFor(state.room.projectDir);
  }, [tab, state.room?.projectDir]);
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
      <div className={`tab-body ${tab === 'preview' || tab === 'term' ? 'flush' : ''}`}>
        {state.room && previewFor === state.room.projectDir && <Preview key={previewFor} hidden={tab !== 'preview'} />}
        {tab === 'preview' && state.room ? null : !state.room && tab !== 'logs' ? (
          <div className="hint">프로젝트를 열면 보여요.</div>
        ) : tab === 'diff' ? (
          <WorkingDiff />
        ) : tab === 'tasks' ? (
          <Tasks />
        ) : tab === 'file' ? (
          <FileEditor rel={fileRel} />
        ) : tab === 'term' ? (
          <TerminalPanel fallback={<div style={{ padding: '10px 12px', overflow: 'auto' }}><Terminal /></div>} />
        ) : (
          <Logs />
        )}
      </div>
    </aside>
  );
}

const XY_LABEL = (xy: string) => (xy === '??' ? '새 파일' : xy.includes('D') ? '삭제' : xy.includes('R') ? '이름 바뀜' : xy.includes('A') ? '추가' : '수정');

/** Commit the chosen files, make a branch, push, open a pull request. */
function GitFlow({ onDone }: { onDone: () => void }) {
  const { state, act, toast, promptText, confirm } = useApp();
  const room = state.room!;
  const enabled = (state.config?.profiles ?? []).filter((p) => p.enabled);
  const gv = useGitVersion();
  const [st, setSt] = useState<GitStatus | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState('');
  const [drafter, setDrafter] = useState(() => leaderOf(state.config?.profiles ?? [], room.settings) ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const seen = useRef<Set<string>>(new Set());
  useEffect(() => {
    void act<GitStatus>('git.status').then((r) => {
      if (!r) return;
      setSt(r);
      // New files start checked; ones the user unchecked stay unchecked.
      setPicked((old) => {
        const next = new Set<string>();
        for (const f of r.files) if (old.has(f.path) || !seen.current.has(f.path)) next.add(f.path);
        for (const f of r.files) seen.current.add(f.path);
        return next;
      });
    });
  }, [gv, room.projectDir]);
  if (!st?.isRepo) return null;
  const turnBusy = !!room.activeAgentId || room.queue.length > 0;
  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await f();
    } finally {
      setBusy(null);
      bumpGit();
      onDone();
    }
  };
  const commit = () =>
    run('커밋', async () => {
      const r = await act<{ commit: string }>('git.commit', { message: msg, paths: [...picked] });
      if (r) {
        setMsg('');
        toast(`커밋했어요 (${r.commit})`, 'info');
      }
    });
  const draft = () =>
    run('초안', async () => {
      const r = await act<string>('git.draft', { agentId: drafter, paths: [...picked] });
      if (r) setMsg(r);
    });
  const branch = async () => {
    const name = await promptText({ title: '새 브랜치', body: '지금 상태 그대로 새 브랜치로 옮겨요. 바뀐 파일은 그대로 남아요.', placeholder: 'feature/할-일', ok: '만들기' });
    if (name) await run('브랜치', async () => (await act('git.branch', { name })) !== undefined && toast(`브랜치 ${name}로 옮겼어요`, 'info'));
  };
  const doPush = () => run('push', async () => (await act('git.push')) !== undefined && toast('올렸어요', 'info'));
  const pr = async () => {
    if (st.branch === 'main' || st.branch === 'master') {
      if (!(await confirm({ title: 'PR 만들기', body: `지금 브랜치가 ${st.branch}예요. 보통은 새 브랜치를 만들어 커밋한 뒤에 PR을 만들어요. 그래도 만들어 볼까요?`, ok: '만들기' }))) return;
    }
    await run('PR', async () => {
      const url = await act<string>('git.pr', {});
      if (url) {
        toast('PR을 만들었어요', 'info');
        if (/^https:\/\//.test(url)) window.open(url, '_blank', 'noopener');
      }
    });
  };
  const all = st.files.length > 0 && st.files.every((f) => picked.has(f.path));
  return (
    <div className="gitflow">
      <div className="git-head">
        <span className="branch" title={st.upstream ? `원격: ${st.upstream}` : '원격 브랜치 없음'}>
          ⎇ {st.detached ? '(브랜치 아님)' : st.branch}
          {st.ahead > 0 && <span className="ab"> ↑{st.ahead}</span>}
          {st.behind > 0 && <span className="ab"> ↓{st.behind}</span>}
        </span>
        <div className="spacer" />
        <button className="btn small" disabled={!!busy || turnBusy} onClick={branch} title="새 브랜치를 만들어 옮겨요">
          ＋ 브랜치
        </button>
        <button className="btn small" disabled={!!busy || turnBusy || !st.hasRemote || st.unborn} onClick={doPush} title={st.hasRemote ? '지금 브랜치를 원격에 올려요 (강제 push는 안 해요)' : '원격 저장소가 없어요'}>
          {busy === 'push' ? '올리는 중…' : '⇡ Push'}
        </button>
        <button className="btn small" disabled={!!busy || !st.upstream} onClick={pr} title="GitHub CLI(gh)로 이 브랜치의 PR을 만들어요">
          {busy === 'PR' ? '만드는 중…' : 'PR 만들기'}
        </button>
      </div>
      {st.operation && <div className="note">진행 중인 git 작업({st.operation})이 있어서 커밋할 수 없어요.</div>}
      {st.files.length > 0 && (
        <>
          <div className="git-files">
            <label className="check all">
              <input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(st.files.map((f) => f.path)))} />
              바뀐 파일 {st.files.length}개 ({picked.size}개 선택)
            </label>
            {st.files.map((f) => (
              <label key={f.path} className="check gf" title={f.from ? `${f.from} → ${f.path}` : f.path}>
                <input
                  type="checkbox"
                  checked={picked.has(f.path)}
                  onChange={() =>
                    setPicked((o) => {
                      const n = new Set(o);
                      if (n.has(f.path)) n.delete(f.path);
                      else n.add(f.path);
                      return n;
                    })
                  }
                />
                <span className={`xy ${f.xy === '??' ? 'new' : ''}`}>{XY_LABEL(f.xy)}</span>
                <span className="p">{f.path}</span>
              </label>
            ))}
          </div>
          <textarea className="inp commit-msg" placeholder="커밋 메시지" value={msg} onChange={(e) => setMsg(e.target.value)} rows={3} />
          <div className="row" style={{ gap: 6 }}>
            <select className="sel" value={drafter} onChange={(e) => setDrafter(e.target.value)} title="커밋 메시지 초안을 쓸 에이전트">
              {enabled.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button className="btn small" disabled={!!busy || turnBusy || !picked.size || !drafter} onClick={draft} title="고른 파일의 diff를 보고 에이전트가 메시지 초안을 써요. 파일은 고치지 않아요.">
              {busy === '초안' ? '쓰는 중…' : '✎ 초안'}
            </button>
            <div className="spacer" />
            <button className="btn small primary" disabled={!!busy || turnBusy || !picked.size || !msg.trim() || !!st.operation} onClick={commit}>
              {busy === '커밋' ? '커밋하는 중…' : `커밋 (${picked.size})`}
            </button>
          </div>
        </>
      )}
    </div>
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
    if (lastActive.current && !state.room?.activeAgentId) {
      void load();
      bumpGit();
    }
    lastActive.current = state.room?.activeAgentId;
  }, [state.room?.activeAgentId]);
  if (!data) return <div className="hint">불러오는 중…</div>;
  if (!data.isRepo) return <div className="hint">git 저장소가 아니라서 변경 내역을 보여 줄 수 없어요. 프로젝트 폴더에서 git init을 해 주세요.</div>;
  return (
    <>
      <GitFlow onDone={load} />
      <div className="tab-tools">
        <button
          className="btn small"
          onClick={() => {
            void load();
            bumpGit();
          }}
        >
          ↻ 새로고침
        </button>
        <span className="hint">커밋 안 된 변경 (git diff HEAD)</span>
      </div>
      <DiffView diff={data.diff} />
    </>
  );
}

const ST_LABEL: Record<string, string> = { queued: '대기', running: '진행 중', done: '완료', failed: '실패', cancelled: '중단', merged: '병합됨', discarded: '폐기됨' };

function Tasks() {
  const { state, act, toast, confirm } = useApp();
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
    if (!(await confirm({ title: '작업 병합', body: `작업 #${t.id}의 브랜치를 현재 브랜치에 병합할까요?`, ok: '병합' }))) return;
    const ok = await act('task.merge', { id: t.id });
    if (ok !== undefined) toast(`작업 #${t.id}을 병합했어요`, 'info');
  };

  return (
    <>
      {!room.isGitRepo && <div className="note" style={{ marginBottom: 10 }}>병렬 작업은 git 저장소에서만 돼요. 프로젝트 폴더에서 git init 후 첫 커밋을 만들어 주세요.</div>}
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
        <textarea className="inp" style={{ width: '100%', minHeight: 60 }} placeholder="할 일을 적으세요. 에이전트가 별도 worktree에서 작업해요." value={desc} onChange={(e) => setDesc(e.target.value)} />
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
                onClick={async () => {
                  if (await confirm({ title: '작업 폐기', body: `작업 #${t.id}의 worktree와 브랜치를 지울까요? 되돌릴 수 없어요.`, ok: '폐기', danger: true })) act('task.discard', { id: t.id });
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
        대화형 입력은 안 돼요. 결과만 보여 주는 실행창이에요.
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
