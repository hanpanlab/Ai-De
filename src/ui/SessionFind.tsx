// Finding a session from the header, by its name or by what was said in it. The ones not used for days are found here too,
// which the map only counts.
import { useRef, useState } from 'react';
import { Icon } from './icons';
import { arrowKeys } from './Menu';
import { sectorsOf, useSessionHits, type Hit } from './sessions';
import { ago, folderName, useApp } from './util';

/** How many sessions are listed before anything is typed, and how many names and lines after. */
const MOST = 8;
const LINES = 20;

/** Until the answer to the present words is there, the lines found for the last ones stay, as far as these are in them too. */
const has = (line: string, q: string) => line.toLowerCase().includes(q.replace(/\s+/g, ' '));

export function SessionFind({ onOpen }: { onOpen: (dir: string, id: string, messageId?: string) => void }) {
  const { state } = useApp();
  const [query, setQuery] = useState('');
  const [on, setOn] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const hits = useSessionHits(on ? query : '');
  const here = state.room?.projectDir ?? '';
  const sectors = sectorsOf(state);
  const named = sectors
    .flatMap((s) => s.list.map((x) => ({ x, dir: s.dir })))
    .filter(({ x }) => (q ? x.title.toLowerCase().includes(q) : x.count > 0))
    .sort((a, b) => b.x.updatedAt - a.x.updatedAt)
    .slice(0, MOST);
  const said = q ? (hits ?? []).filter((h) => h.messageId && has(h.snippet, q)).slice(0, LINES) : [];
  const nameOf = (author: string) => (author === 'user' ? '나' : author === 'system' ? '알림' : (state.config?.profiles.find((p) => p.id === author)?.name ?? author));

  /** What was said is looked for in the open folder only. */
  const elsewhere = sectors.length > 1 ? ` · ${folderName(here)}에서만` : '';

  const end = () => {
    setOn(false);
    setQuery('');
  };
  const go = (dir: string, id: string, messageId?: string) => {
    end();
    field.current?.blur();
    onOpen(dir, id, messageId);
  };
  return (
    <div
      ref={box}
      className={`find${on ? ' on' : ''}`}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOn(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // Closes this, and does not stop the agents.
          e.preventDefault();
          end();
          field.current?.blur();
        } else if (on) arrowKeys(e, box.current);
      }}
    >
      <Icon name="search" size={14} />
      <input
        ref={field}
        value={query}
        placeholder="세션 찾기"
        aria-label="세션 찾기"
        onFocus={() => setOn(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setOn(true);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          if (named[0]) go(named[0].dir, named[0].x.id);
          else if (said[0]) go(here, said[0].sessionId, said[0].messageId);
        }}
      />
      {on && (
        <div className="find-list" onMouseDown={(e) => e.preventDefault()}>
          {named.length > 0 && <div className="pop-title">{q ? '세션' : '최근 세션'}</div>}
          {named.map(({ x, dir }) => (
            <button key={x.id} type="button" title={`${dir}\n${x.title}`} onClick={() => go(dir, x.id)}>
              <span>
                <b>{x.title}</b>
                <small>
                  {sectors.length > 1 && `${folderName(dir)} · `}
                  {ago(x.updatedAt)}
                </small>
              </span>
            </button>
          ))}
          {said.length > 0 && <div className="pop-title">대화 내용{elsewhere}</div>}
          {said.map((h: Hit, i) => (
            <button key={`${h.messageId}:${i}`} type="button" title={h.title} onClick={() => go(here, h.sessionId, h.messageId)}>
              <span>
                <b>{h.title}</b>
                <small>{nameOf(h.author)}</small>
              </span>
              <em>{h.snippet}</em>
            </button>
          ))}
          {!named.length && !said.length && <div className="hint">{!q ? '아직 세션이 없어요' : hits ? `찾은 게 없어요${elsewhere && `. 대화 내용은 ${folderName(here)}에서만 찾았어요`}` : '찾는 중이에요'}</div>}
        </div>
      )}
    </div>
  );
}
