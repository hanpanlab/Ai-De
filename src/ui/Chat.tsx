import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentProfile, ChatMessage, PermissionRequestInfo } from '../core/types';
import { FilesChip, UserRestore } from './Checkpoints';
import { Avatar, leaderOf, timeText, useApp } from './util';

const KIND_LABEL: Record<string, string> = { edit: '파일 수정', execute: '명령 실행', delete: '삭제', move: '이동', read: '읽기', search: '검색', fetch: '웹', switch_mode: '모드 전환' };

export function Chat() {
  const { state } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const onScroll = () => {
    const el = listRef.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [room.messages, room.permissions]);

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);

  return (
    <section className="chat">
      <div className="messages" ref={listRef} onScroll={onScroll}>
        {room.messages.length === 0 && <EmptyHint />}
        {room.messages.map((m) => (
          <Message key={m.id} m={m} profile={byId.get(m.author)} />
        ))}
      </div>
      {room.permissions.length > 0 && (
        <div className="perm-stack">
          {room.permissions.map((p) => (
            <Permission key={p.id} p={p} profile={byId.get(p.agentId)} />
          ))}
        </div>
      )}
      <Composer profiles={profiles.filter((p) => p.enabled)} />
    </section>
  );
}

function EmptyHint() {
  const { state } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const leader = leaderOf(profiles, room.settings);
  const names = profiles.filter((p) => p.enabled).map((p) => '@' + p.id);
  return (
    <div className="empty-chat">
      {room.settings.mode === 'chat' && (
        <>
          <b>그룹 채팅</b>: 멘션 없이 쓰면 {names.join(', ')} 모두가 차례로 답해요.
          <br />
        </>
      )}
      {room.settings.mode === 'lead' && (
        <>
          <b>리더 + 자문</b>: 메시지는 리더(@{leader})에게 가요. 리더가 다른 에이전트를 @로 부르면 의견을 받아 와요.
          <br />
        </>
      )}
      {room.settings.mode === 'parallel' && (
        <>
          <b>병렬 개발</b>: <code>/task @이름 할 일</code> 로 작업을 나누면 각자 별도 브랜치에서 작업해요.
          {!room.isGitRepo && (
            <>
              <br />이 폴더는 아직 git 저장소가 아니라서 병렬 작업은 못 해요.
            </>
          )}
          <br />
        </>
      )}
      @이름으로 특정 에이전트를 부를 수 있고, @all 은 전원이에요.
    </div>
  );
}

const Message = memo(function Message({ m, profile }: { m: ChatMessage; profile?: AgentProfile }) {
  if (m.kind === 'system') {
    return (
      <div className={`sys ${m.share ? 'share' : ''}`}>
        <span>{m.text}</span>
        {m.files && <FilesChip m={m} />}
      </div>
    );
  }
  const isUser = m.author === 'user';
  const name = isUser ? '나' : (profile?.name ?? m.author);
  const color = isUser ? '#3a4257' : (profile?.color ?? '#888');
  return (
    <div className={`msg ${isUser ? 'user' : ''} ${m.kind === 'error' ? 'error' : ''}`}>
      <Avatar name={name} color={color} size={32} />
      <div className="body">
        <div className="head">
          <span className="who" style={{ color: isUser ? undefined : color }}>
            {name}
          </span>
          {m.taskId && <span className="task-tag">작업 #{m.taskId}</span>}
          {m.review && <span className="task-tag review" title={`@${m.review.authorId}의 변경을 자동으로 리뷰했어요`}>리뷰 · @{m.review.authorId}{m.review.taskId ? ` #${m.review.taskId}` : ''}</span>}
          {m.askedBy && <span className="task-tag ask" title={m.question}>@{m.askedBy}의 질문에 답</span>}
          <span className="time">{timeText(m.ts)}</span>
          {isUser && <UserRestore m={m} />}
        </div>
        {m.askedBy && m.question && <div className="asked">❓ {m.question.length > 300 ? m.question.slice(0, 300) + '…' : m.question}</div>}
        {m.thought && (
          <details className="thought">
            <summary>생각 과정</summary>
            <div>{m.thought}</div>
          </details>
        )}
        {!!m.tools?.length && (
          <div className="tools">
            {m.tools.map((t) => (
              <span key={t.id} className={`tool ${t.status}`} title={`${KIND_LABEL[t.kind ?? ''] ?? t.kind ?? ''} · ${t.status}`}>
                <i className="dot" />
                <span>{t.title}</span>
              </span>
            ))}
          </div>
        )}
        <div className="md">
          {isUser ? (
            <p style={{ whiteSpace: 'pre-wrap' }}>{m.text}</p>
          ) : (
            <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> }}>
              {m.text}
            </Markdown>
          )}
          {m.streaming && <span className="cursor" />}
        </div>
        {m.files && <FilesChip m={m} />}
      </div>
    </div>
  );
});

function Permission({ p, profile }: { p: PermissionRequestInfo; profile?: AgentProfile }) {
  const { act } = useApp();
  const answer = (optionId: string | null) => act('perm.answer', { id: p.id, optionId });
  return (
    <div className="perm">
      <div className="title">
        🔐 {profile?.name ?? p.agentId}
        {p.taskId ? ` (작업 #${p.taskId})` : ''}이(가) 허락을 구해요: {KIND_LABEL[p.kind ?? ''] ?? p.kind ?? '도구'}
      </div>
      <div>{p.title}</div>
      {p.detail && <pre>{p.detail}</pre>}
      <div className="opts">
        {p.options.map((o) => (
          <button key={o.optionId} className={`btn small ${o.kind.startsWith('allow') ? 'primary' : ''}`} onClick={() => answer(o.optionId)}>
            {o.name}
          </button>
        ))}
        <button className="btn small ghost" onClick={() => answer(null)}>
          턴 취소
        </button>
      </div>
    </div>
  );
}

function Composer({ profiles }: { profiles: AgentProfile[] }) {
  const { act, state } = useApp();
  const [text, setText] = useState('');
  const [pop, setPop] = useState<{ kind: '@' | '/'; query: string; index: number } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const commands = useMemo(() => {
    const list: { id: string; name: string; color: string }[] = [{ id: 'task', name: '병렬 작업: /task @이름 할 일', color: '#f0b44c' }];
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
    const list = [...profiles.map((p) => ({ id: p.id, name: p.name, color: p.color })), { id: 'all', name: '전원', color: '#6f7891' }];
    return list.filter((c) => c.id.startsWith(q) || c.name.toLowerCase().startsWith(q)).slice(0, 8);
  }, [pop, profiles, commands]);

  const updatePop = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const slash = /^\/([\w-]*)$/.exec(before);
    if (slash) {
      setPop({ kind: '/', query: slash[1], index: 0 });
      return;
    }
    const m = /(^|\s)@([\w-]*)$/.exec(before);
    setPop(m ? { kind: '@', query: m[2], index: 0 } : null);
  };

  const insert = (id: string) => {
    const el = ref.current;
    if (!el || !pop) return;
    const caret = el.selectionStart;
    const before = pop.kind === '/' ? `/${id} ` : text.slice(0, caret).replace(/@([\w-]*)$/, `@${id} `);
    const next = before + text.slice(caret);
    setText(next);
    setPop(null);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = before.length;
    });
  };

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    setPop(null);
    await act('room.post', { text: t });
  };

  return (
    <div className="composer">
      {pop && candidates.length > 0 && (
        <div className="mention-pop">
          {candidates.map((c, i) => (
            <div key={c.id} className={i === pop.index ? 'on' : ''} onMouseDown={(e) => (e.preventDefault(), insert(c.id))}>
              {pop.kind === '@' ? <Avatar name={c.name} color={c.color} size={20} /> : <span style={{ color: c.color }}>⌘</span>}
              {pop.kind}
              {c.id} <span className="hint">{c.name}</span>
            </div>
          ))}
        </div>
      )}
      <div className="composer-box">
        <textarea
          ref={ref}
          value={text}
          rows={2}
          placeholder="메시지를 입력하세요. @이름으로 특정 에이전트를 부르고, /로 명령을 고를 수 있어요."
          onChange={(e) => {
            setText(e.target.value);
            updatePop(e.target.value, e.target.selectionStart);
            e.target.style.height = 'auto';
            e.target.style.height = Math.min(220, e.target.scrollHeight) + 'px';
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
                setPop(null);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-foot">
          <span>Enter 보내기 · Shift+Enter 줄바꿈 · /task @이름 할 일 → 병렬 작업</span>
          <div className="spacer" />
          <button className="btn primary small" disabled={!text.trim()} onClick={send}>
            보내기
          </button>
        </div>
      </div>
    </div>
  );
}
