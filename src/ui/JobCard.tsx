// The card of a goal the leader split (「리더에게 맡기기」): the plan to say yes to, how the parts go, what to do about one that
// is stuck, and the last decision. One card, which changes in place; see src/core/jobs.ts for what happens behind it.
import { useEffect, useState, type ReactNode } from 'react';
import { jobParts, partGoing, partSays, plain, stillLetBe, stuckParts, testsPassed } from '../core/jobs';
import type { ChatMessage, Job, JobPart, TaskInfo } from '../core/types';
import { call } from './api';
import { Icon } from './icons';
import { nth, onlyReviews } from '../core/twins';
import { agentIcon, agentsIn, Avatar, DiffView, leaderOf, membersOf, object, offerDraft, profileOf, sendUiCommand, useApp, useDraft, useOneAtATime } from './util';

const COUNT = ['', '', '둘이', '셋이', '넷이', '다섯이', '여섯이'];

/** 8.4만, 21만: a count of tokens as it is said in Korean. */
const tokensText = (n: number): string => (n < 10_000 ? n.toLocaleString('ko-KR') : n < 99_500 ? `${Number((n / 10_000).toFixed(1))}만` : `${Math.round(n / 10_000).toLocaleString('ko-KR')}만`);

const timeSpent = (ms: number): string => {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))}초`;
  return min < 60 ? `${min}분` : `${Math.floor(min / 60)}시간 ${min % 60}분`;
};

/** Time and tokens so far; tokens only when the agents said how many. */
function Spent({ j }: { j: Job }) {
  const [, tick] = useState(0);
  const on = j.since !== undefined;
  const ms = j.ms + (on ? Math.max(0, Date.now() - j.since!) : 0);
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => tick((n) => n + 1), ms < 60_000 ? 1000 : 10_000);
    return () => window.clearInterval(t);
  }, [on, ms < 60_000]);
  return (
    <span className="r" title={j.tokens ? '걸린 시간과, AI들이 알려 준 사용량의 합이에요' : '걸린 시간이에요'}>
      {timeSpent(ms)}
      {!!j.tokens && ` · 토큰 ${tokensText(j.tokens)}`}
    </span>
  );
}

const STEPS = ['계획', '작업', '확인', '합치기'];

/** Where the job is: the parts being done, the whole being put together and checked, or the user's turn. */
function Steps({ j }: { j: Job }) {
  const at = j.state === 'merged' ? 4 : j.state === 'ready' ? 3 : j.whole ? 2 : 1;
  return (
    <div className="steps">
      {STEPS.map((s, i) => (
        <span key={s} className={i < at ? 'ok' : i === at ? 'on' : ''} aria-current={i === at ? 'step' : undefined}>
          {i > 0 && <i className="ln" />}
          {i < at ? <Icon name="check" size={13} /> : <i className={i === at ? 'dot' : 'hol'} />}
          {s}
        </span>
      ))}
    </div>
  );
}

function Row({ agentId, title, right, children, onClick, open }: { agentId: string; title: string; right?: ReactNode; children?: ReactNode; onClick?: () => void; open?: boolean }) {
  const { state } = useApp();
  const p = profileOf(state, agentId);
  const name = p?.name ?? agentId;
  return (
    <div className="it">
      <span title={name}>
        <Avatar name={name} color={p?.color ?? '#888'} icon={agentIcon(p)} n={nth(p)} size={22} />
      </span>
      <div>
        {onClick ? (
          <button type="button" className="it-open" aria-expanded={open} title={open ? '접기' : '고치기'} onClick={onClick}>
            {title}
          </button>
        ) : (
          <b>{title}</b>
        )}
        {children}
      </div>
      {right}
    </div>
  );
}

// ---------------------------------------------------------------- the plan

type Edit = { at: number; title: string; work: string; done: string; agentId: string };

function PlanCard({ j }: { j: Job }) {
  const { state, act, toast } = useApp();
  const profiles = agentsIn(state);
  const members = membersOf(profiles, state.room!.settings);
  const workers = members.filter((p) => !onlyReviews(state.room!.settings, p.id));
  const nameOf = (id: string) => profileOf(state, id)?.name ?? id;
  // What was changed and not started yet stays while the reader looks elsewhere.
  const [edited, setEdited] = useDraft<Edit[] | null>(`job:${j.id}:plan`, null);
  const items = edited ?? j.parts.map((p, at): Edit => ({ at, title: p.title, work: p.work, done: p.done, agentId: p.agentId }));
  const [open, setOpen] = useState<number | null>(null);
  const [commit, setCommit] = useState(false);
  const [check, setCheck] = useState(false);
  const offer = state.room!.settings.hooks?.check ? undefined : j.offer;
  const [busy, once] = useOneAtATime();
  const set = (at: number, patch: Partial<Edit>) => setEdited(items.map((x) => (x.at === at ? { ...x, ...patch } : x)));
  const who = new Set(items.map((x) => x.agentId)).size;
  const leader = leaderOf(profiles, state.room!.settings) ?? j.leaderId;
  const ready = items.length > 0 && items.every((x) => x.title.trim() && x.work.trim() && workers.some((p) => p.id === x.agentId));
  return (
    <div className="orc" tabIndex={-1}>
      <div className="top">
        계획 · 작업 {items.length}개<span className="r">작업을 누르면 고칠 수 있어요</span>
      </div>
      {items.map((x) => (
        <Row
          key={x.at}
          agentId={x.agentId}
          title={x.title || '(제목 없음)'}
          open={open === x.at}
          onClick={() => setOpen(open === x.at ? null : x.at)}
          right={
            <span className="who2">
              <select aria-label={`「${x.title}」 맡을 AI`} value={x.agentId} disabled={busy} onChange={(e) => set(x.at, { agentId: e.target.value })}>
                {!workers.some((p) => p.id === x.agentId) && <option value={x.agentId}>{nameOf(x.agentId)} (참가 안 함)</option>}
                {workers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <Icon name="chevronDown" size={12} />
            </span>
          }
        >
          {open === x.at ? (
            <div className="it-form">
              <label>
                제목
                <input className="inp" value={x.title} maxLength={80} onChange={(e) => set(x.at, { title: e.target.value })} />
              </label>
              <label>
                할 일
                <textarea className="inp" rows={5} value={x.work} onChange={(e) => set(x.at, { work: e.target.value })} />
              </label>
              <label>
                완료 기준
                <textarea className="inp" rows={2} value={x.done} onChange={(e) => set(x.at, { done: e.target.value })} />
              </label>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn small" onClick={() => setOpen(null)}>
                  접기
                </button>
                {items.length > 1 && (
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => {
                      setEdited(items.filter((y) => y !== x));
                      setOpen(null);
                    }}
                  >
                    이 작업 빼기
                  </button>
                )}
              </div>
            </div>
          ) : (
            x.done && <div className="d">완료 기준: {plain(x.done)}</div>
          )}
          {!!j.parts[x.at]?.files.length && <div className="f">{j.parts[x.at].files.join(' · ')}</div>}
        </Row>
      ))}
      <div className="say">
        {j.finish && <div>다 끝나면 리더가 할 일: {plain(j.finish)}</div>}
        <div>나눠서 하면 사용량을 더 써요.{members.length < 2 && ' 참가하는 AI가 하나뿐이라 리뷰는 건너뛰어요.'}</div>
        {j.dirty && (
          <label className="commit" title={j.dirty.names.join('\n')}>
            <input type="checkbox" checked={commit} disabled={busy} onChange={(e) => setCommit(e.target.checked)} />
            <span>
              커밋하지 않은 파일 {j.dirty.total}개를 먼저 커밋하기
              <small>
                커밋하지 않으면 작업에 들어가지 않아요: {j.dirty.names.slice(0, 4).join(', ')}
                {j.dirty.total > 4 && ` 외 ${j.dirty.total - 4}개`}
              </small>
            </span>
          </label>
        )}
        {offer && (
          <label className="commit">
            <input type="checkbox" checked={check} disabled={busy} onChange={(e) => setCheck(e.target.checked)} />
            <span>
              작업이 끝날 때마다 <code>{offer.check}</code>로 확인하기
              <small>
                {offer.setup && (
                  <>
                    새 작업 폴더에서 <code>{offer.setup}</code> 명령부터 실행해요.{' '}
                  </>
                )}
                작업 탭에 저장되고, 거기서 바꿀 수 있어요.
              </small>
            </span>
          </label>
        )}
        {j.note && <div className="warn">{j.note}</div>}
      </div>
      <div className="acts2">
        <button
          className="btn primary"
          disabled={busy || !ready}
          onClick={() =>
            once(async () => {
              if ((await act('job.start', { id: j.id, parts: edited ?? undefined, commit, check: check && !!offer })) === undefined) return;
              setEdited(null);
              if (commit && j.dirty) toast('먼저 커밋하고 시작했어요', 'info');
            })
          }
        >
          {busy ? '시작하는 중…' : items.length < 2 ? '맡기기' : `${COUNT[who] ? COUNT[who] + ' ' : ''}나눠서 하기`}
        </button>
        <button className="btn" disabled={busy} onClick={() => once(() => act('job.alone', { id: j.id }))}>
          {nameOf(leader)} 혼자 하기
        </button>
        <span className="sp" />
        <button className="btn ghost" disabled={busy} onClick={() => once(() => act('job.drop', { id: j.id }))}>
          취소
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- under way

/** A file of a task's folder as the project knows it; its bare name when it is somewhere else. */
function inFolder(file: string, folder: string): string {
  const [f, top] = [file, folder].map((x) => x.replace(/\\/g, '/').replace(/\/+$/, ''));
  if (f.toLowerCase().startsWith(top.toLowerCase() + '/')) return f.slice(top.length + 1);
  return /^([a-z]:|\/)/i.test(f) ? f.split('/').at(-1)! : f;
}

/** What the agent of a part does right now, from its latest step. */
function doing(messages: ChatMessage[], task: TaskInfo | undefined): string {
  const m = task && messages.findLast((x) => x.side && !x.review && x.taskId === task.id && x.streaming);
  if (!m) return '시작하고 있어요';
  const t = m.tools?.findLast((x) => !x.parentId);
  if (!t) return '무엇을 고칠지 보고 있어요';
  const file = t.edits?.at(-1)?.path ?? (t.kind === 'edit' ? t.brief : undefined);
  if (t.kind === 'edit' && file) return `${object(inFolder(file, task.worktree))} 고치고 있어요`;
  if (t.kind === 'execute') return t.status === 'completed' || t.status === 'failed' ? '명령 결과를 보고 있어요' : '명령을 실행하고 있어요';
  if (t.kind === 'read' || t.kind === 'search') return '파일을 살펴보고 있어요';
  return '일하고 있어요';
}

const Going = ({ children }: { children: string }) => (
  <span className="st">
    <i className="spin" />
    {children}
  </span>
);
const Ok = ({ children }: { children: string }) => (
  <span className="st ok">
    <Icon name="check" size={14} />
    {children}
  </span>
);

function PartRow({ j, p, limit }: { j: Job; p: JobPart; limit: number }) {
  const { state } = useApp();
  const room = state.room!;
  const name = (id: string | undefined) => profileOf(state, id ?? '')?.name ?? id ?? '';
  const t = room.tasks.find((x) => x.id === p.taskId);
  const whole = p === j.whole;
  const asks = !!t && room.permissions.some((x) => x.taskId === t.id);
  const says = partSays(room, j, p, limit);
  const right =
    says.tone === 'ok' ? (
      <Ok>{says.text}</Ok>
    ) : says.tone === 'on' ? (
      <Going>{says.text}</Going>
    ) : (
      <span className={`st ${says.tone}`}>
        {says.over && <Icon name="refresh" size={14} />}
        {says.text}
      </span>
    );
  const from = p.by === 'user' ? '나' : p.by === 'check' ? '확인 명령' : p.by === j.leaderId ? '리더' : name(p.by);
  // After the last decision only what came of it counts.
  if (j.state === 'ready' || j.state === 'merged') {
    const more = [p.tries > 0 && !whole && `${p.tries === 1 ? '한 번' : p.tries === 2 ? '두 번' : `${p.tries}번`} 다시 고쳤어요`, !p.reviewer && p.say, p.left && `리더가 그대로 두기로 한 지적: ${p.left.replace(/\n/g, ' ')}`].filter(Boolean).join('. ');
    return (
      <Row agentId={p.agentId} title={p.title} right={right}>
        <div className="d">{[p.result?.replace(/\.$/, ''), more].filter(Boolean).join('. ')}</div>
      </Row>
    );
  }
  let line = '';
  if (p.state === 'passed') {
    line = p.say ?? (p.reviewer ? `${name(p.reviewer)} 리뷰에서 문제가 없었어요` : '끝났어요');
  } else if (p.state === 'stuck') {
    line = p.say ?? '';
  } else if (j.state === 'stopped') {
    line = p.state === 'todo' ? '아직 시작하지 않았어요' : '하던 중에 멈췄어요';
  } else if (asks) {
    line = '아래 카드에서 허락을 기다리고 있어요';
  } else if (p.state === 'check') {
    line = '확인 명령을 실행하고 있어요';
  } else if (p.state === 'review' || p.state === 'judge') {
    line = p.state === 'review' ? `${name(p.reviewer)} 리뷰를 기다리고 있어요` : '리더가 리뷰를 보고 있어요';
  } else if (t?.status === 'queued' || p.state === 'todo') {
    line = p.say && p.by ? `${from}: ${p.say}` : '차례를 기다리고 있어요';
  } else if (p.by && p.say && (whole || p.by !== 'user')) {
    line = `${from}: ${p.say}`;
  } else {
    line = (!p.by && p.say) || (t?.stage === 'setup' ? '작업 폴더를 준비하고 있어요' : doing(room.messages, t));
  }
  return (
    <Row agentId={p.agentId} title={p.title} right={right}>
      <div className="d">{line}</div>
    </Row>
  );
}

function RunCard({ j }: { j: Job }) {
  const { state, act, showTab } = useApp();
  const limit = state.room!.settings.redoLimit ?? 2;
  const [busy, once] = useOneAtATime();
  const stopped = j.state === 'stopped';
  return (
    <div className="orc" tabIndex={-1}>
      <div className="top">
        {j.title}
        <Spent j={j} />
      </div>
      <Steps j={j} />
      {j.parts.map((p) => p.state !== 'dropped' && <PartRow key={p.taskId ?? p.title} j={j} p={p} limit={limit} />)}
      {j.whole && <PartRow j={j} p={j.whole} limit={limit} />}
      {j.note && <div className="say">{j.note}</div>}
      <div className="acts2">
        {stopped ? (
          <button className="btn small primary" disabled={busy} onClick={() => once(() => act('job.resume', { id: j.id }))}>
            이어서 하기
          </button>
        ) : (
          <button className="btn small" disabled={busy} onClick={() => once(() => act('job.stop', { id: j.id }))}>
            <Icon name="stop" size={13} />
            모두 멈추기
          </button>
        )}
        <span className="sp" />
        <button className="btn small ghost" onClick={() => showTab('tasks')}>
          작업 탭에서 자세히
        </button>
        {stopped && <DropButton j={j} small />}
      </div>
    </div>
  );
}

function DropButton({ j, small, label = '버리기' }: { j: Job; small?: boolean; label?: string }) {
  const { act, confirm } = useApp();
  const [busy, once] = useOneAtATime();
  return (
    <button
      className={`btn ghost${small ? ' small' : ''}`}
      disabled={busy}
      onClick={() =>
        once(async () => {
          if (await confirm({ title: '나눠 맡긴 일 버리기', body: `「${j.title}」에서 지금까지 한 것을 모두 지울까요? 프로젝트의 파일은 그대로지만, 나눠서 한 결과는 되돌릴 수 없어요.`, ok: '모두 지우기', danger: true }))
            await act('job.drop', { id: j.id });
        })
      }
    >
      {label}
    </button>
  );
}

// ---------------------------------------------------------------- stuck

function StuckCard({ j }: { j: Job }) {
  const { state, act } = useApp();
  const [busy, once] = useOneAtATime();
  const [all, setAll] = useState(false);
  const list = stuckParts(j);
  const p = list[0];
  const whole = p === j.whole;
  const at = whole ? 'whole' : j.parts.indexOf(p);
  const t = state.room!.tasks.find((x) => x.id === p.taskId);
  const going = jobParts(j).filter(partGoing).length;
  const leader = p.agentId === j.leaderId;
  const alone = j.parts.filter((x) => x.state !== 'dropped').length < 2;
  // A failed check: what the command printed, not what the agent was told about it.
  const full = ((p.by === 'check' && t?.check?.output) || p.last || '').trim();
  const more = full.length > (p.say ?? '').length + 10;
  const rest = [list.length > 1 && `막힌 작업이 ${list.length - 1}개 더 있어요. 하나씩 정해 주세요.`, going > 0 && `나머지 ${going}개는 계속하고 있어요.`].filter(Boolean).join(' ');
  const again = (byLeader: boolean) => once(() => act('job.again', { id: j.id, at, leader: byLeader }));
  return (
    <div className="orc warned">
      <div className="top">
        여기서 멈췄어요. 어떻게 할까요?
        <Spent j={j} />
      </div>
      <Row agentId={p.agentId} title={p.title} right={p.tries > 0 && <span className="st warn">{p.tries}번 다시 했어요</span>}>
        <div className="d">
          {p.say}
          {more && (
            <button type="button" className="more-link" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? '접기' : '전체 보기'}
            </button>
          )}
        </div>
        {all && more && <pre className="full">{full}</pre>}
      </Row>
      {rest && <div className="say">{rest}</div>}
      <div className="acts2">
        {!leader && (
          <button className="btn primary" disabled={busy} onClick={() => again(true)}>
            리더가 직접 고치기
          </button>
        )}
        <button className={`btn${leader ? ' primary' : ''}`} disabled={busy} onClick={() => again(false)}>
          한 번 더 시키기
        </button>
        {whole && t?.status === 'done' && (
          <button className="btn" disabled={busy} title="통과하지 못한 채로 결과를 보고 합칠지 정해요" onClick={() => once(() => act('job.asIs', { id: j.id }))}>
            이대로 보기
          </button>
        )}
        {!whole && !alone && (
          <button className="btn" disabled={busy} title="빼고 나머지만 합쳐요. 뺀 작업은 작업 탭에 남아요" onClick={() => once(() => act('job.skip', { id: j.id, at }))}>
            이 작업만 빼기
          </button>
        )}
        <span className="sp" />
        <DropButton j={j} label="모두 취소" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the last decision

/** What the check command said, how much changed. `children`: about the remarks that were let be. */
function Result({ j, t, children }: { j: Job; t: TaskInfo | undefined; children?: ReactNode }) {
  const s = j.size;
  const left = j.whole?.left?.split('\n') ?? [];
  const passed = t?.check?.ok ? testsPassed(t.check.output) : undefined;
  const check = j.whole?.asIs ? '확인이나 리뷰를 통과하지 못했어요' : passed ? `테스트 ${passed}개 통과` : t?.check ? (t.check.ok ? '확인 명령 통과' : '확인 명령 실패') : '확인 명령 없음';
  return (
    <div className="say">
      <span className={j.whole?.asIs || t?.check?.ok === false ? 'warn' : ''}>{check}</span>
      {s && (
        <>
          {' '}
          · 파일 {s.files}개 <span className="add">+{s.added}</span> <span className="del">−{s.removed}</span>
        </>
      )}
      {j.whole?.asIs && j.whole.say && <div>{j.whole.say}</div>}
      {left.length === 1 && <div>리더가 그대로 두기로 한 지적: {left[0]}</div>}
      {left.length > 1 && (
        <div>
          리더가 그대로 두기로 한 지적:
          <ul className="left">
            {left.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
      {children}
      {j.note && <div>{j.note}</div>}
    </div>
  );
}

function ReadyCard({ j }: { j: Job }) {
  const { state, act, toast, confirm } = useApp();
  const t = state.room!.tasks.find((x) => x.id === j.whole?.taskId);
  const [busy, once] = useOneAtATime();
  const [diff, setDiff] = useState<string | null>(null);
  const [ask, setAsk] = useDraft(`job:${j.id}:change`, '');
  // Folded, what was written waits.
  const [asking, setAsking] = useState(ask !== '');
  const merged = j.state === 'merged';
  const chat = state.sessions?.activeId ?? '';
  const [, setText] = useDraft(`chat:${chat}:text`, '');
  const letBe = stillLetBe(j, state.room!.messages);
  // Only written down for the user, who may want some of it, or to say more: before the merge for the leader to change in
  // what it put together, after it as a new request.
  const takeUp = () => {
    const list = letBe.map((x) => `- ${x}`).join('\n');
    if (!merged) {
      const add = `그대로 둔 지적도 고쳐 줘.\n${list}`;
      if (!ask.includes(add)) setAsk(ask.trim() ? `${ask.trimEnd()}\n\n${add}` : add);
      return setAsking(true);
    }
    const add = `「${j.title}」에서 그대로 둔 지적을 고쳐 줘.\n${list}`;
    if (!offerDraft(state.room!.projectDir, `chat:${chat}:text`, add)) setText((old) => (old.includes(add) ? old : `${old.trimEnd()}\n\n${add}`));
    sendUiCommand('focus-composer');
  };
  // Made for the result as it was: the leader has changed it since.
  useEffect(() => setDiff(null), [t?.baseCommit, t?.diffStat, t?.runs]);
  const merge = () =>
    once(async () => {
      for (let dropUncommitted = false; ; dropUncommitted = true) {
        try {
          const r = await call<{ merged: boolean }>('job.merge', { id: j.id, dropUncommitted });
          toast(r.merged ? '프로젝트에 합쳤어요' : '먼저 고칠 것이 있어서 아직 합치지 않았어요. 카드를 봐 주세요.', 'info');
          return;
        } catch (e: any) {
          if (e?.code !== 'UNCOMMITTED') return toast(e);
          if (!(await confirm({ title: '커밋 안 된 것', body: e.message, ok: '버리고 합치기', danger: true }))) return;
        }
      }
    });
  const send = () =>
    once(async () => {
      if ((await act('job.change', { id: j.id, text: ask })) === undefined) return;
      setAsk('');
      setAsking(false);
    });
  return (
    <div className="orc" tabIndex={-1}>
      <div className="top">
        {j.title}
        <Spent j={j} />
      </div>
      <Steps j={j} />
      {j.parts.map((p) => p.state !== 'dropped' && <PartRow key={p.taskId ?? p.title} j={j} p={p} limit={0} />)}
      <Result j={j} t={t}>
        {letBe.length > 0 && (
          <button type="button" className="btn small take-up" disabled={busy} title={merged ? '그대로 둔 지적을 입력창에 넣어요. 고쳐서 보낼 수 있어요' : '그대로 둔 지적을 고쳐 달라고 적어 줘요. 고쳐서 보낼 수 있어요'} onClick={takeUp}>
            그대로 둔 지적 {letBe.length > 1 && `${letBe.length}개 `}고치기
          </button>
        )}
      </Result>
      {merged && (
        <div className="say merged">
          <Icon name="check" size={14} />
          프로젝트에 합쳤어요. 커밋도 되어 있어요.
        </div>
      )}
      {!merged && (
        <div className="acts2">
          <button className="btn primary" disabled={busy} onClick={merge}>
            {busy && t?.stage === 'check' ? '확인하는 중…' : busy ? '처리하는 중…' : '프로젝트에 합치기'}
          </button>
          <button
            className="btn"
            aria-expanded={diff !== null}
            onClick={async () => {
              if (diff !== null) return setDiff(null);
              const r = await act<{ diff: string }>('task.diff', { id: j.whole!.taskId });
              if (r) setDiff(r.diff);
            }}
          >
            {diff !== null ? '바뀐 내용 닫기' : '바뀐 내용 보기'}
          </button>
          <button className="btn" disabled={busy} aria-expanded={asking} onClick={() => setAsking(!asking)}>
            고쳐 달라고 하기
          </button>
          <span className="sp" />
          <DropButton j={j} />
        </div>
      )}
      {!merged && asking && (
        <div className="ask">
          <textarea className="inp" rows={3} autoFocus placeholder="무엇을 어떻게 고칠지 적어 주세요. 리더가 합쳐 둔 결과에서 고치고 다시 확인해요." value={ask} readOnly={busy} onFocus={(e) => e.target.setSelectionRange(ask.length, ask.length)} onChange={(e) => setAsk(e.target.value)} />
          <div className="row" style={{ gap: 6 }}>
            <button className="btn small primary" disabled={busy || !ask.trim()} onClick={send}>
              보내기
            </button>
            <button className="btn small ghost" disabled={busy} onClick={() => setAsking(false)}>
              닫기
            </button>
          </div>
        </div>
      )}
      {!merged && diff !== null && (
        <div className="orc-diff">
          <DiffView diff={diff} />
        </div>
      )}
    </div>
  );
}

export function JobCard({ j }: { j: Job }) {
  if (j.state === 'plan') return <PlanCard j={j} />;
  if (j.state === 'dropped' || j.state === 'alone')
    return (
      <div className="orc over">
        {j.title} · 작업 {j.parts.length}개 · {j.state === 'alone' ? '나누지 않고 리더가 혼자 하기로 했어요' : '취소했어요'}
        {j.note && <div>{j.note}</div>}
      </div>
    );
  if (j.state === 'ready' || j.state === 'merged') return <ReadyCard j={j} />;
  return stuckParts(j).length ? <StuckCard j={j} /> : <RunCard j={j} />;
}
