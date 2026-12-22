// Who takes part in this conversation, and as what: the first button under the message box. Its panel also holds what
// belongs to one AI (model, how full its context is, its settings) and the way to connect another.
import { useMemo } from 'react';
import type { AgentProfile, UsageInfo } from '../core/types';
import { Icon } from './icons';
import { PopButton } from './Menu';
import { agentIcon, Avatar, membersOf, money, ROLE_LABEL, roleOf, tokens, usageText, useApp } from './util';

/** Pictures on the button; more members than this are only counted. */
const STACK = 4;

export function MembersControl() {
  const { state, openConnect } = useApp();
  const profiles = state.config?.profiles ?? [];
  if (!state.config || !state.room) return null;
  if (!profiles.length)
    return (
      <button type="button" className="ctl cta" onClick={openConnect}>
        <Icon name="plus" />
        AI 연결하기
      </button>
    );
  const members = membersOf(profiles, state.room.settings);
  return (
    <PopButton
      // It is about the conversation it was opened in: another one closes it.
      key={state.sessions?.activeId}
      className={`ctl members${members.length ? '' : ' cta'}`}
      side="top"
      popClass="members-pop"
      title="이 대화에 참가하는 AI"
      button={
        <>
          {members.length ? (
            <span className="stack">
              {members.slice(0, STACK).map((p) => (
                <Avatar key={p.id} name={p.name} color={p.color} icon={agentIcon(p)} size={20} />
              ))}
            </span>
          ) : (
            <Icon name="users" />
          )}
          <span className="ctl-text">{members.length ? `${members.length}명 참가` : '참가자 고르기'}</span>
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
  const profiles = state.config?.profiles ?? [];
  // Each agent's latest context report in this conversation.
  const usage = useMemo(() => {
    const out = new Map<string, UsageInfo>();
    for (const m of state.room?.messages ?? []) if (!m.side && m.usage && (m.usage.used || m.usage.cost || m.usage.output)) out.set(m.author, m.usage);
    return out;
  }, [state.room?.messages]);
  return (
    <>
      <div className="pop-title">이 대화에 참가하는 AI</div>
      {/* In the order they answer in, which joining and leaving doesn't change: a row never jumps from under the mouse. */}
      {profiles.map((p) => (
        <Member key={p.id} p={p} on={members.includes(p)} usage={usage.get(p.id)} close={close} />
      ))}
      <hr />
      <button
        type="button"
        className="fold-line"
        onClick={() => {
          close();
          openConnect();
        }}
      >
        <Icon name="plus" size={14} />
        AI 연결하기
      </button>
    </>
  );
}

function Member({ p, on, usage, close }: { p: AgentProfile; on: boolean; usage?: UsageInfo; close: () => void }) {
  const { state, act, openAgent } = useApp();
  const room = state.room!;
  const busy = room.activeAgentId === p.id;
  const waiting = !busy && room.queue.includes(p.id);
  const models = state.config?.modelLists?.[p.id] ?? [];
  return (
    <div className={`member${on ? '' : ' off'}`}>
      <span className="who">
        <Avatar name={p.name} color={p.color} icon={agentIcon(p)} size={24} />
        {(busy || waiting) && <span className={`live${busy ? '' : ' wait'}`} role="img" aria-label={busy ? '응답 중' : '차례 기다리는 중'} title={busy ? '응답 중' : '차례 기다리는 중'} />}
      </span>
      <div className="m-main">
        <span className="m-name" title={`@${p.id} · ${p.driver === 'acp' ? 'CLI' : 'API'}${p.note ? `\n${p.note}` : ''}`}>
          {p.name}
        </span>
        {on && (
          <span className="m-sub">
            {models.length ? <ModelPick p={p} models={models} busy={busy} /> : <span className="m-model">{p.model || (p.driver === 'acp' ? 'CLI' : 'API')}</span>}
            {usage && <ContextMeter u={usage} />}
          </span>
        )}
      </div>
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
      {on && <RoleChip p={p} />}
      <button
        type="button"
        className={`toggle ${on ? 'on' : ''}`}
        role="switch"
        aria-checked={on}
        aria-label={`${p.name} 참가`}
        title={busy ? '답하는 중에는 내보낼 수 없어요' : on ? '이 대화에서 내보내기' : '이 대화에 참가시키기'}
        disabled={busy}
        onClick={() => void act('room.member', { id: p.id, on: !on })}
      />
    </div>
  );
}

/** What the agent may do here. A click changes it: who edits in group chat, who leads in the other modes. */
function RoleChip({ p }: { p: AgentProfile }) {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const role = roleOf(state.config?.profiles ?? [], s, p.id);
  const lead = role === 'leader';
  if (s.mode === 'chat')
    return (
      <button
        type="button"
        className={`role${lead ? ' on' : ''}`}
        aria-pressed={lead}
        aria-label={`${p.name}: ${lead ? '수정 가능' : '의견만'}`}
        title={lead ? '파일을 고치고 명령을 실행할 수 있어요. 누르면 의견만 내요.' : '의견만 내요. 누르면 파일을 고치고 명령을 실행할 수 있어요.'}
        onClick={() => void act('room.settings', { patch: { executorIds: lead ? s.executorIds.filter((x) => x !== p.id) : [...s.executorIds, p.id] } })}
      >
        {lead ? '수정 가능' : '의견만'}
      </button>
    );
  if (lead)
    return (
      <span className="role on" title="파일을 고치는 에이전트예요">
        {ROLE_LABEL.leader}
      </span>
    );
  return (
    <button type="button" className="role" aria-label={`${p.name}: ${ROLE_LABEL.advisor}`} title="리더에게 의견을 내요. 누르면 리더로 바꿔요." onClick={() => void act('room.settings', { patch: { leaderId: p.id } })}>
      {ROLE_LABEL.advisor}
    </button>
  );
}

/** The agent's model, in every conversation; a running session switches without starting over when the agent allows it. */
function ModelPick({ p, models, busy }: { p: AgentProfile; models: { id: string; name: string }[]; busy: boolean }) {
  const { act } = useApp();
  const known = models.some((m) => m.id === p.model);
  return (
    <select
      className="model-pick"
      value={p.model ?? ''}
      disabled={busy}
      aria-label={`${p.name} 모델`}
      title={busy ? '답하는 중에는 모델을 바꿀 수 없어요' : '모델 (대화는 이어져요. 다른 대화에서도 이 모델을 써요)'}
      onChange={(e) => void act('agents.setModel', { id: p.id, model: e.target.value })}
    >
      {p.driver === 'acp' && <option value="">기본 모델</option>}
      {p.model && !known && <option value={p.model}>{p.model}</option>}
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </select>
  );
}

function ContextMeter({ u }: { u: UsageInfo }) {
  const pct = u.used && u.size ? Math.min(100, (u.used / u.size) * 100) : undefined;
  return (
    <span className="ctx-meter" title={usageText(u)}>
      {pct !== undefined && (
        <span className="bar">
          <span style={{ width: `${pct}%`, background: pct > 85 ? 'var(--err)' : pct > 60 ? 'var(--warn)' : 'var(--accent)' }} />
        </span>
      )}
      <span className="t">
        {pct !== undefined ? `${Math.round(pct)}%` : u.used ? tokens(u.used) : ''}
        {u.cost ? ` · ${money(u.cost)}` : ''}
      </span>
    </span>
  );
}
