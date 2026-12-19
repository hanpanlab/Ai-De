// The tasks tab: parallel tasks in their own git worktrees, and the per-project commands that prepare, check and follow them.
import { useEffect, useState } from 'react';
import type { TaskHooks, TaskInfo, TaskStage } from '../core/types';
import { DiffView, timeText, useApp } from './util';

const ST_LABEL: Record<string, string> = { queued: '대기', running: '진행 중', done: '완료', failed: '실패', cancelled: '중단', merged: '병합됨', discarded: '폐기됨' };
const STAGE_LABEL: Record<TaskStage, string> = { setup: '작업 준비 중', check: '확인 중', merge: '병합 중', postMerge: '병합 후 명령 중' };
const NO_HOOKS: TaskHooks = { copy: [], setup: '', check: '', postMerge: '', dev: '' };

type Draft = { copy: string; setup: string; check: string; postMerge: string; dev: string };
const toDraft = (h: TaskHooks): Draft => ({ copy: h.copy.join('\n'), setup: h.setup, check: h.check, postMerge: h.postMerge, dev: h.dev });
const short = (s: string) => (s.split('\n').filter(Boolean).length > 1 ? `${s.split('\n')[0]} …` : s);

/** Per-project commands for task folders; kept in the app's data for this project, never in the repository. */
function HookSettings() {
  const { state, act, toast } = useApp();
  const hooks = state.room!.settings.hooks ?? NO_HOOKS;
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<Draft>(() => toDraft(hooks));
  useEffect(() => {
    if (!open) setD(toDraft(hooks));
  }, [open, hooks]);
  const changed = JSON.stringify(d) !== JSON.stringify(toDraft(hooks));
  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => setD({ ...d, [k]: e.target.value });
  const parts = [
    hooks.copy.length ? `복사 ${hooks.copy.length}개` : '',
    hooks.setup ? `준비: ${short(hooks.setup)}` : '',
    hooks.check ? `확인: ${short(hooks.check)}` : '',
    hooks.postMerge ? `병합 후: ${short(hooks.postMerge)}` : '',
  ].filter(Boolean);

  const save = async () => {
    const r = await act('room.settings', { patch: { hooks: { ...d, copy: d.copy.split(/\r?\n/) } } });
    if (r !== undefined) {
      toast('작업 준비·병합 설정을 저장했어요', 'info');
      setOpen(false);
    }
  };

  return (
    <div className="task hooks">
      <div className="t-head" style={{ cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span className="t-title">{open ? '▾' : '▸'} 작업 준비·병합 설정</span>
        {!open && <span className="hint hooks-sum">{parts.length ? parts.join(' · ') : '설정 없음'}</span>}
      </div>
      {open && (
        <div className="hooks-form">
          <label>
            새 작업 폴더에 복사할 파일 <span className="hint">한 줄에 하나, 프로젝트 기준 경로 (* 와 ? 는 마지막 이름에만)</span>
            <textarea className="inp mono" rows={3} placeholder={'.env\n.env.local\nconfig/*.local.json'} value={d.copy} onChange={set('copy')} />
          </label>
          <label>
            작업 준비 명령 <span className="hint">새 작업 폴더에서, 에이전트가 시작하기 전에</span>
            <textarea className="inp mono" rows={2} placeholder="npm ci" value={d.setup} onChange={set('setup')} />
          </label>
          <label>
            병합 전 확인 명령 <span className="hint">작업 폴더에서 병합 직전에. 실패하면 병합하지 않아요</span>
            <textarea className="inp mono" rows={2} placeholder="npm test" value={d.check} onChange={set('check')} />
          </label>
          <label>
            병합 후 명령 <span className="hint">프로젝트 폴더에서 병합한 뒤에</span>
            <textarea className="inp mono" rows={2} placeholder="npm install" value={d.postMerge} onChange={set('postMerge')} />
          </label>
          <div className="hint">
            명령은 Windows PowerShell로 한 줄씩 차례로 실행하고, 실패한 줄(종료 코드가 0이 아니거나 오류가 난 명령)에서 멈춰요. 입력을 기다리는 명령은 쓸 수 없어요. 환경 변수 AGENTIDE_PROJECT, AGENTIDE_TASK_DIR,
            AGENTIDE_TASK_BRANCH, AGENTIDE_TASK_ID를 쓸 수 있어요. 복사하거나 준비 명령이 만든 파일은 에이전트가 고치지 않는 한 작업 커밋에 들어가지 않아요. 이 설정은 이 컴퓨터의 앱 데이터에만 저장돼요.
          </div>
          <div className="t-actions">
            <button className="btn small primary" disabled={!changed} onClick={save}>
              저장
            </button>
            <button className="btn small ghost" onClick={() => setOpen(false)}>
              닫기
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function TaskCard({ t, diff, onDiff }: { t: TaskInfo; diff: string | null; onDiff: (t: TaskInfo) => void }) {
  const { state, act, toast, confirm } = useApp();
  const hooks = state.room!.settings.hooks ?? NO_HOOKS;

  const merge = async (skipCheck = false) => {
    const body = skipCheck
      ? `작업 #${t.id}을 병합 전 확인 없이 현재 브랜치에 병합할까요?`
      : `작업 #${t.id}의 브랜치를 현재 브랜치에 병합할까요?` + (hooks.check ? `\n병합 전에 작업 폴더에서 확인 명령(${short(hooks.check)})을 먼저 실행해요.` : '');
    if (!(await confirm({ title: '작업 병합', body, ok: skipCheck ? '확인 없이 병합' : '병합', danger: skipCheck }))) return;
    const ok = await act('task.merge', { id: t.id, skipCheck });
    if (ok !== undefined) toast(`작업 #${t.id}을 병합했어요`, 'info');
  };
  const busy = !!t.stage;
  const finished = t.status === 'done' || t.status === 'failed' || t.status === 'cancelled';

  return (
    <div className="task">
      <div className="t-head">
        <span className={`st ${t.status}`}>{ST_LABEL[t.status]}</span>
        {t.stage && <span className="st running">{STAGE_LABEL[t.stage]}</span>}
        <span className="t-title" title={t.description}>
          #{t.id} @{t.agentId} · {t.title}
        </span>
        <span className="hint">{timeText(t.createdAt)}</span>
      </div>
      <div className="hint">브랜치 {t.branch}</div>
      {t.diffStat && <pre>{t.diffStat}</pre>}
      {t.error && <pre style={{ color: 'var(--err)' }}>{t.error}</pre>}
      {t.check && t.status !== 'merged' && t.status !== 'discarded' && (
        <details className="t-check">
          <summary className={t.check.ok ? 'ok' : 'err'}>
            확인 {t.check.ok ? '통과' : '실패'} · {timeText(t.check.at)}
          </summary>
          <pre>{t.check.output || '(출력 없음)'}</pre>
        </details>
      )}
      <div className="t-actions">
        {(t.status === 'running' || finished) && (
          <button className="btn small" onClick={() => onDiff(t)}>
            diff 보기
          </button>
        )}
        {t.status === 'done' && (
          <button className="btn small primary" disabled={busy} onClick={() => merge()}>
            병합
          </button>
        )}
        {t.status === 'done' && hooks.check && t.check && !t.check.ok && (
          <button className="btn small ghost" disabled={busy} onClick={() => merge(true)}>
            확인 없이 병합
          </button>
        )}
        {finished && hooks.check && (
          <button className="btn small" disabled={busy} onClick={() => act('task.check', { id: t.id })} title={`작업 폴더에서 실행: ${hooks.check}`}>
            확인 실행
          </button>
        )}
        {(t.status === 'running' || t.status === 'queued') && (
          <button className="btn small danger" onClick={() => act('task.cancel', { id: t.id })}>
            중단
          </button>
        )}
        {t.stage && t.stage !== 'merge' && t.stage !== 'setup' && (
          <button className="btn small danger" onClick={() => act('task.cancel', { id: t.id })}>
            명령 중지
          </button>
        )}
        {t.status !== 'merged' && t.status !== 'discarded' && (
          <button
            className="btn small ghost"
            disabled={t.stage === 'merge' || t.stage === 'postMerge'}
            onClick={async () => {
              if (await confirm({ title: '작업 폐기', body: `작업 #${t.id}의 worktree와 브랜치를 지울까요? 되돌릴 수 없어요.`, ok: '폐기', danger: true })) act('task.discard', { id: t.id });
            }}
          >
            폐기
          </button>
        )}
      </div>
      {diff !== null && (
        <div style={{ marginTop: 8 }}>
          <DiffView diff={diff} />
        </div>
      )}
    </div>
  );
}

export function TasksPanel() {
  const { state, act } = useApp();
  const room = state.room!;
  const enabled = (state.config?.profiles ?? []).filter((p) => p.enabled);
  const [agentId, setAgentId] = useState(enabled[0]?.id ?? '');
  const [desc, setDesc] = useState('');
  const [diffOf, setDiffOf] = useState<{ id: string; diff: string } | null>(null);

  const showDiff = async (t: TaskInfo) => {
    if (diffOf?.id === t.id) return setDiffOf(null);
    const r = await act<{ diff: string }>('task.diff', { id: t.id });
    if (r) setDiffOf({ id: t.id, diff: r.diff });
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
      {room.isGitRepo && <HookSettings />}
      {[...room.tasks].reverse().map((t) => (
        <TaskCard key={t.id} t={t} diff={diffOf?.id === t.id ? diffOf.diff : null} onDiff={showDiff} />
      ))}
    </>
  );
}
