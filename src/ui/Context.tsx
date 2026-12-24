// How full the AIs' contexts are, and the ways to make room again: a small ring beside 보내기 with each AI behind it, and
// the notice over the message box when one is getting full.
import { useState } from 'react';
import type { AgentProfile, ContextInfo } from '../core/types';
import { Icon } from './icons';
import { PopButton } from './Menu';
import { nth } from '../core/twins';
import { agentIcon, agentsIn, Avatar, membersOf, money, tokens, useApp } from './util';

/** From here on it is time to make room, and from here on it is urgent. */
const FULL = 0.7;
const BRIM = 0.9;

const filled = (c: ContextInfo): number | undefined => (c.used && c.size ? Math.min(1, c.used / c.size) : undefined);
const percent = (n: number) => `${Math.max(1, Math.round(n * 100))}%`;
const colour = (n: number) => (n >= BRIM ? 'var(--err)' : n >= FULL ? 'var(--warn)' : 'var(--accent)');

/** The session's AIs whose context is known, fullest first. */
function useContexts(): { p: AgentProfile; c: ContextInfo; full?: number }[] {
  const { state } = useApp();
  const room = state.room!;
  return membersOf(agentsIn(state), room.settings)
    .flatMap((p) => (room.context[p.id] ? [{ p, c: room.context[p.id], full: filled(room.context[p.id]) }] : []))
    .sort((a, b) => (b.full ?? 0) - (a.full ?? 0));
}

export function ContextControl({ onSummarize }: { onSummarize: () => void }) {
  const { state, act } = useApp();
  const all = useContexts();
  const room = state.room!;
  if (!all.length) return null;
  const top = all[0].full;
  const said = top !== undefined ? percent(top) : all.some((x) => x.c.short) ? '줄였어요' : tokens(Math.max(...all.map((x) => x.c.used ?? 0)));
  const busy = !!room.activeAgentId || room.queue.length > 0;
  return (
    <PopButton
      key={room.sessionId}
      className="ctl fill"
      side="top"
      align="end"
      popClass="fill-pop"
      title="컨텍스트 사용량"
      now={said}
      button={
        <>
          <Ring full={top ?? 0} />
          <span className="ctl-text" style={top !== undefined && top >= FULL ? { color: colour(top) } : undefined}>
            {said}
          </span>
        </>
      }
    >
      {(close) => (
        <>
          <div className="pop-title">컨텍스트 사용량</div>
          {all.map(({ p, c, full }) => (
            <div key={p.id} className="fill-row">
              <Avatar name={p.name} color={p.color} icon={agentIcon(p)} n={nth(p)} size={24} />
              <div className="fill-main">
                <b>{p.name}</b>
                <span>
                  {c.short ? (
                    '줄였어요. 다음 답부터 다시 보여요'
                  ) : (
                    <>
                      {full !== undefined && (
                        <span className="bar">
                          <span style={{ width: `${full * 100}%`, background: colour(full) }} />
                        </span>
                      )}
                      {full !== undefined ? `${percent(full)} · ${tokens(c.used!)} / ${tokens(c.size!)}` : c.used ? tokens(c.used) : ''}
                    </>
                  )}
                  {c.cost ? ` · ${money(c.cost)}` : ''}
                </span>
              </div>
              {c.can && (
                <button type="button" className="btn small" disabled={busy} aria-label={`${p.name}의 컨텍스트 줄이기`} title={busy ? '답이 끝난 뒤에 줄일 수 있어요' : 'AI가 한 번 답하는 만큼 사용량이 들어요'} onClick={() => (close(), void act('session.compact', { agentIds: [p.id], inSession: room.sessionId }))}>
                  줄이기
                </button>
              )}
            </div>
          ))}
          {all.some((x) => x.c.can) && <div className="hint fill-note">줄이면 AI가 앞의 대화를 요약해서 기억해요. 화면의 대화는 그대로 남아요.</div>}
          <hr />
          <button type="button" className="fold-line" disabled={busy} onClick={() => (close(), onSummarize())}>
            <Icon name="plus" size={14} />
            요약해서 새 세션으로
          </button>
        </>
      )}
    </PopButton>
  );
}

function Ring({ full }: { full: number }) {
  const round = 2 * Math.PI * 6;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" strokeWidth="2.5" aria-hidden>
      <circle cx="8" cy="8" r="6" stroke="var(--line-2)" />
      {full > 0 && <circle cx="8" cy="8" r="6" stroke={colour(full)} strokeLinecap="round" strokeDasharray={`${Math.max(0.03, full) * round} ${round}`} transform="rotate(-90 8 8)" />}
    </svg>
  );
}

/** A long conversation: the AI makes room here, or a new session goes on from a summary (never does either by itself). */
export function LongHint({ onSummarize }: { onSummarize: () => void }) {
  const { state, act } = useApp();
  const room = state.room!;
  const [hidden, setHidden] = useState<string | null>(null);
  const sid = state.sessions?.activeId ?? '';
  const full = useContexts().filter((x) => (x.full ?? 0) >= FULL);
  // A job's parts have sessions of their own, which end with them.
  const long = full.length > 0 || room.messages.filter((m) => !m.side).length >= 200;
  if (!long || hidden === sid || room.activeAgentId) return null;
  const can = full.filter((x) => x.c.can).map((x) => x.p.id);
  return (
    <div className="long-hint">
      <span>
        {full.length ? `${full.map((x) => x.p.name).join(', ')}의 컨텍스트가 ${percent(full[0].full!)} 찼어요.` : '대화가 길어졌어요.'}{' '}
        {can.length ? '줄이면 더 정확하고 빨라져요.' : '요약해서 새 세션으로 이어가면 더 정확하고 빨라져요.'}
      </span>
      {can.length > 0 && (
        <button className="btn small primary" title="AI가 앞의 대화를 요약해서 기억해요. 화면의 대화는 그대로 남아요." onClick={() => void act('session.compact', { agentIds: can, inSession: room.sessionId })}>
          여기서 줄이기
        </button>
      )}
      <button className="btn small" title="요약으로 새 세션을 시작해요. 지금 세션은 그대로 남아요." onClick={onSummarize}>
        새 세션으로
      </button>
      <button className="icon-btn" title="닫기" aria-label="닫기" onClick={() => setHidden(sid)}>
        <Icon name="close" />
      </button>
    </div>
  );
}
