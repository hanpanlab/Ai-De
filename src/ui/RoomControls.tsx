// The two choices that decide what happens to the next message, right under the message box: how the agents work
// together (mode), and what they may do without asking (approval).
import { listens, type AgentProfile, type RoomMode, type RoomSettings } from '../core/types';
import { REDO_LIMITS } from '../core/jobs';
import { onlyReviews } from '../core/twins';
import { Icon, type IconName } from './icons';
import { arrowKeys, PopButton } from './Menu';
import { leaderOf, subject, useApp } from './util';

export const MODES: { id: RoomMode; label: string; icon: IconName; text: string }[] = [
  { id: 'chat', label: '그룹 채팅', icon: 'chat', text: '여러 AI와 한 대화에서 이야기해요. 「수정 가능」인 AI만 파일을 고치고, 「듣기」인 AI는 부를 때만 답해요.' },
  { id: 'lead', label: '리더 + 자문', icon: 'users', text: '리더 한 명이 작업하고, 다른 AI는 의견만 내요.' },
  { id: 'parallel', label: '리더에게 맡기기', icon: 'split', text: '목표만 적으면 리더가 나눠 맡기고, 확인하고, 합칠 준비까지 해요.' },
];

const HOPS = [2, 4, 8, 12, 20];

/** Both are the folder's: a session shows them as if they were its own. */
const Everywhere = () => <div className="hint everywhere">이 폴더의 모든 세션에 똑같이 적용돼요</div>;

export function ModeControl({ profiles }: { profiles: AgentProfile[] }) {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const lead = s.mode === 'parallel';
  const mode = MODES.find((m) => m.id === s.mode) ?? MODES[0];
  const patch = (p: Partial<RoomSettings>) => act('room.settings', { patch: p });
  const leader = leaderOf(profiles, s);
  // One that is here for it reviews whether or not the project has its changes reviewed.
  const own = profiles.find((p) => onlyReviews(s, p.id));
  const reviews = !!s.autoReview || !!own;
  const agentSelect = (value: string, onChange: (id: string) => void, from = profiles, auto?: string) => (
    <select className="sel" value={value} onChange={(e) => onChange(e.target.value)}>
      {auto && <option value="">{auto}</option>}
      {from.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
  return (
    <PopButton
      className="ctl mode"
      side="top"
      popClass="ctl-pop"
      title="대화 방식"
      now={`${mode.label}${reviews && !lead ? ', 자동 리뷰' : ''}`}
      button={
        <>
          <Icon name={mode.icon} />
          <span className="ctl-text">
            {mode.label}
            {reviews && !lead && ' · 자동 리뷰'}
          </span>
          <Icon name="chevronDown" size={12} />
        </>
      }
    >
      {() => (
        <>
          <div className="choices" role="radiogroup" onKeyDown={(e) => arrowKeys(e, e.currentTarget)} aria-label="대화 방식">
            {MODES.map((m) => (
              <button key={m.id} type="button" role="radio" aria-checked={s.mode === m.id} className={`choice ${s.mode === m.id ? 'on' : ''}`} onClick={() => m.id !== s.mode && void patch({ mode: m.id })}>
                <Icon name={m.icon} />
                <span>
                  <b>{m.label}</b>
                  <small>{m.text}</small>
                </span>
              </button>
            ))}
          </div>
          <hr />
          {s.mode !== 'chat' && (
            <label className="opt" title="파일을 고치는 AI">
              <span>리더</span>
              {agentSelect(leader ?? '', (id) => void patch({ leaderId: id }), profiles.filter((p) => !onlyReviews(s, p.id)))}
            </label>
          )}
          {lead && (
            <>
              <label className="opt" title="리더가 나눈 계획을 대화에 카드로 보여 줘요. 고치고 시작을 누르면 시작해요. 끄면 바로 시작해요.">
                <span>시작 전에 계획 보기</span>
                <input type="checkbox" checked={s.taskApproval !== false} onChange={(e) => void patch({ taskApproval: e.target.checked })} />
              </label>
              <label className="opt" title="확인이나 리뷰를 통과하지 못한 작업을 몇 번까지 다시 시킬지 정해요. 그래도 안 되면 멈추고 어떻게 할지 물어봐요.">
                <span>다시 시키기</span>
                <select className="sel" value={s.redoLimit ?? 2} onChange={(e) => void patch({ redoLimit: Number(e.target.value) })}>
                  {REDO_LIMITS.map((n) => (
                    <option key={n} value={n}>
                      {n ? `작업마다 ${n}번까지` : '바로 물어보기'}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          {!lead && (
            <>
              <label className="opt" title={own && !s.autoReview ? `이 세션에는 리뷰만 하는 ${subject(own.name)} 있어요. 끄려면 참가자에서 빼 주세요.` : 'AI가 파일을 바꾸면 다른 AI가 그 변경을 읽기 전용으로 리뷰해요. 고칠 게 있으면 작성자에게 돌려보내요.'}>
                <span>자동 리뷰</span>
                <input type="checkbox" checked={reviews} disabled={!!own && !s.autoReview} onChange={(e) => void patch({ autoReview: e.target.checked })} />
              </label>
              {reviews && (
                <label className="opt" title="리뷰할 AI">
                  <span>리뷰어</span>
                  {agentSelect(s.reviewerId ?? '', (id) => void patch({ reviewerId: id }), profiles, '자동')}
                </label>
              )}
              {reviews && !s.reviewerId && profiles.some((p) => listens(s, p.id) && !onlyReviews(s, p.id)) && <div className="hint quiet-note">「듣기」인 AI는 리뷰어로 고를 때만 리뷰해요.</div>}
              <label className="opt" title="메시지 하나에 AI끼리 주고받을 수 있는 최대 횟수">
                <span>AI끼리 최대 왕복</span>
                <select className="sel" value={s.maxHops} onChange={(e) => void patch({ maxHops: Number(e.target.value) })}>
                  {[...new Set([...HOPS, s.maxHops])]
                    .sort((a, b) => a - b)
                    .map((n) => (
                      <option key={n} value={n}>
                        {n}번
                      </option>
                    ))}
                </select>
              </label>
            </>
          )}
          <Everywhere />
        </>
      )}
    </PopButton>
  );
}

type Approval = { edits: boolean; commands: boolean; label: string; text: string };
const APPROVALS: Approval[] = [
  { edits: false, commands: false, label: '매번 확인', text: '파일을 고치거나 명령을 실행하기 전에 물어요.' },
  { edits: true, commands: false, label: '수정만 자동', text: '파일은 바로 고치고, 명령은 실행하기 전에 물어요.' },
  { edits: true, commands: true, label: '명령까지 자동', text: '파일 수정도 명령 실행도 묻지 않아요. 믿을 수 있는 폴더에서만 쓰세요.' },
];
/** Only a start setup or an older version leaves this pair; it is shown so the state is never hidden. */
const COMMANDS_ONLY: Approval = { edits: false, commands: true, label: '명령만 자동', text: '파일을 고치기 전에는 묻고, 명령은 묻지 않고 실행해요.' };

export function ApprovalControl() {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const is = (a: Approval) => a.edits === s.autoApproveEdits && a.commands === s.autoApproveCommands;
  const now = APPROVALS.find(is) ?? COMMANDS_ONLY;
  const list = now === COMMANDS_ONLY ? [...APPROVALS, COMMANDS_ONLY] : APPROVALS;
  return (
    <PopButton
      className={`ctl${now.commands ? ' caution' : ''}`}
      side="top"
      popClass="ctl-pop"
      title="승인: AI가 묻지 않고 할 수 있는 일"
      now={now.label}
      button={
        <>
          <Icon name={now.commands ? 'shieldAlert' : 'shield'} />
          <span className="ctl-text">{now.label}</span>
          <Icon name="chevronDown" size={12} />
        </>
      }
    >
      {(close) => (
        <>
          <div className="choices" role="radiogroup" onKeyDown={(e) => arrowKeys(e, e.currentTarget)} aria-label="승인">
            {list.map((a) => (
              <button
                key={a.label}
                type="button"
                role="radio"
                aria-checked={is(a)}
                className={`choice ${is(a) ? 'on' : ''}${a.commands ? ' caution' : ''}`}
                onClick={() => {
                  close();
                  if (!is(a)) void act('room.settings', { patch: { autoApproveEdits: a.edits, autoApproveCommands: a.commands } });
                }}
              >
                <Icon name={a.commands ? 'shieldAlert' : 'shield'} />
                <span>
                  <b>{a.label}</b>
                  <small>{a.text}</small>
                </span>
              </button>
            ))}
          </div>
          <hr />
          <Everywhere />
        </>
      )}
    </PopButton>
  );
}
