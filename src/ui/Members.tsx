// Who takes part in this conversation, and as what: the first button under the message box. Its panel also holds what
// belongs to one AI (its model, its settings) and the way to add another.
import { useState } from 'react';
import { modelPick } from '../core/effort';
import { alike, nth, onlyReviews, twinId } from '../core/twins';
import { listens, type AgentProfile } from '../core/types';
import { Icon } from './icons';
import { PopButton } from './Menu';
import { agentIcon, agentsIn, Avatar, membersOf, ROLE_LABEL, roleOf, subject, useApp, useOneAtATime } from './util';

/** Pictures on the button; more members than this are only counted. */
const STACK = 4;

export function MembersControl() {
  const { state, openConnect } = useApp();
  const profiles = agentsIn(state);
  if (!state.config || !state.room) return null;
  if (!profiles.length)
    return (
      <button type="button" className="ctl cta" onClick={openConnect}>
        <Icon name="plus" />
        AI 추가하기
      </button>
    );
  const settings = state.room.settings;
  const members = membersOf(profiles, settings);
  const quiet = members.filter((p) => listens(settings, p.id)).length;
  return (
    <PopButton
      // It is about the conversation it was opened in: another one closes it.
      key={state.sessions?.activeId}
      className={`ctl members${members.length ? '' : ' cta'}`}
      side="top"
      popClass="members-pop"
      title="이 세션에 참가하는 AI"
      now={members.map((p) => (listens(settings, p.id) ? `${p.name}(듣기)` : p.name)).join(', ') || '없음'}
      button={
        <>
          {members.length ? (
            <span className="stack">
              {members.slice(0, STACK).map((p) => (
                <Avatar key={p.id} name={p.name} color={p.color} icon={agentIcon(p)} n={nth(p)} size={20} />
              ))}
            </span>
          ) : (
            <Icon name="users" />
          )}
          <span className="ctl-text">{members.length ? `${members.length}명 참가${quiet ? ` · 듣기 ${quiet}` : ''}` : '참가자 고르기'}</span>
          <Icon name="chevronDown" size={12} />
        </>
      }
    >
      {(close) => <Members members={members} close={close} />}
    </PopButton>
  );
}

function Members({ members, close }: { members: AgentProfile[]; close: () => void }) {
  const { state, openConnect } = useApp();
  const profiles = agentsIn(state);
  const [adding, setAdding] = useState(false);
  const again = members.filter((p) => !p.of && twinId(state.config!.profiles, state.room!.settings.twins, p.id));
  return (
    <>
      <div className="pop-title">이 세션에 참가하는 AI</div>
      {/* In the order they answer in, which joining and leaving doesn't change: a row never jumps from under the mouse. */}
      {profiles.map((p) => (
        <Member key={p.id} p={p} on={members.includes(p)} close={close} />
      ))}
      {members.some((p) => listens(state.room!.settings, p.id)) && <div className="hint quiet-note">듣기인 AI는 대화를 듣고 있다가 @이름으로 부르면 답해요.</div>}
      <hr />
      {adding && again.length ? (
        <OneMore from={again} members={members} done={() => setAdding(false)} />
      ) : (
        <div className="pop-foot">
          <button
            type="button"
            className="fold-line"
            onClick={() => {
              close();
              openConnect();
            }}
          >
            <Icon name="plus" size={14} />
            AI 추가하기
          </button>
          {again.length > 0 && (
            <button type="button" className="fold-line" title="참가 중인 AI를 한 명 더 넣어서 리뷰나 다른 일을 맡겨요" onClick={() => setAdding(true)}>
              <Icon name="users" size={14} />
              같은 AI 하나 더
            </button>
          )}
        </div>
      )}
    </>
  );
}

function Member({ p, on, close }: { p: AgentProfile; on: boolean; close: () => void }) {
  const { state, openAgent } = useApp();
  const room = state.room!;
  const busy = room.activeAgentId === p.id;
  const waiting = !busy && room.queue.includes(p.id);
  return (
    <div className={`member${on ? '' : ' off'}`}>
      <span className="who">
        <Avatar name={p.name} color={p.color} icon={agentIcon(p)} n={nth(p)} size={24} />
        {(busy || waiting) && <span className={`live${busy ? '' : ' wait'}`} role="img" aria-label={busy ? '응답 중' : '차례 기다리는 중'} title={busy ? '응답 중' : '차례 기다리는 중'} />}
      </span>
      <div className="m-main">
        <span className="m-name" title={`@${p.id} · ${p.driver === 'acp' ? 'CLI' : 'API'}${p.note ? `\n${p.note}` : ''}`}>
          {p.name}
        </span>
        {on && (
          <span className="m-sub">
            <ModelPick p={p} busy={busy} />
          </span>
        )}
      </div>
      {!p.of && (
        <button
          type="button"
          className="icon-btn row-more"
          title={`${p.name} 설정`}
          aria-label={`${p.name} 설정`}
          onClick={() => {
            close();
            openAgent(p.id);
          }}
        >
          <Icon name="sliders" size={14} />
        </button>
      )}
      {on && <RoleChip p={p} />}
      {p.of ? <LeaveButton p={p} /> : <JoinSwitch p={p} on={on} />}
    </div>
  );
}

/** One more of an AI is there only as long as it takes part. */
function LeaveButton({ p }: { p: AgentProfile }) {
  const { state, act } = useApp();
  const busy = state.room!.activeAgentId === p.id;
  return (
    <button type="button" className="icon-btn leave" title={busy ? '답하는 중에는 뺄 수 없어요' : '이 세션에서 빼기'} aria-label={`${p.name} 빼기`} disabled={busy} onClick={() => void act('room.member', { id: p.id, on: false })}>
      <Icon name="close" size={14} />
    </button>
  );
}

/** Puts one more of an AI into the session: which, what for, and with what model. */
function OneMore({ from, members, done }: { from: AgentProfile[]; members: AgentProfile[]; done: () => void }) {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const [of, setOf] = useState(from[0].id);
  const base = from.find((p) => p.id === of) ?? from[0];
  const [review, setReview] = useState(true);
  const [own, setOwn] = useState<{ model: string; effort: string } | null>(null);
  const [adding, once] = useOneAtATime();
  const pick = modelPick({ ...base, model: (own ? own.model : base.model) || undefined, effort: (own ? own.effort : base.effort) || undefined }, state.config?.modelLists?.[base.id] ?? []);
  const name = `${base.name} ${twinId(state.config!.profiles, s.twins, base.id)?.slice(base.id.length + 1)}`;
  // Who would get the reviews before it (see pickReviewer).
  const first = s.mode === 'parallel' ? undefined : (members.find((p) => p.id === s.reviewerId && p.id !== base.id) ?? members.find((p) => !alike(p, base) && !listens(s, p.id)));
  const add = () =>
    once(async () => {
      const model = own ?? { model: base.model ?? '', effort: base.effort ?? '' };
      if ((await act('room.twin', { of: base.id, review, ...model })) !== undefined) done();
    });
  return (
    <div className="one-more">
      <b>같은 AI 하나 더</b>
      <label>
        <span>AI</span>
        <select
          className="sel"
          value={base.id}
          onChange={(e) => {
            setOf(e.target.value);
            setOwn(null);
          }}
        >
          {from.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="row">
        <span>맡을 일</span>
        <div className="seg" role="group" aria-label="맡을 일">
          <button type="button" className={review ? 'on' : ''} aria-pressed={review} onClick={() => setReview(true)}>
            리뷰만
          </button>
          <button type="button" className={review ? '' : 'on'} aria-pressed={!review} onClick={() => setReview(false)}>
            같이 작업
          </button>
        </div>
      </div>
      {pick.models.length > 1 && (
        <label>
          <span>모델</span>
          <select className="sel" value={pick.model} onChange={(e) => setOwn(pick.withModel(e.target.value))}>
            {pick.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {pick.efforts.length > 0 && (
        <label>
          <span>추론 강도</span>
          <select className="sel" value={pick.effort} onChange={(e) => setOwn(pick.withEffort(e.target.value))}>
            {pick.efforts.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="hint">
        {!review
          ? '작업을 나눠 맡으면 파일을 고쳐요. 평소에는 부를 때만 답해요.'
          : first
            ? `리뷰는 ${subject(first.name)} 먼저 맡아요. ${name}에게 맡기려면 넣은 뒤에 대화 방식의 「리뷰어」에서 골라 주세요.`
            : '고친 내용을 새 눈으로 살펴봐요. 파일은 고치지 않아요.'}{' '}
        사용량은 원래 AI와 같이 써요.
      </div>
      <div className="ends">
        <button type="button" className="btn small ghost" onClick={done}>
          취소
        </button>
        <button type="button" className="btn small primary" disabled={adding} onClick={() => void add()}>
          넣기
        </button>
      </div>
    </div>
  );
}

export function JoinSwitch({ p, on }: { p: AgentProfile; on: boolean }) {
  const { state, act } = useApp();
  const busy = state.room!.activeAgentId === p.id;
  return (
    <button
      type="button"
      className={`toggle ${on ? 'on' : ''}`}
      role="switch"
      aria-checked={on}
      aria-label={`${p.name} 참가`}
      title={busy ? '답하는 중에는 내보낼 수 없어요' : on ? '이 세션에서 내보내기' : '이 세션에 참가시키기'}
      disabled={busy}
      onClick={() => void act('room.member', { id: p.id, on: !on })}
    />
  );
}

/** What an agent does in group chat. */
const PARTS = {
  edit: { label: '수정 가능', title: '차례가 되면 답하고, 파일을 고치고 명령을 실행할 수 있어요.' },
  talk: { label: '의견만', title: '차례가 되면 의견만 내요.' },
  listen: { label: '듣기', title: '듣기만 하다가 @이름으로 부르면 의견을 내요.' },
} as const;

/** What the agent may do here, and how to change it: a choice in group chat, who leads in the other modes. */
export function RoleChip({ p }: { p: AgentProfile }) {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const role = roleOf(agentsIn(state), s, p.id);
  const lead = role === 'leader';
  if (onlyReviews(s, p.id))
    return (
      <span className="role on" title="파일이 바뀌면 리뷰해요. @이름으로 부르면 의견도 내요.">
        리뷰만
      </span>
    );
  if (s.mode === 'chat') {
    const part = listens(s, p.id) ? 'listen' : lead ? 'edit' : 'talk';
    const change = (to: string) => {
      const but = (ids: string[] = []) => ids.filter((x) => x !== p.id);
      void act('room.settings', {
        patch: { executorIds: [...but(s.executorIds), ...(to === 'edit' ? [p.id] : [])], listenerIds: [...but(s.listenerIds), ...(to === 'listen' ? [p.id] : [])] },
      });
    };
    return (
      <select className={`role ${part}${lead ? ' on' : ''}`} value={part} aria-label={`${p.name} 역할`} title={PARTS[part].title} onChange={(e) => change(e.target.value)}>
        {Object.entries(PARTS).map(([id, x]) => (
          <option key={id} value={id} title={x.title}>
            {x.label}
          </option>
        ))}
      </select>
    );
  }
  if (lead)
    return (
      <span className="role on" title="파일을 고치는 AI예요">
        {ROLE_LABEL.leader}
      </span>
    );
  return (
    <button type="button" className="role" aria-label={`${p.name}: ${ROLE_LABEL.advisor}`} title="리더에게 의견을 내요. 누르면 리더로 바꿔요." onClick={() => void act('room.settings', { patch: { leaderId: p.id } })}>
      {ROLE_LABEL.advisor}
    </button>
  );
}

/**
 * The agent's model and how hard it thinks, in every conversation (one more of an AI has its own, here); a running session
 * switches without starting over when the agent allows it.
 */
function ModelPick({ p, busy }: { p: AgentProfile; busy: boolean }) {
  const { state, act } = useApp();
  const pick = modelPick(p, state.config?.modelLists?.[p.of ?? p.id] ?? []);
  const set = (x: { model: string; effort: string }) => void act('agents.setModel', { id: p.id, ...x });
  const where = p.of ? '이 세션에서만 써요' : '대화는 이어져요. 다른 세션에서도 이대로 써요';
  return (
    <>
      {pick.models.length > 1 ? (
        <select className="model-pick" value={pick.model} disabled={busy} aria-label={`${p.name} 모델`} title={busy ? '답하는 중에는 모델을 바꿀 수 없어요' : `모델 (${where})`} onChange={(e) => set(pick.withModel(e.target.value))}>
          {pick.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      ) : (
        <span className="m-model">{p.model || (p.driver === 'acp' ? 'CLI' : 'API')}</span>
      )}
      {pick.efforts.length > 0 && (
        <label className="effort">
          추론
          <select className="model-pick" value={pick.effort} disabled={busy} aria-label={`${p.name} 추론 강도`} title={busy ? '답하는 중에는 추론 강도를 바꿀 수 없어요' : `추론 강도: 높을수록 오래 생각하고 사용량도 늘어요 (${where})`} onChange={(e) => set(pick.withEffort(e.target.value))}>
            {pick.efforts.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
