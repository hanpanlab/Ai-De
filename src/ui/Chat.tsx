import { memo, type MouseEvent, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isFileLink, linkedFile, linkedLine } from '../core/links';
import { mdParts } from '../core/mdparts';
import { callAt } from '../core/mention';
import { QUICK_EMOJI, shownSoFar, withoutAsk } from '../core/reactions';
import { plain } from '../core/jobs';
import { canRetry, proposing } from '../core/now';
import { listens, MAX_ATTACHMENTS, type AgentProfile, type Attachment, type ChatMessage, type PermissionRequestInfo, type PlanEntry, type ReplyTo, type ToolDetail, type ToolEvent, type TurnStep } from '../core/types';
import { token } from './api';
import { Boundary } from './Boundary';
import { FilesChip, UserRestore } from './Checkpoints';
import { Chevron, Icon, type IconName } from './icons';
import { JobCard } from './JobCard';
import { Mascot, MascotFace } from './Mascot';
import { PopButton } from './Menu';
import { MembersControl } from './Members';
import { ApprovalControl, ModeControl } from './RoomControls';
import { summarizer, WAITS_FILES } from './sessions';
import { agentIcon, Avatar, clearWantedMessage, Detail, DiffView, exportConversation, leaderOf, membersOf, onFocusMessage, onUiCommand, profileOf, roleOf, sendUiCommand, subject, takeWantedMessage, timeText, usageText, useApp, useDraft, useModalKeys, useNextShown, useOneAtATime } from './util';

const KIND_LABEL: Record<string, string> = { edit: '파일 수정', execute: '명령 실행', delete: '삭제', move: '이동', read: '읽기', search: '검색', fetch: '웹', switch_mode: '모드 전환' };

/** What can be done with a message. One object for all of them, the same until the agents change: messages redraw only when they change. */
interface MessageActs {
  react: (id: string, emoji: string) => void;
  /** Asks its agent again, after an error. */
  again: (m: ChatMessage) => void;
  reply: (m: ChatMessage) => void;
  goTo: (id: string) => void;
  /** Who wrote it, for a reader: '나' or the agent's name. */
  name: (author: string) => string;
}

/**
 * Messages drawn to begin with, from the newest back; the older ones come as the reader goes up. With a long conversation
 * drawn whole, every letter typed below it took three times as long, and the window twice the memory.
 */
const DRAWN = 60;

export function Chat() {
  const { state, act, toast, openFile } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const [finding, setFinding] = useState(false);
  const [wanted, setWanted] = useState<string | null>(takeWantedMessage());

  // The first message drawn, by id: the list grows at one end and is cut at the other.
  const top = useRef<string | undefined>(undefined);
  const last = useRef<string | undefined>(undefined);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // What agents did for a job's parts is told on its card and in the 작업 tab.
  const all = useMemo(() => room.messages.filter((m) => !m.side), [room.messages]);
  let start = all.findIndex((m) => m.id === top.current);
  // Gone: the oldest of a very long conversation were dropped, or this is another conversation, which opens at its end.
  const other = start < 0 && !all.some((m) => m.id === last.current);
  if (start < 0) start = other ? all.length : 0;
  if (other || (stick.current && all.length - start > 2 * DRAWN)) start = Math.max(0, all.length - DRAWN);
  const goal = wanted ? all.findIndex((m) => m.id === wanted) : -1;
  if (goal >= 0 && goal < start) start = Math.max(0, goal - 10);
  // Find looks through what is drawn.
  if (finding) start = 0;
  /** How far the view was from the end when older messages were put before it: it stays there. */
  const fromEnd = useRef<number | undefined>(undefined);
  const older = () => {
    const el = listRef.current;
    if (!el || !start) return;
    fromEnd.current = el.scrollHeight - el.scrollTop;
    stick.current = false;
    top.current = all[Math.max(0, start - (all.length - start))].id;
    redraw();
  };

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (!stick.current && el.scrollTop < 600) older();
  };
  useLayoutEffect(() => {
    const end = all.at(-1);
    // What the user has just sent is at the end, whatever they were reading before.
    if (other || (end?.author === 'user' && end.id !== last.current)) stick.current = true;
    top.current = all[start]?.id;
    last.current = end?.id;
    const el = listRef.current;
    if (!el) return;
    if (fromEnd.current !== undefined) el.scrollTop = el.scrollHeight - fromEnd.current;
    else if (stick.current) el.scrollTop = el.scrollHeight;
    fromEnd.current = undefined;
  }, [room.messages, room.permissions, start]);
  // The composer grows when a turn ends, over the end of the answer: follow that too.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const o = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const chat = useRef<HTMLElement>(null);
  useEffect(
    () =>
      onUiCommand((c) => {
        if (c === 'find') setFinding(true);
        if (c !== 'focus-card') return;
        const all = (what: string) => [...(chat.current?.querySelectorAll<HTMLElement>(what) ?? [])];
        // On the card, not on a button of it: an Enter too many decides nothing.
        const card = all('.perm.careful')[0] ?? all('.perm')[0] ?? all('.orc:not(.over)').at(-1);
        card?.focus({ preventScroll: true });
        card?.scrollIntoView({ block: 'nearest' });
      }),
    [],
  );

  const [, setReply] = useReplyDraft();
  const now = useRef({ act, setReply, messages: room.messages, toast });
  now.current = { act, setReply, messages: room.messages, toast };
  const acts = useMemo<MessageActs>(
    () => ({
      react: (id, emoji) => void now.current.act('msg.react', { id, emoji }),
      again: (m) => void now.current.act('room.retry', { id: m.id }),
      reply: (m) => {
        now.current.setReply({ id: m.id, n: m.n, author: m.author, text: m.text.slice(0, 300) });
        sendUiCommand('focus-composer');
      },
      goTo: (id) => (now.current.messages.some((m) => m.id === id) ? setWanted(id) : now.current.toast('오래돼서 대화에 남아 있지 않은 메시지예요', 'info')),
      name: (author) => (author === 'user' ? '나' : (byId.get(author)?.name ?? author)),
    }),
    [byId],
  );

  // A search result, or the message a reply answers: scroll to the message once it is in the list and flash it.
  useEffect(() => onFocusMessage(setWanted), []);
  useEffect(() => {
    if (!wanted) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(wanted)}"]`);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('flash');
    window.setTimeout(() => el.classList.remove('flash'), 1800);
    // The keyboard goes along, but for one who is writing.
    if (!document.activeElement?.matches('textarea, input')) {
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
    }
    clearWantedMessage();
    setWanted(null);
  }, [wanted, room.messages]);

  const [shown] = useNextShown();
  /** Nothing is in the message box, and something may be sent: only then there is a proposal over it or in it. */
  const [free, setFree] = useState(true);
  const next = shown ? proposing(room) : undefined;
  // While its turn still saves what it changed, the question waits for its card, instead of showing in the answer for a moment.
  const end = all.at(-1);
  const inCard = shown && free ? (next ?? (end && !end.streaming && end.author === room.activeAgentId ? end : undefined))?.id : undefined;

  /** A link to a file opens it here: to the browser it would be an address of this app, which has no such page. */
  const onLink = (e: MouseEvent<HTMLDivElement>) => {
    const href = (e.target as Element).closest?.('a')?.getAttribute('href');
    if (href == null) return;
    // A footnote.
    if (href.startsWith('#')) {
      e.preventDefault();
      return void document.getElementById(href.slice(1))?.scrollIntoView({ block: 'center' });
    }
    const file = linkedFile(href, room.projectDir);
    if (file === undefined) return;
    e.preventDefault();
    const line = linkedLine(href);
    if (file) openFile(file, line ? { line } : undefined);
    else toast(href ? '프로젝트 안의 파일이 아니라서 여기에서 열 수 없어요' : '주소가 없는 링크예요');
  };

  return (
    <section className="chat" ref={chat}>
      {finding && <FindBar listRef={listRef} onClose={() => setFinding(false)} />}
      <div className="messages" ref={listRef} onScroll={onScroll} onClick={onLink}>
        {all.length === 0 && <EmptyHint />}
        {start > 0 && (
          <button type="button" className="btn small older" onClick={older}>
            이전 메시지 {start}개 더 보기
          </button>
        )}
        {(start ? all.slice(start) : all).map((m) => (
          <Message key={m.id} m={m} profile={byId.get(m.author)} acts={acts} inCard={m.id === inCard} again={m.kind === 'error' && room.activeAgentId !== m.author && !room.queue.includes(m.author) && canRetry(all, m)} />
        ))}
      </div>
      {room.permissions.length > 0 && (
        <div className="perm-stack">
          {room.permissions.map((p) => (
            <Permission key={p.id} p={p} profile={byId.get(p.agentId)} />
          ))}
        </div>
      )}
      <Composer profiles={membersOf(profiles, room.settings)} next={next} onFree={setFree} />
    </section>
  );
}

export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분 ${s % 60}초`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

/** How long the answer took; counts up while it streams. */
function Elapsed({ m }: { m: ChatMessage }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!m.streaming) return;
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [m.streaming]);
  const ms = (m.streaming ? Date.now() : (m.doneTs ?? m.ts)) - m.ts;
  if (!m.streaming && ms < 1000) return null;
  return (
    <span className="time" title={m.streaming ? '답하는 중' : '답하는 데 걸린 시간'}>
      {durationText(ms)}
    </span>
  );
}

const PLAN_MARK: Record<PlanEntry['status'], string> = { completed: '✓', in_progress: '◐', pending: '○' };

/** The agent's to-do list: open while the answer streams, folded once it is done. */
function PlanView({ plan, live }: { plan: PlanEntry[]; live: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? live;
  const done = plan.filter((e) => e.status === 'completed').length;
  const now = plan.find((e) => e.status === 'in_progress');
  return (
    <div className="plan">
      <button className="tools-sum" onClick={() => setOpen(!shown)}>
        <Chevron open={shown} /> 할 일 {done}/{plan.length}
        {!shown && now && <span className="hint"> · {now.content.length > 60 ? now.content.slice(0, 60) + '…' : now.content}</span>}
      </button>
      {shown && (
        <ul className="plan-list">
          {plan.map((e, i) => (
            <li key={i} className={e.status}>
              <span className="mark">{PLAN_MARK[e.status]}</span>
              <span>{e.content}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A long conversation: offers to carry on in a new one from a summary (never does it by itself). */
function LongHint({ onSummarize }: { onSummarize: () => void }) {
  const { state } = useApp();
  const room = state.room!;
  const [hidden, setHidden] = useState<string | null>(null);
  const sid = state.sessions?.activeId ?? '';
  // A job's parts have sessions of their own, which end with them.
  const own = room.messages.filter((m) => !m.side);
  // Each agent's latest: one that shortened its context by itself has room again. A task has a session of its own.
  const full = new Map<string, number>();
  for (const m of own) if (!m.taskId && m.usage?.used && m.usage.size) full.set(m.author, m.usage.used / m.usage.size);
  const pct = Math.max(0, ...full.values());
  const long = own.length >= 200 || pct >= 0.7;
  if (!long || hidden === sid || room.activeAgentId) return null;
  return (
    <div className="long-hint">
      <span>
        대화가 길어졌어요{pct >= 0.7 ? ` (컨텍스트 ${Math.round(pct * 100)}%)` : ''}. 요약해서 새 세션으로 이어가면 AI가 더 정확하고 빨라져요.
      </span>
      <button className="btn small" onClick={onSummarize}>
        요약해서 새 세션으로
      </button>
      <button className="icon-btn" title="닫기" aria-label="닫기" onClick={() => setHidden(sid)}>
        <Icon name="close" />
      </button>
    </div>
  );
}

/** Find in the conversation (Ctrl+F): highlights every match in the shown messages and steps through them. */
function FindBar({ listRef, onClose }: { listRef: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  const { state } = useApp();
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const [count, setCount] = useState(0);
  const ranges = useRef<Range[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const hl = (globalThis as any).CSS?.highlights as Map<string, unknown> | undefined;
  const Highlight = (globalThis as any).Highlight;
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      hl?.delete('find');
      hl?.delete('find-current');
    };
  }, []);
  useEffect(() => onUiCommand((c) => c === 'find' && inputRef.current?.select()), []);
  useEffect(() => {
    const root = listRef.current;
    const needle = q.toLowerCase();
    const found: Range[] = [];
    if (root && needle) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n && found.length < 2000; n = walk.nextNode()) {
        const text = (n.nodeValue ?? '').toLowerCase();
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
          const r = document.createRange();
          r.setStart(n, at);
          r.setEnd(n, at + needle.length);
          found.push(r);
        }
      }
    }
    ranges.current = found;
    setCount(found.length);
    setIdx((i) => (found.length ? Math.min(i, found.length - 1) : 0));
    if (hl && Highlight) {
      if (found.length) hl.set('find', new Highlight(...found));
      else hl.delete('find');
    }
  }, [q, state.room?.messages]);
  useEffect(() => {
    const r = ranges.current[idx];
    if (!r) {
      hl?.delete('find-current');
      return;
    }
    if (hl && Highlight) hl.set('find-current', new Highlight(r));
    // What is folded has no place to scroll to.
    r.startContainer.parentElement?.closest('details:not([open])')?.setAttribute('open', '');
    (r.startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
  }, [idx, count]);
  const step = (d: number) => count && setIdx((i) => (i + d + count) % count);
  return (
    <div className="find-bar">
      <input
        ref={inputRef}
        className="inp"
        placeholder="대화에서 찾기"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setIdx(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <span className="hint">{q ? (count ? `${idx + 1}/${count}` : '없음') : ''}</span>
      <button className="icon-btn" title="이전 (Shift+Enter)" onClick={() => step(-1)}>
        ↑
      </button>
      <button className="icon-btn" title="다음 (Enter)" onClick={() => step(1)}>
        ↓
      </button>
      <button className="icon-btn" title="닫기 (Esc)" aria-label="닫기" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function EmptyHint() {
  const { state, openConnect } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const leader = leaderOf(profiles, room.settings);
  const names = membersOf(profiles, room.settings).map((p) => '@' + p.id);
  const talking = names.filter((n) => !listens(room.settings, n.slice(1)));
  if (!names.length && profiles.some((p) => p.enabled))
    return (
      <div className="empty-chat">
        <Mascot pose="hello" size={120} />
        <b>누구와 함께할까요?</b>
        <p>입력창 아래의 「참가자 고르기」에서 이 세션에 참가할 AI를 골라 주세요.</p>
      </div>
    );
  if (!names.length)
    return (
      <div className="empty-chat">
        <Mascot pose="hello" size={120} />
        <b>함께할 AI를 먼저 연결해 주세요</b>
        <p>Claude, GPT, Gemini, Grok이나 내 컴퓨터의 AI를 쓸 수 있어요.</p>
        <button className="btn primary" onClick={openConnect}>
          AI 연결하기
        </button>
      </div>
    );
  return (
    <div className="empty-chat">
      <Mascot pose="hello" size={120} />
      <b>{room.settings.mode === 'parallel' ? '무엇을 맡길까요?' : '무엇을 함께 만들까요?'}</b>
      {room.settings.mode === 'chat' && names.length === 1 && talking.length === 1 && <p>하고 싶은 일을 적으면 {names[0]}에게 가요. AI를 더 연결하면 함께 답해요.</p>}
      {room.settings.mode === 'chat' && names.length > 1 && talking.length > 1 && (
        <p>
          그냥 쓰면 {talking.join(', ')} 순서로 {talking.length < names.length ? '' : '모두 '}답해요. @이름을 붙이면 그 AI만 답해요.
        </p>
      )}
      {room.settings.mode === 'chat' && names.length > 1 && talking.length === 1 && <p>그냥 쓰면 {talking[0]}만 답해요. 듣고 있는 AI는 @이름으로 부르면 답해요.</p>}
      {room.settings.mode === 'lead' && <p>메시지는 리더 @{leader}에게 가요. 리더가 필요할 때 다른 AI에게 의견을 물어요.</p>}
      {room.settings.mode === 'parallel' && (
        <p>
          목표만 적어 주세요. {room.isGitRepo ? '리더가 나눌지 정해요.' : '이 폴더는 git 저장소가 아니라서 나누지 않고 리더가 혼자 해요.'}
          {room.isGitRepo && room.settings.taskApproval !== false && (
            <>
              <br />
              시작하기 전에 계획을 먼저 보여 줘요.
            </>
          )}
        </p>
      )}
    </div>
  );
}

const useReplyDraft = () => useDraft<ReplyTo | null>(`chat:${useApp().state.sessions?.activeId ?? ''}:reply`, null);

/** React and reply, next to the message's small print. */
function MessageTools({ m, acts }: { m: ChatMessage; acts: MessageActs }) {
  return (
    <span className="acts">
      <PopButton button={<Icon name="smile" size={15} />} title="이모지로 반응하기" className="msg-act" popClass="emoji-pop" side="top">
        {(close) =>
          QUICK_EMOJI.map((e) => (
            <button
              key={e}
              type="button"
              className={m.reactions?.some((r) => r.emoji === e && r.by.includes('user')) ? 'on' : ''}
              onClick={() => {
                close();
                acts.react(m.id, e);
              }}
            >
              {e}
            </button>
          ))
        }
      </PopButton>
      {!m.reacted && (
        <button type="button" className="msg-act" title="이 메시지에 답장하기" aria-label="이 메시지에 답장하기" onClick={() => acts.reply(m)}>
          <Icon name="reply" size={15} />
        </button>
      )}
    </span>
  );
}

/** The emoji on a message, with who put them there; a click adds the user's own or takes it back. */
function Reactions({ m, acts }: { m: ChatMessage; acts: MessageActs }) {
  if (!m.reactions?.length) return null;
  return (
    <div className="reacts">
      {m.reactions.map((r) => {
        const mine = r.by.includes('user');
        const who = r.by.map(acts.name).join(', ');
        return (
          <button key={r.emoji} type="button" className={mine ? 'on' : ''} title={`${who} · 누르면 ${mine ? '내 리액션을 지워요' : '나도 반응해요'}`} aria-label={`${r.emoji} ${who}`} aria-pressed={mine} onClick={() => acts.react(m.id, r.emoji)}>
            <span className="emoji">{r.emoji}</span>
            <span>{r.by.length === 1 ? who : r.by.length}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The message this one answers; a click goes there. */
function Quote({ r, acts }: { r: ReplyTo; acts: MessageActs }) {
  return (
    <button type="button" className="quote" title="답장한 메시지로 가요" onClick={() => acts.goTo(r.id)}>
      <Icon name="reply" size={13} />
      <b>{acts.name(r.author)}</b>
      <span>{r.text.replace(/\s+/g, ' ')}</span>
    </button>
  );
}

const MD_PLUGINS = [remarkGfm];
const MD_COMPONENTS: Components = { a: ({ href, id, children }) => <a href={href} id={id} target="_blank" rel="noreferrer noopener">{children}</a> };

/** Paths on this computer too, which agents link files with (see linkedFile); the rest is what react-markdown lets through. */
const mdUrl = (u: string) => (isFileLink(u) ? u : defaultUrlTransform(u));

/** Part of an answer, read again only when its own text changes: a long answer read whole with every bit of text took a processor core and more. */
const MdPart = memo(function MdPart({ id, text, next }: { id: string; text: string; next: boolean }) {
  // Footnotes are numbered from 1 in every text: with a name of its own for each, a link stays in its message.
  const names = useMemo(() => ({ clobberPrefix: `${id}-` }), [id]);
  return (
    <>
      {next && '\n'}
      {/* An answer the reader of Markdown can't take is shown as it was written. */}
      <Boundary of={text} instead={<div className="md-plain">{text}</div>}>
        <Markdown remarkPlugins={MD_PLUGINS} remarkRehypeOptions={names} components={MD_COMPONENTS} urlTransform={mdUrl}>
          {text}
        </Markdown>
      </Boundary>
    </>
  );
});

const Message = memo(function Message({ m, profile, acts, inCard, again }: { m: ChatMessage; profile?: AgentProfile; acts: MessageActs; /** What it asks is on the card over the message box. */ inCard?: boolean; /** It ended in an error, and can be asked for again. */ again?: boolean }) {
  if (m.kind === 'system') {
    return (
      <div className={`sys ${m.share ? 'share' : ''}`} data-mid={m.id}>
        <span>{m.text}</span>
        <Detail text={m.detail} />
        {m.files && <FilesChip m={m} />}
      </div>
    );
  }
  if (m.author === 'user') {
    return (
      <div className={`msg user${m.kind === 'error' ? ' error' : ''}`} data-mid={m.id}>
        <div className="body">
          {m.reply && <Quote r={m.reply} acts={acts} />}
          {!!m.attachments?.length && <Thumbs list={m.attachments} />}
          {m.text && <div className="bubble">{m.text}</div>}
          <Reactions m={m} acts={acts} />
          <div className="under">
            <MessageTools m={m} acts={acts} />
            <UserRestore m={m} />
            <span className="time">{timeText(m.ts)}</span>
          </div>
        </div>
      </div>
    );
  }
  const name = profile?.name ?? m.author;
  const color = profile?.color ?? '#888';
  const text = m.streaming ? shownSoFar(m.text) : inCard && m.next?.ask ? withoutAsk(m.text, m.next.ask) : m.text;
  return (
    <div className={`msg${m.kind === 'error' ? ' error' : ''}`} data-mid={m.id}>
      <Avatar name={name} color={color} icon={agentIcon(profile)} size={24} />
      <div className="body">
        <div className="head">
          <span className="who">{name}</span>
          {m.taskId && <span className="task-tag">작업 #{m.taskId}</span>}
          {m.review && <span className="task-tag review" title={`@${m.review.authorId}의 변경을 자동으로 리뷰했어요`}>리뷰 · @{m.review.authorId}{m.review.taskId ? ` #${m.review.taskId}` : ''}</span>}
          {m.askedBy && <span className="task-tag ask" title={m.question}>@{m.askedBy}의 질문에 답</span>}
          <span className="time">{timeText(m.ts)}</span>
          {/* How long it took and what it used: with the pointer or focus on the message. */}
          {m.streaming ? (
            <Elapsed m={m} />
          ) : (
            <span className="more">
              {m.doneTs && <Elapsed m={m} />}
              {m.usage && usageText(m.usage) && <span className="time">{usageText(m.usage)}</span>}
            </span>
          )}
          {!m.streaming && <MessageTools m={m} acts={acts} />}
        </div>
        {m.reply && <Quote r={m.reply} acts={acts} />}
        {m.askedBy && m.question && <div className="asked">{m.question.length > 300 ? m.question.slice(0, 300) + '…' : m.question}</div>}
        {m.thought && (
          <details className="thought">
            <summary>생각 과정</summary>
            <div>{m.thought}</div>
          </details>
        )}
        {!!m.plan?.length && <PlanView plan={m.plan} live={!!m.streaming} />}
        {!!m.tools?.length && <ToolList m={m} />}
        {!!m.attachments?.length && <Thumbs list={m.attachments} />}
        {m.reacted && <div className="reacted">{m.reacted.join(' ')} 로 반응했어요</div>}
        <div className="md">
          {mdParts(text).map((part, i) => (
            <MdPart key={i} id={`${m.id}-${i}`} text={part} next={i > 0} />
          ))}
          {m.streaming && <span className="cursor" />}
        </div>
        <Detail text={m.detail} />
        {again && (
          <button type="button" className="btn small again" title="같은 말을 다시 보내서 이어서 답하게 해요" onClick={() => acts.again(m)}>
            <Icon name="refresh" size={14} />
            다시 시도
          </button>
        )}
        {m.files && <FilesChip m={m} />}
        {m.job && <JobCard j={m.job} />}
        <Reactions m={m} acts={acts} />
      </div>
    </div>
  );
});

/** What an agent did for a part of a job, or said in its review: for the 작업 tab, since the conversation doesn't show it. */
export function SideMessage({ m }: { m: ChatMessage }) {
  const { state } = useApp();
  const p = profileOf(state, m.author);
  const name = p?.name ?? m.author;
  return (
    <div className={`side-msg${m.kind === 'error' ? ' error' : ''}`}>
      <div className="head">
        <Avatar name={name} color={p?.color ?? '#888'} icon={agentIcon(p)} size={18} />
        <span className="who">{name}</span>
        {m.review && <span className="task-tag review">{m.review.authorId === m.author ? '확인' : '리뷰'}</span>}
        <span className="time">{timeText(m.ts)}</span>
        <Elapsed m={m} />
      </div>
      {!!m.tools?.length && <ToolList m={m} />}
      <div className="md">
        {mdParts(m.streaming ? shownSoFar(m.text) : m.text).map((part, i) => (
          <MdPart key={i} id={`side-${m.id}-${i}`} text={part} next={i > 0} />
        ))}
        {m.streaming && <span className="cursor" />}
      </div>
      <Detail text={m.detail} />
    </div>
  );
}

export const attUrl = (id: string) => `/att/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`;

/** Attached images as thumbnails; a click shows one large. */
function Thumbs({ list, onRemove }: { list: (Attachment & { pending?: boolean })[]; onRemove?: (id: string) => void }) {
  const [big, setBig] = useState<Attachment | null>(null);
  return (
    <div className="thumbs">
      {list.map((a) => (
        <div key={a.id} className={`thumb ${a.pending ? 'pending' : ''}`} title={`${a.name} · ${Math.max(1, Math.round(a.size / 1024))}KB`}>
          {a.pending ? <span className="hint">올리는 중…</span> : <img src={attUrl(a.id)} alt={a.name} onClick={() => setBig(a)} />}
          {onRemove && !a.pending && (
            <button className="x" title="첨부 빼기" aria-label="첨부 빼기" onClick={() => onRemove(a.id)}>
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      ))}
      {big && <Lightbox a={big} onClose={() => setBig(null)} />}
    </div>
  );
}

function Lightbox({ a, onClose }: { a: Attachment; onClose: () => void }) {
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  useEffect(() => back.current?.focus(), []);
  return (
    <div ref={back} className="modal-back" onMouseDown={onClose} tabIndex={-1}>
      <img className="lightbox" src={attUrl(a.id)} alt={a.name} />
    </div>
  );
}

/** Reads a picked, pasted or dropped image, scaled down so a screenshot stays small enough to send. Returns base64. */
async function prepareImage(file: File): Promise<{ name: string; data: string }> {
  const MAX_SIDE = 1600;
  const toBase64 = (b: Blob) =>
    new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(new Error('이미지를 읽지 못했어요'));
      r.readAsDataURL(b);
    });
  const name = file.name || 'image.png';
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error(`${name}: 이미지로 읽을 수 없는 파일이에요`);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= 1_500_000 && /^image\/(png|jpeg|gif|webp)$/.test(file.type)) return { name, data: await toBase64(file) };
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
  // PNG keeps screenshots' text sharp; photos that come out big go as JPEG.
  let out = await blob('image/png');
  if (!out || out.size > 2_000_000) out = await blob('image/jpeg', 0.85);
  if (!out) throw new Error(`${name}: 이미지를 줄이지 못했어요`);
  return { name, data: await toBase64(out) };
}

const STATUS_LABEL: Record<string, string> = { pending: '대기', in_progress: '실행 중', completed: '완료', failed: '실패' };
/** Tools shown while an answer streams and the list is closed: the latest few. */
const LIVE_TAIL = 3;

const SUB_AGENT = '하위 에이전트';
const going = (t: ToolEvent) => t.status === 'pending' || t.status === 'in_progress';

/** An answer's tool calls: one summary line that opens into the list; each tool opens into its input and output. */
function ToolList({ m }: { m: ChatMessage }) {
  // What a sub-agent did goes under the call that started it. One whose start isn't in this answer stands by itself.
  const under = new Map<string, ToolEvent[]>();
  const ids = new Set(m.tools!.map((t) => t.id));
  const tools: ToolEvent[] = [];
  for (const t of m.tools!) {
    if (!t.parentId || t.parentId === t.id || !ids.has(t.parentId)) tools.push(t);
    else under.set(t.parentId, [...(under.get(t.parentId) ?? []), t]);
  }
  const isSub = (t: ToolEvent) => !!t.agent || under.has(t.id);
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  let added = 0;
  let removed = 0;
  for (const t of tools) {
    const k = isSub(t) ? SUB_AGENT : (KIND_LABEL[t.kind ?? ''] ?? '기타');
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  for (const t of m.tools!)
    for (const e of t.edits ?? []) {
      added += e.added;
      removed += e.removed;
    }
  const running = tools.filter(going).length;
  const failed = tools.filter((t) => t.status === 'failed').length;
  // Sub-agents that work side by side with other steps stay in sight until they end.
  const shown = open ? tools : m.streaming ? tools.filter((t, i) => i >= tools.length - LIVE_TAIL || (isSub(t) && going(t))) : [];
  return (
    <div className="tools">
      <button className="tools-sum" onClick={() => setOpen((v) => !v)} title={open ? '도구 목록 접기' : '도구 목록 펼치기'}>
        <Chevron open={open} />
        <span className="sub">
          {[...counts].map(([k, n]) => `${k} ${n}`).join(' · ')}
          {running ? ` · 실행 중 ${running}` : ''}
          {failed ? ` · 실패 ${failed}` : ''}
        </span>
        {/* With the turn's changed files known, their count is said once, on the line for them. */}
        {!m.files && (added > 0 || removed > 0) && (
          <span className="lines">
            <span className="add">+{added}</span> <span className="del">−{removed}</span>
          </span>
        )}
      </button>
      {shown.length > 0 && (
        <div className="tool-rows">
          {!open && tools.length > shown.length && <div className="hint tool-more">… 앞의 {tools.length - shown.length}개</div>}
          {shown.map((t) => (
            <ToolRow key={t.id} msgId={m.id} t={t} under={under} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A path inside the project, shown from the project folder. */
function rel(p: string, root: string | undefined): string {
  if (!root) return p;
  const norm = (x: string) => x.replace(/\//g, '\\').toLowerCase();
  const r = norm(root).replace(/\\+$/, '') + '\\';
  return norm(p).startsWith(r) ? p.slice(r.length).replace(/\\/g, '/') : p;
}

function ToolRow({ msgId, t, under }: { msgId: string; t: ToolEvent; under: Map<string, ToolEvent[]> }) {
  const steps = under.get(t.id) ?? [];
  const sub = !!t.agent || steps.length > 0;
  const now = going(t) ? steps.at(-1) : undefined;
  const kind = sub ? SUB_AGENT : (KIND_LABEL[t.kind ?? ''] ?? t.kind ?? '도구');
  const { act, state } = useApp();
  const root = state.room?.projectDir;
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<ToolDetail | null | undefined>(undefined);
  // The state the tool was in when its detail was read. Its output grows while it runs: read again each time it is
  // opened until then, and once more when it ends.
  const readAt = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open || !t.hasDetail || (readAt.current === t.status && t.status !== 'in_progress' && t.status !== 'pending')) return;
    let live = true;
    void act<ToolDetail | null>('tool.detail', { msgId, toolId: t.id }).then((d) => {
      if (!live) return;
      if (d !== undefined) readAt.current = t.status;
      setDetail(d ?? null);
    });
    return () => {
      live = false;
    };
  }, [open, t.status, t.hasDetail]);
  const edits = t.edits ?? [];
  return (
    <div className={`tool-row ${t.status}`}>
      <button className="tool-line" aria-expanded={open} onClick={() => setOpen(!open)} title={`${kind} · ${STATUS_LABEL[t.status] ?? t.status}`}>
        <i className="dot" />
        <span className="kind">{kind}</span>
        <span className="t">{t.title}</span>
        {steps.length > 0 && <span className="kind">도구 {steps.length}개</span>}
        {now ? (
          <span className="brief">{rel(now.brief || now.title, root)}</span>
        ) : (
          t.brief && t.brief !== t.title && !sub && <span className="brief">{rel(t.brief, root)}</span>
        )}
        {edits.length > 0 && (
          <span className="lines">
            <span className="add">+{edits.reduce((n, e) => n + e.added, 0)}</span> <span className="del">−{edits.reduce((n, e) => n + e.removed, 0)}</span>
          </span>
        )}
      </button>
      {open && (
        <div className="tool-detail">
          {steps.length > 0 && (
            <div className="tool-rows">
              {steps.map((x) => (
                <ToolRow key={x.id} msgId={msgId} t={x} under={under} />
              ))}
            </div>
          )}
          {!t.hasDetail ? (
            <div className="hint">이 도구는 자세한 내용을 보내지 않았어요.</div>
          ) : detail === undefined ? (
            <div className="hint">불러오는 중…</div>
          ) : detail === null ? (
            <div className="hint">자세한 내용이 남아 있지 않아요.</div>
          ) : (
            <>
              {detail.input && (
                <>
                  <div className="lbl">입력</div>
                  <pre>{detail.input}</pre>
                </>
              )}
              {detail.diffs?.map((d) => (
                <div key={d.path}>
                  <div className="lbl">{rel(d.path, root)}</div>
                  <DiffView diff={d.text} />
                </div>
              ))}
              {detail.output && (
                <>
                  <div className="lbl">결과</div>
                  <pre>{detail.output}</pre>
                </>
              )}
              {!!detail.images?.length && (
                <>
                  <div className="lbl">이미지</div>
                  <Thumbs list={detail.images.map((i, k) => ({ id: i.id, mime: i.mime, name: `${t.title} ${k + 1}`, size: 0 }))} />
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Permission({ p, profile }: { p: PermissionRequestInfo; profile?: AgentProfile }) {
  const { act } = useApp();
  const answer = (optionId: string | null) => act('perm.answer', { id: p.id, optionId });
  // One main button: the yes that covers only this request.
  const main = (p.options.find((o) => o.kind === 'allow_once') ?? p.options.find((o) => o.kind.startsWith('allow')))?.optionId;
  // A command is folded: what it is for and what to look out for tell more than its text. Not a short one, which reads
  // as fast, nor one to be careful with: what the AI says about it may be wrong, and the yes is to the command itself.
  const code = p.command;
  const short = code !== undefined && code.length <= 80 && !code.trim().includes('\n');
  const [open, setOpen] = useState(code === undefined || short || !!p.careful);
  const lines = code?.trim().split('\n').length ?? 0;
  // The plain yes and no in the app's words; where there is more than one of a kind, the agent's names tell them apart.
  const only = (kind: string) => p.kind !== 'switch_mode' && p.options.filter((o) => o.kind === kind).length === 1;
  const label = (o: PermissionRequestInfo['options'][number]) => (o.kind === 'allow_once' && only(o.kind) ? '이번만 허용' : o.kind === 'reject_once' && only(o.kind) ? '거절' : o.name);
  return (
    <div className={`perm${p.careful ? ' careful' : ''}`} role="group" aria-label={`${subject(profile?.name ?? p.agentId)} ${p.wants}`} tabIndex={-1}>
      <div className="perm-words">
        <div className="title">
          <Icon name={p.careful ? 'alert' : 'lock'} /> {subject(profile?.name ?? p.agentId)} {p.wants}
          {p.sub !== undefined && <span className="hint">하위 에이전트{p.sub && `: ${p.sub}`}</span>}
          {p.taskId && <span className="hint">작업 #{p.taskId}</span>}
        </div>
        <div className="about" title={p.said ? `AI가 적은 설명이에요. 실제 명령은 ${open ? '아래에 있어요' : '「명령 보기」에서 볼 수 있어요'}.` : undefined}>
          {p.about ?? p.title}
        </div>
        {!!p.facts?.length && (
          <div className="facts">
            {p.facts.map((f) => (
              <span key={f.text} className={f.level}>
                {f.text}
              </span>
            ))}
          </div>
        )}
      </div>
      {code !== undefined && !(short && !p.detail) && (
        <button type="button" className="more" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Chevron open={open} /> {open ? '명령' : '명령 보기'}{lines > 1 ? ` (${lines}줄)` : ''}
        </button>
      )}
      {open && code !== undefined && <pre>{code}</pre>}
      {open && p.detail && <pre>{p.detail}</pre>}
      <div className="opts">
        {p.options.map((o) => (
          <button
            key={o.optionId}
            className={`btn small ${o.optionId === main ? 'primary' : ''}`}
            title={o.hint ?? (o.kind === 'allow_always' ? '다시 묻지 않는 범위는 AI가 정해요' : undefined)}
            onClick={() => answer(o.optionId)}
          >
            {label(o)}
          </button>
        ))}
        {/* An agent that offers no way to say no to this one request (none at all, or only "never again") still gets one. */}
        {!p.options.some((o) => o.kind === 'reject_once') && (
          <button className="btn small" onClick={() => answer(null)}>
            거절
          </button>
        )}
      </div>
    </div>
  );
}

/** The step a turn is in once it has lasted: most are over at once, and words that change that fast only flicker. */
function useLastingStep(step: TurnStep | undefined): TurnStep | undefined {
  const [shown, setShown] = useState<TurnStep>();
  useEffect(() => {
    if (!step) return setShown(undefined);
    const t = window.setTimeout(() => setShown(step), 300);
    return () => window.clearTimeout(t);
  }, [step]);
  return step && shown;
}

/** Who is answering, or what the answer still waits for, and how many wait their turn. */
function BusyNote() {
  const { state } = useApp();
  const room = state.room!;
  const step = useLastingStep(room.step);
  const nameOf = (id: string) => profileOf(state, id)?.name ?? id;
  const answering = (id: string) => (step === 'files' ? WAITS_FILES : step === 'saving' ? '파일 상태 저장 중' : `${nameOf(id)} ${step ? '켜는' : '응답'} 중`);
  const text = room.asking ? `${nameOf(room.asking.from)} → ${nameOf(room.asking.to)}에게 묻는 중` : room.activeAgentId ? answering(room.activeAgentId) : '준비 중';
  return (
    <span className="busy-note" role="status" title={step === 'files' ? `「${room.waitsFor ?? '다른'}」 세션이 파일을 다 고치면 이어서 해요` : undefined}>
      <MascotFace size={16} busy />
      <span className="busy-text">
        {text}
        {room.queue.length > 0 && ` · 대기 ${room.queue.length}`}
      </span>
    </span>
  );
}

type PendingAttachment = Attachment & { pending?: boolean };
const NO_ATTS: PendingAttachment[] = [];

/** What the last answer asks, over the message box: a click sends one of its answers as the user's own words. */
function NextCard({ m, profiles, busy, onSay }: { m: ChatMessage; profiles: AgentProfile[]; busy: boolean; onSay: (text: string) => void }) {
  const p = profiles.find((x) => x.id === m.author);
  const name = p?.name ?? m.author;
  return (
    <div className="next-card" role="group" aria-label={`${name}의 질문`}>
      {profiles.length > 1 && p && (
        <span title={`${name}의 질문`}>
          <Avatar name={name} color={p.color} icon={agentIcon(p)} size={20} />
        </span>
      )}
      <b>{plain(m.next!.ask!)}</b>
      <div className="says">
        {m.next!.say.map((t, i) => (
          <button key={t} type="button" className={`btn${i ? '' : ' primary'}`} disabled={busy} title={`누르면 ${name}에게 이 말을 보내요`} onClick={() => onSay(t)}>
            {t}
          </button>
        ))}
      </div>
    </div>
  );
}

function Composer({ profiles, next, onFree }: { profiles: AgentProfile[]; /** The answer that proposes what comes next. */ next?: ChatMessage; onFree: (free: boolean) => void }) {
  const { act, state, toast, confirm } = useApp();
  // Each conversation keeps its own unsent message.
  const chat = state.sessions?.activeId ?? '';
  const [text, setText] = useDraft(`chat:${chat}:text`, '');
  const [atts, setAtts] = useDraft(`chat:${chat}:atts`, NO_ATTS);
  const [reply, setReply] = useReplyDraft();
  const [sending, sendOnce] = useOneAtATime();
  // Group chat with no agent allowed to edit: every answer is an opinion, which a request to change files doesn't expect.
  const rs = state.room?.settings;
  const noEditor = rs?.mode === 'chat' && profiles.length > 0 && !profiles.some((p) => roleOf(profiles, rs, p.id) === 'leader');
  // And with all of them only listening, nobody answers at all.
  const allListen = !!rs && profiles.length > 0 && profiles.every((p) => listens(rs, p.id));
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const attach = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith('image/'));
    if (files.length && !images.length) toast('이미지 파일만 첨부할 수 있어요');
    // As many as one message takes. What is in the box is counted for each: another paste may be on its way too.
    for (const [i, f] of images.entries()) {
      const tmp = `pending-${Math.random()}`;
      let full = false;
      setAtts((a) => ((full = a.length >= MAX_ATTACHMENTS) ? a : [...a, { id: tmp, name: f.name || 'image', mime: f.type, size: f.size, pending: true }]));
      if (full) {
        toast(`이미지는 한 번에 ${MAX_ATTACHMENTS}장까지 보낼 수 있어요. ${images.length - i}장은 붙이지 않았어요.`);
        break;
      }
      try {
        const img = await prepareImage(f);
        const saved = await act<Attachment>('attach.add', img);
        setAtts((a) => (saved ? a.map((x) => (x.id === tmp ? saved : x)) : a.filter((x) => x.id !== tmp)));
      } catch (e: any) {
        setAtts((a) => a.filter((x) => x.id !== tmp));
        toast(e);
      }
    }
  };
  const removeAtt = (id: string) => {
    setAtts((a) => a.filter((x) => x.id !== id));
    void act('attach.remove', { id });
  };
  const [pop, setPop] = useState<{ kind: '@' | '/'; query: string; index: number } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => onUiCommand((c) => c === 'focus-composer' && ref.current?.focus()), []);
  useEffect(() => setPop(null), [chat]);
  // One goes on after what is there already, such as the name of the AI whose robot was clicked: a new box starts before it.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.selectionStart = el.selectionEnd = el.value.length;
  }, [chat]);
  // As tall as the text, however it got there: typed, sent, or another conversation's.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    if (text) el.style.height = Math.min(220, el.scrollHeight) + 'px';
  }, [text, chat]);

  const commands = useMemo(() => {
    const list: { id: string; name: string; color: string; icon?: IconName }[] = [
      { id: 'task', name: '병렬 작업: /task @이름 할 일', color: '#f0b44c' },
      { id: 'summary', name: '대화를 요약해서 새 세션으로 이어가기: /summary [@이름]', color: '#7fb4ff' },
      { id: 'export', name: '이 대화를 Markdown 파일로 내보내기', color: '#7fb4ff' },
    ];
    for (const p of state.plugins) {
      if (!p.enabled) continue;
      for (const c of p.commands) if (!list.some((x) => x.id === c.name)) list.push({ id: c.name, name: `${c.description ?? ''} · ${p.name}`, color: '#c792ea' });
    }
    return list;
  }, [state.plugins]);

  const candidates = useMemo(() => {
    if (!pop) return [];
    const q = pop.query.toLowerCase();
    if (pop.kind === '/') return commands.filter((c) => c.id.startsWith(q)).slice(0, 10);
    const list = [...profiles.map((p) => ({ id: p.id, name: p.name, color: p.color, icon: agentIcon(p) })), { id: 'all', name: '전원', color: '#6f7891', icon: 'users' as const }];
    return list.filter((c) => c.id.startsWith(q) || c.name.toLowerCase().startsWith(q) || (c.id === 'all' && '모두'.startsWith(q))).slice(0, 8);
  }, [pop, profiles, commands]);

  const updatePop = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const slash = /^\/([\w-]*)$/.exec(before);
    if (slash) {
      setPop({ kind: '/', query: slash[1], index: 0 });
      return;
    }
    const m = /(^|\s)@([\w가-힣ㄱ-ㅎ-]*)$/.exec(before);
    setPop(m ? { kind: '@', query: m[2], index: 0 } : null);
  };

  const insert = (id: string) => {
    const el = ref.current;
    if (!el || !pop) return;
    const caret = el.selectionStart;
    const before = pop.kind === '/' ? `/${id} ` : text.slice(0, caret).replace(/@([\w가-힣ㄱ-ㅎ-]*)$/, `@${id} `);
    const next = before + text.slice(caret);
    setText(next);
    setPop(null);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = before.length;
    });
  };

  /** /summary: an agent sums up this conversation and a new one starts from it. Asks first: it is a real turn. */
  const summarize = async (agentId?: string): Promise<boolean> => {
    const room = state.room;
    if (!room) return false;
    const id = agentId ?? summarizer(profiles, room.settings);
    const p = profiles.find((x) => x.id === id);
    if (!p) {
      toast('이 세션에 참가하는 AI가 없어요');
      return false;
    }
    const ok = await confirm({
      title: '요약해서 새 세션으로',
      body: `${p.name}이(가) 지금 대화를 요약하고, 그 요약으로 새 세션을 시작해요. AI가 한 번 답하는 만큼 사용량이 들어요. 지금 세션은 그대로 남아요.`,
      ok: '요약하기',
    });
    if (!ok) return false;
    return (await act('session.summarize', { agentId: p.id, inSession: room.sessionId })) !== undefined;
  };
  // As the server says: the box is the same one for all sessions.
  const summarizing = !!state.sessions?.list.find((x) => x.id === state.room?.sessionId)?.summarizing;

  const ready = atts.filter((a) => !a.pending);
  const uploading = atts.length > ready.length;
  const canSend = (!!text.trim() || ready.length > 0) && !uploading && !summarizing && !sending;
  const busy = !!state.room?.activeAgentId || !!state.room?.queue.length || !!state.room?.asking;

  const free = !text && !atts.length && !reply && !summarizing && profiles.length > 0;
  useLayoutEffect(() => onFree(free), [free]);
  const asks = free && next?.next?.ask ? next : undefined;
  const ghost = free && next?.next && !next.next.ask ? next.next.say[0] : '';
  const say = (t: string) =>
    sendOnce(async () => {
      // For the one that asked, where the others would get it too.
      const get = rs?.mode === 'chat' ? profiles.filter((p) => !listens(rs, p.id)).map((p) => p.id) : [rs && leaderOf(profiles, rs)];
      const alone = get.length === 1 && get[0] === asks!.author;
      if ((await act('room.post', { text: t, replyTo: alone || !profiles.some((p) => p.id === asks!.author) ? undefined : asks!.id })) !== undefined) ref.current?.focus();
    });
  const takeGhost = () => {
    setText(ghost);
    requestAnimationFrame(() => {
      const el = ref.current;
      el?.focus();
      if (el) el.selectionStart = el.selectionEnd = el.value.length;
    });
  };

  const send = async () => {
    const t = text.trim();
    if ((!t && !ready.length) || uploading || summarizing) return;
    // App commands: handled here, never sent to the agents.
    if (!ready.length && /^\/export\s*$/.test(t)) {
      setText('');
      setPop(null);
      if (state.sessions?.activeId) await exportConversation(act, state.sessions.activeId);
      return;
    }
    const sum = /^\/summary(?:\s+(@.*))?$/.exec(t);
    // A name is all that may follow it: with more, it is a message.
    const to = sum?.[1] ?? '';
    const by = callAt(to, 0, profiles);
    const named = by?.end === to.length;
    if (!ready.length && sum && (!to || named || /^@[\w-]+$/.test(to))) {
      if (named && by!.ids.length > 1) return toast(`이름이 같은 AI가 여럿이에요. 이렇게 적어 주세요: ${by!.ids.map((id) => `/summary @${id}`).join(', ')}`);
      setPop(null);
      // Only the command leaves the box: the next question may be in it by now.
      if (await summarize(named ? by!.ids[0] : to.slice(1) || undefined)) setText((now) => (now.startsWith(text) ? now.slice(text.length).trimStart() : now));
      return;
    }
    setPop(null);
    await sendOnce(async () => {
      if ((await act('room.post', { text: t, attachments: ready.map((a) => ({ id: a.id, name: a.name })), replyTo: reply?.id })) === undefined) return;
      // Sent: only now it leaves the box, and only what was sent, since typing may have gone on.
      setText((now) => (now.startsWith(text) ? now.slice(text.length).trimStart() : now));
      setAtts((now) => now.filter((a) => !ready.some((r) => r.id === a.id)));
      setReply((now) => (now?.id === reply?.id ? null : now));
    });
  };

  return (
    <div className="composer">
      {summarizing ? (
        <div className="long-hint">
          <span>대화를 요약하는 중이에요. 끝나면 새 세션이 열려요. 취소하려면 「중단」이나 Esc를 눌러 주세요.</span>
        </div>
      ) : (
        <LongHint onSummarize={() => void summarize()} />
      )}
      {noEditor && (
        <div className="long-hint">
          <span>
            {allListen
              ? '지금은 모두 듣기 중이에요. @이름으로 부르면 답해요.'
              : `지금은 아무도 파일을 고칠 수 없어요. 고치게 하려면 아래 「${profiles.length}명 참가」를 열고 이름 옆을 「수정 가능」으로 바꿔 주세요.`}
          </span>
        </div>
      )}
      {pop && candidates.length > 0 && (
        <div className="mention-pop">
          {candidates.map((c, i) => (
            <div key={c.id} className={i === pop.index ? 'on' : ''} onMouseDown={(e) => (e.preventDefault(), insert(c.id))}>
              {pop.kind === '@' ? <Avatar name={c.name} color={c.color} icon={c.icon} size={20} /> : <Icon name="terminal" size={14} />}
              {pop.kind}
              {c.id} <span className="hint">{c.name}</span>
            </div>
          ))}
        </div>
      )}
      {asks && <NextCard m={asks} profiles={profiles} busy={sending} onSay={(t) => void say(t)} />}
      <div
        className={`composer-box ${dragging ? 'drop' : ''}`}
        onDragOver={(e) => {
          if (![...e.dataTransfer.types].includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false);
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void attach([...e.dataTransfer.files]);
        }}
      >
        {reply && (
          <div className="replying">
            <Icon name="reply" size={14} />
            <b>{reply.author === 'user' ? '내 메시지에' : `${state.config?.profiles.find((p) => p.id === reply.author)?.name ?? reply.author}에게`} 답장</b>
            <span>{reply.text.replace(/\s+/g, ' ')}</span>
            <button type="button" className="icon-btn" title="답장 취소 (Esc)" aria-label="답장 취소" onClick={() => (setReply(null), ref.current?.focus())}>
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {atts.length > 0 && <Thumbs list={atts} onRemove={removeAtt} />}
        <div className="composer-text">
          <textarea
            ref={ref}
            className="composer-input"
            value={text}
            rows={2}
            aria-label={ghost ? `추천: ${ghost} (Tab을 누르면 입력돼요)` : undefined}
            placeholder={ghost ? '' : state.room!.settings.mode === 'parallel' ? '목표를 적어 주세요. 예: 할 일 앱에 마감일과 검색을 넣어 줘.' : '할 일이나 질문을 적어 주세요. @로 AI, /로 명령을 골라요.'}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
              if (!files.length) return;
              e.preventDefault();
              void attach(files);
            }}
            onChange={(e) => {
              setText(e.target.value);
              updatePop(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return; // Korean IME: don't send mid-composition
              if (pop && candidates.length) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const d = e.key === 'ArrowDown' ? 1 : -1;
                  setPop({ ...pop, index: (pop.index + d + candidates.length) % candidates.length });
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  insert(candidates[pop.index].id);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setPop(null);
                  return;
                }
              }
              if (e.key === 'Tab' && ghost && !e.shiftKey && !e.ctrlKey && !e.altKey) {
                e.preventDefault();
                takeGhost();
                return;
              }
              // Takes the reply back first; the next Esc stops the agents as always.
              if (e.key === 'Escape' && reply) {
                e.preventDefault();
                setReply(null);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {ghost && (
            <div className="ghost">
              <span aria-hidden>{ghost}</span>
              <button type="button" tabIndex={-1} title="추천한 말을 입력창에 넣어요. 보내기는 직접 눌러 주세요" onClick={takeGhost}>
                Tab
              </button>
            </div>
          )}
        </div>
        <div className="composer-foot">
          <button className="icon-btn" title="이미지 첨부 (붙여넣기·끌어 놓기도 돼요)" aria-label="이미지 첨부" onClick={() => fileRef.current?.click()}>
            <Icon name="clip" />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(e) => {
              void attach([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          <MembersControl />
          <ModeControl profiles={profiles} />
          <ApprovalControl />
          <div className="spacer" />
          {busy && <BusyNote />}
          {busy && (
            <button className="btn danger" onClick={() => act('room.stop')} title="진행 중인 답과 대기열을 모두 멈춰요 (Esc)">
              <Icon name="stop" size={14} />
              중단
            </button>
          )}
          {(!busy || canSend) && (
            <button className="btn primary" disabled={!canSend} onClick={send} title="보내기 (Enter) · 줄바꿈은 Shift+Enter">
              {busy && <span className="wide">이어서</span>} 보내기
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
