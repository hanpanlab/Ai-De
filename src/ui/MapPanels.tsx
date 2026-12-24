// What lies over the session map in words: the sessions that wait for the user, and the box a new one starts from. In a
// conversation the lists take the map's place, under the room of that session: they lead to the others without going back.
import { useEffect, useRef, useState, type Ref } from 'react';
import type { SessionNow } from '../core/now';
import type { AgentProfile } from '../core/types';
import { Icon } from './icons';
import { MenuButton, PopButton } from './Menu';
import { castIn, failedIn, urgency, type Standing } from './sessions';
import type { SectorState, SessionMeta, UiState } from './store';
import { nth } from '../core/twins';
import { agentIcon, ago, Avatar, folderName, onUiCommand, profileOf, subject, useApp, useDraft, useOneAtATime } from './util';

/** A session as the lists show it. */
export interface Row {
  x: SessionMeta;
  dir: string;
  now?: SessionNow;
  says: Standing;
}

/** What a waiting session asks, with who asks it: "Claude가 파일을 지우려고 해요". */
function asks(state: UiState, now: SessionNow): string {
  const nameOf = (id: string | undefined) => profileOf(state, id)?.name;
  if (!now.wait) return `${subject(nameOf(failedIn(now)) ?? 'AI')} 오류로 멈췄어요`;
  const { agentId, text, wants } = now.wait;
  const name = nameOf(agentId);
  return !name ? text : wants ? `${subject(name)} ${wants}` : `${name}: ${text}`;
}

export function SessionLists({ rows, open, onOpen, ref }: { rows: Row[]; open: boolean; onOpen: (dir: string, id: string) => void; ref: Ref<HTMLElement> }) {
  const { state } = useApp();
  const activeId = state.sessions?.activeId;
  const rank = (r: Row) => urgency(state, r.x, r.now);
  const waits = rows.filter((r) => rank(r) !== undefined).sort((a, b) => rank(a)! - rank(b)! || a.x.updatedAt - b.x.updatedAt);
  const lately = (a: Row, b: Row) => b.x.updatedAt - a.x.updatedAt;
  const fresh = rows.filter((r) => r.says.tone === 'new').sort(lately);
  const works = rows.filter((r) => !r.now?.wait && r.says.tone === 'on');
  const rest = rows.filter((r) => !waits.includes(r) && !fresh.includes(r) && !works.includes(r) && r.x.id !== activeId).sort(lately);
  const row = (r: Row, tone: string, text: string) => (
    <button key={r.x.id} type="button" className={`map-row ${tone}${open && r.x.id === activeId ? ' now' : ''}`} title={`${folderName(r.dir)} · ${r.x.title}\n${r.now?.wait?.text ?? text}`} aria-current={(open && r.x.id === activeId) || undefined} onClick={() => onOpen(r.dir, r.x.id)}>
      <b>{r.x.title}</b>
      <span>{text}</span>
      <Icon name="chevronRight" size={14} />
    </button>
  );
  return (
    <aside className="map-lists" ref={ref} aria-label="세션 목록">
      {(!open || waits.length > 0) && (
        <h3>
          기다리는 일
          {waits.length > 0 && <em>{waits.length}</em>}
        </h3>
      )}
      {waits.map((r) => row(r, r.says.tone, asks(state, r.now!)))}
      {!open && !waits.length && <p>내 답을 기다리는 세션이 없어요</p>}
      {fresh.length > 0 && (
        <h3>
          새 답 <em className="new">{fresh.length}</em>
        </h3>
      )}
      {fresh.map((r) => row(r, 'new', ago(r.x.answered!)))}
      {open && works.length > 0 && (
        <h3>
          일하는 중 <em className="on">{works.length}</em>
        </h3>
      )}
      {open && works.map((r) => row(r, 'on', r.says.text))}
      {open && rest.length > 0 && <h3>다른 세션</h3>}
      {open &&
        rest.map((r) => (
          <button key={r.x.id} type="button" className="map-row quiet" title={`${folderName(r.dir)} · ${r.x.title}`} onClick={() => onOpen(r.dir, r.x.id)}>
            <b>{r.x.title}</b>
            <span>{r.says.text}</span>
          </button>
        ))}
    </aside>
  );
}

/** The sessions of a folder that were not used for days. */
export function PastSessions({ list, onOpen }: { list: SessionMeta[]; onOpen: (id: string) => void }) {
  return (
    <MenuButton
      className="past"
      align="start"
      title={`지난 세션 ${list.length}개: 며칠 동안 안 쓴 세션이에요. 고르면 다시 열려요`}
      items={list.map((x) => ({ label: x.title, hint: ago(x.updatedAt), title: x.title, onClick: () => onOpen(x.id) }))}
      button={
        <>
          <Icon name="clock" size={12} />
          <span>지난 세션</span>
          {list.length}
        </>
      }
    />
  );
}

/** Whose names fit on the button; of more AIs only their number is told. */
const NAMED = 3;

/** What is written here becomes a new session: in which folder, and which AIs take part in it. */
export function StartBox({ sectors, colors, first, onStart, onFolder, ref }: { sectors: SectorState[]; colors: Record<string, string>; first: boolean; onStart: (dir: string, text: string, ids: string[]) => Promise<boolean>; onFolder: () => void; ref: Ref<HTMLFormElement> }) {
  const { state, openConnect } = useApp();
  const here = state.room?.projectDir ?? '';
  const [text, setText] = useDraft('map:text', '');
  const [to, setTo] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [starting, once] = useOneAtATime();
  const box = useRef<HTMLTextAreaElement>(null);
  const target = sectors.find((s) => s.dir === to) ?? sectors.find((s) => s.dir === here) ?? sectors[0];
  const profiles = (state.config?.profiles ?? []).filter((p) => p.enabled);
  // Who took part in the last session there.
  const last = target.dir === here ? target.list.find((x) => x.id === state.sessions?.activeId) : [...target.list].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const usual = last ? castIn(state, last).flatMap((p) => (p.of ? [] : p.id)) : [];
  const ids = picked ? profiles.filter((p) => picked.includes(p.id)).map((p) => p.id) : usual.length ? usual : profiles.slice(0, 1).map((p) => p.id);
  const members = profiles.filter((p) => ids.includes(p.id));

  useEffect(() => onUiCommand((c) => c === 'focus-composer' && box.current?.focus()), []);

  const start = () =>
    once(async () => {
      if (!text.trim() || !ids.length || !(await onStart(target.dir, text.trim(), ids))) return;
      setText((now) => (now === text ? '' : now));
      setTo(null);
      setPicked(null);
    });
  return (
    <form
      ref={ref}
      className="map-start composer-box"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <textarea
        ref={box}
        rows={1}
        value={text}
        aria-label="새 세션에서 할 일"
        placeholder={first ? '무엇을 할까요? 적으면 첫 세션이 시작돼요.' : '무엇을 할까요? 적으면 새 세션이 열려요.'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // The Enter that ends a Korean letter sends nothing.
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void start();
        }}
      />
      <div className="composer-foot">
        <MenuButton
          className="ctl"
          align="start"
          side="top"
          title="어느 폴더에서 시작할지"
          now={folderName(target.dir)}
          items={[
            ...sectors.map((s) => ({
              label: folderName(s.dir),
              icon: 'folder' as const,
              title: s.dir,
              hint: s === target ? '선택됨' : undefined,
              onClick: () => {
                setTo(s.dir);
                setPicked(null);
              },
            })),
            'line',
            { label: '다른 폴더 열기', icon: 'folderPlus', onClick: onFolder },
          ]}
          button={
            <>
              <i className="hue" style={{ background: colors[target.dir] }} />
              <span className="ctl-text">{folderName(target.dir)}</span>
              <Icon name="chevronDown" size={12} />
            </>
          }
        />
        {profiles.length ? (
          <PopButton
            className={`ctl${members.length ? '' : ' cta'}`}
            side="top"
            popClass="cast-pop"
            title="새 세션에 참가할 AI"
            now={members.map((p) => p.name).join(', ') || '없음'}
            button={
              <>
                <Icon name="users" />
                <span className="ctl-text">{!members.length ? '참가자 고르기' : members.length > NAMED ? `${members.length}명 참가` : members.map((p) => p.name).join(', ')}</span>
                <Icon name="chevronDown" size={12} />
              </>
            }
          >
            {(close) => (
              <>
                <div className="pop-title">새 세션에 참가할 AI</div>
                {profiles.map((p) => (
                  <Pick key={p.id} p={p} on={ids.includes(p.id)} change={(on) => setPicked(on ? [...ids, p.id] : ids.filter((x) => x !== p.id))} />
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
                  AI 추가하기
                </button>
              </>
            )}
          </PopButton>
        ) : (
          <button type="button" className="ctl cta" onClick={openConnect}>
            <Icon name="plus" />
            AI 추가하기
          </button>
        )}
        <div className="spacer" />
        <button type="submit" className="btn primary" disabled={starting || !text.trim() || !ids.length} title="시작 (Enter) · 줄바꿈은 Shift+Enter">
          {starting ? '여는 중' : '시작'}
        </button>
      </div>
    </form>
  );
}

function Pick({ p, on, change }: { p: AgentProfile; on: boolean; change: (on: boolean) => void }) {
  return (
    <div className={`member${on ? '' : ' off'}`}>
      <span className="who">
        <Avatar name={p.name} color={p.color} icon={agentIcon(p)} n={nth(p)} size={24} />
      </span>
      <span className="m-main">
        <span className="m-name">{p.name}</span>
      </span>
      <button type="button" className={`toggle ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={`${p.name} 참가`} onClick={() => change(!on)} />
    </div>
  );
}
