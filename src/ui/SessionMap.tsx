// The sessions of a project as a map: a room for each, with its AIs at their desks, and dotted places around them for new
// ones. The map only shows and leads there; what is decided is decided in the conversation. The rooms are drawn on a canvas
// (mapcanvas.ts); what has words or is clicked lies over it as real buttons, so the keyboard and a screen reader reach it.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as Pointer } from 'react';
import type { SessionNow, WaitKind } from '../core/now';
import { around, BOX, DEEP, edge, key, middle, next, R, type Place } from './hex';
import { Icon } from './icons';
import { FAR, MapCanvas, type Camera } from './mapcanvas';
import { MenuButton, Popover } from './Menu';
import { DESKS, desksIn, SEAT_BOX, type RoomLook } from './roomart';
import { canLeave, castIn, isAsleep, nowIn, useSessionActs } from './sessions';
import type { SessionMeta, UiState } from './store';
import { ago, agentIcon, useApp } from './util';

const STEPS = ['계획', '작업', '확인', '합치기'];

/** What a session waits for. Who asks is told by the robot with its hand up. */
const WAIT_TEXT: Record<WaitKind, string> = {
  careful: '위험한 명령 확인',
  command: '허락을 기다려요',
  question: '답을 기다려요',
  stuck: '막혔어요',
  ready: '결과를 봐 주세요',
  plan: '계획을 봐 주세요',
};

/** One line on how a session stands. */
export function standing(state: UiState, x: SessionMeta, now: SessionNow | undefined): { text: string; tone: '' | 'on' | 'warn' | 'err' } {
  const nameOf = (id: string | undefined) => state.config?.profiles.find((p) => p.id === id)?.name ?? 'AI';
  if (now?.wait) return { text: WAIT_TEXT[now.wait.kind], tone: now.wait.kind === 'careful' ? 'err' : 'warn' };
  const at = Object.entries(now?.agents ?? {});
  const works = at.filter(([, a]) => a.doing === 'work');
  if (now?.job && works.length) return { text: now.job.step === 1 ? `작업 ${now.job.parts.length}개 중 ${now.job.done}개 끝남` : now.job.step === 2 ? '합쳐서 확인하는 중' : '계획을 짜는 중', tone: 'on' };
  if (works.length) return { text: works.length > 1 ? `AI ${works.length}명이 일하는 중` : `${nameOf(works[0][0])} 일하는 중`, tone: 'on' };
  if (now?.job?.stopped) return { text: '하던 중에 멈췄어요', tone: '' };
  if (at.some(([, a]) => a.doing === 'error')) return { text: '오류로 멈췄어요', tone: 'err' };
  return { text: x.count ? ago(x.updatedAt) : '아직 비어 있어요', tone: '' };
}

/** Where each session is, by id. It stays there: people find a place again by where it was. */
function usePlaces(project: string, list: SessionMeta[], wanted: { current: Place | null }): Map<string, Place> {
  const name = `ai-de.map:${project}`;
  const kept = useRef<{ name: string; at: Record<string, Place> }>({ name: '', at: {} });
  return useMemo(() => {
    if (kept.current.name !== name) {
      let at = {};
      try {
        at = JSON.parse(localStorage.getItem(name) ?? '{}');
      } catch {
        /* kept badly: placed anew */
      }
      kept.current = { name, at };
    }
    const out = new Map<string, Place>();
    const taken = new Set<string>();
    const put = (id: string, p: Place) => {
      out.set(id, p);
      taken.add(key(p));
    };
    for (const x of list) {
      const p = kept.current.at[x.id];
      if (Array.isArray(p) && p.length === 2 && p.every(Number.isInteger) && !taken.has(key(p))) put(x.id, p);
    }
    let changed = false;
    for (const x of [...list].sort((a, b) => a.createdAt - b.createdAt)) {
      if (out.has(x.id)) continue;
      const w = wanted.current;
      wanted.current = null;
      put(x.id, w && !taken.has(key(w)) ? w : next([...out.values()]));
      changed = true;
    }
    if (changed) {
      kept.current.at = Object.fromEntries(out);
      localStorage.setItem(name, JSON.stringify(kept.current.at));
    }
    return out;
  }, [name, list.map((x) => x.id).join()]);
}

const NEAREST = 1.7;
const FARTHEST = 0.24;
const hold = (z: number, min = FARTHEST, max = NEAREST) => Math.min(max, Math.max(min, z));
/** Looked at as a whole, or one session: kept so when the window changes. free: as the user has moved it. */
type Aim = 'all' | 'one' | 'free';

export interface MapProps {
  /** The conversation is open beside the map. */
  open: boolean;
  onOpen: (id: string, agentId?: string) => void;
  /** Begins one at a place of the map; `from`: it takes over what was said in that session. */
  onNew: (place: Place, from?: SessionMeta) => void;
  /** The place the next new session goes to. */
  wanted: { current: Place | null };
}

export function SessionMap({ open, onOpen, onNew, wanted }: MapProps) {
  const { state } = useApp();
  const { menu } = useSessionActs();
  const all = state.sessions?.list ?? [];
  const activeId = state.sessions?.activeId;
  // One that was never used is no room yet, but the dotted place where the first one begins.
  const first = all.length === 1 && !all[0].count && !open ? all[0] : undefined;
  const places = usePlaces(state.room?.projectDir ?? '', all, wanted);
  /** The dotted place under the mouse: its sign lies over it, in another layer. */
  const [over, setOver] = useState('');
  const [asked, setAsked] = useState<{ place: Place; anchor: HTMLElement } | null>(null);

  const rooms = all.map((x) => {
    const now = nowIn(state, x);
    const place = places.get(x.id)!;
    const asleep = isAsleep(x, now);
    const cast = castIn(state, x);
    const listeners = now?.quiet ?? x.cast?.listenerIds ?? [];
    const look: RoomLook = {
      seats: cast.map((p) => ({ id: p.id, name: p.name, color: p.color, icon: agentIcon(p), doing: now?.agents[p.id]?.doing ?? 'rest', quiet: listeners.includes(p.id) || undefined, note: now?.agents[p.id]?.note })),
      wait: now?.wait?.kind,
      board: now?.job?.parts,
      asleep,
      open: open && x.id === activeId,
    };
    return { x, now, place, look, at: middle(place), says: standing(state, x, now) };
  });
  // The nearer room is drawn over the one behind it.
  rooms.sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0]);
  const free = first ? [] : edge([...places.values()]);

  // ---------------------------------------------------------------- the camera
  // It moves outside React: a drag redraws nothing, it only shifts what is there.
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const art = useRef<MapCanvas | null>(null);
  useLayoutEffect(() => {
    const a = (art.current = new MapCanvas(canvas.current!));
    return () => a.dispose();
  }, []);
  useLayoutEffect(() => {
    const lit = (p: Place) => over === key(p) || (!!asked && key(asked.place) === key(p));
    art.current!.show({
      rooms: first ? [] : rooms.map((r) => ({ id: r.x.id, at: r.at, look: r.look })),
      free: first ? [{ key: first.id, at: middle(places.get(first.id)!), on: true }] : free.map((p) => ({ key: key(p), at: middle(p), on: lit(p) })),
      // A session that went on from the one next to it.
      ways: rooms.flatMap((r) => {
        const from = rooms.find((o) => o.x.id === r.x.from);
        return from && around(from.place).some((p) => key(p) === key(r.place)) ? [[from.at, r.at] as const] : [];
      }),
    });
  });
  const signs = useRef<HTMLDivElement>(null);
  const cam = useRef<Camera>({ x: 0, y: 0, z: 1 });
  const aim = useRef<Aim>('all');
  const flight = useRef(0);

  const show = (c: Camera) => {
    cam.current = c;
    art.current?.move(c);
    const s = signs.current;
    if (s) {
      // On whole dots of the screen, as the canvas is when it is still.
      const d = devicePixelRatio;
      s.style.transform = `translate(${Math.round(c.x * d) / d}px,${Math.round(c.y * d) / d}px)`;
      s.style.setProperty('--z', c.z.toFixed(4));
    }
    box.current?.classList.toggle('far', c.z < FAR);
    box.current?.classList.toggle('near', c.z >= 0.85);
  };
  const fly = (to: Camera, quick = false) => {
    cancelAnimationFrame(flight.current);
    const from = cam.current;
    if (quick || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return show(to);
    const start = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / 320);
      const e = 1 - (1 - k) ** 3;
      // The zoom goes by factors, and what is in the middle keeps its way: otherwise it swings out to the side.
      const z = from.z * (to.z / from.z) ** e;
      const share = Math.abs(to.z - from.z) < 1e-4 ? e : (z - from.z) / (to.z - from.z);
      show({ z, x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
      if (k < 1) flight.current = requestAnimationFrame(step);
      else art.current?.settle();
      // Now, not with the next frame: the signs have moved already.
      art.current?.draw();
    };
    flight.current = requestAnimationFrame(step);
  };
  /** The camera that has these places in view; what lies around them shows as far as there is room. */
  const around0 = (list: [number, number][], max: number, pad: number): Camera | undefined => {
    const el = box.current;
    if (!el?.clientWidth || !el.clientHeight) return undefined;
    const [w, h] = [el.clientWidth, el.clientHeight];
    const pts = list.length ? list : [[0, 0]];
    const x0 = Math.min(...pts.map((p) => p[0])) + BOX.left;
    const x1 = Math.max(...pts.map((p) => p[0])) + BOX.right;
    const y0 = Math.min(...pts.map((p) => p[1])) + BOX.top;
    const y1 = Math.max(...pts.map((p) => p[1])) + BOX.bottom;
    const z = hold(Math.min((w - pad) / (x1 - x0), (h - pad) / (y1 - y0)), 0.34, max);
    return { z, x: w / 2 - ((x0 + x1) / 2) * z, y: h / 2 - ((y0 + y1) / 2) * z };
  };
  const look = (quick = false) => {
    if (aim.current === 'free') return;
    const one = aim.current === 'one' ? rooms.find((r) => r.x.id === activeId) : undefined;
    const to = one ? around0([one.at], 1.3, 40) : around0(rooms.map((r) => r.at), 1.15, 90);
    if (to) fly(to, quick);
  };
  const latest = useRef(look);
  latest.current = look;

  const shape = rooms.map((r) => key(r.place)).join(' ');
  const began = useRef(false);
  useLayoutEffect(() => {
    aim.current = open ? 'one' : 'all';
    latest.current(!began.current);
    began.current = true;
  }, [open, open ? activeId : '', open ? '' : shape, state.room?.projectDir]);
  useLayoutEffect(() => {
    let size = '';
    const o = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = box.current!;
      const now = `${w} ${h}`;
      if (now === size) return;
      art.current!.resize(w, h);
      const was = size;
      size = now;
      // Opening a conversation narrows the map: that is flown, a window that is being resized is followed.
      // The first size may come late: a page behind another one starts without any.
      latest.current(!(was && was !== '0 0' && was.split(' ')[1] === now.split(' ')[1]));
      art.current!.draw();
    });
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);
  useEffect(() => () => cancelAnimationFrame(flight.current), []);

  // What the robots move by, a few times a second: nothing while nobody works or asks, or nobody looks.
  const moves = rooms.some((r) => r.look.seats.some((s) => s.doing === 'work' || s.doing === 'wait' || (s.quiet && !r.look.asleep)));
  useEffect(() => {
    if (!moves || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let n = 0;
    const t = setInterval(() => {
      if (document.hidden) return;
      n++;
      const tock = n % 8 >= 4;
      art.current?.step({ tick: n % 2 === 1, tock, wink: n % 23 === 0 });
      box.current?.classList.toggle('tock', tock);
    }, 230);
    return () => {
      clearInterval(t);
      art.current?.step({ tick: false, tock: false, wink: false });
      box.current?.classList.remove('tock');
    };
  }, [moves]);

  const zoom = (by: number, x = (box.current?.clientWidth ?? 0) / 2, y = (box.current?.clientHeight ?? 0) / 2, quick = false) => {
    const c = cam.current;
    const z = hold(c.z * by);
    aim.current = 'free';
    fly({ z, x: x - ((x - c.x) * z) / c.z, y: y - ((y - c.y) * z) / c.z }, quick);
  };
  const wheel = useRef(zoom);
  wheel.current = zoom;
  useEffect(() => {
    const el = box.current!;
    // Not passive, which React's are: the page must not scroll or zoom with it.
    const on = (e: WheelEvent) => {
      e.preventDefault();
      const b = el.getBoundingClientRect();
      wheel.current(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * (e.ctrlKey ? 0.01 : 0.0035)), e.clientX - b.left, e.clientY - b.top, true);
    };
    el.addEventListener('wheel', on, { passive: false });
    return () => el.removeEventListener('wheel', on);
  }, []);

  // One finger or the mouse moves the map, two fingers zoom it. What was a drag is no click.
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const dragged = useRef(false);
  const down = (e: Pointer) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (!fingers.current.size) dragged.current = false;
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const move = (e: Pointer) => {
    const was = fingers.current.get(e.pointerId);
    if (!was) return;
    // Let go outside the window.
    if (e.pointerType === 'mouse' && !e.buttons) return void fingers.current.delete(e.pointerId);
    const now = { x: e.clientX, y: e.clientY };
    if (!dragged.current) {
      if (Math.hypot(now.x - was.x, now.y - was.y) < 5) return;
      dragged.current = true;
      setAsked(null);
      cancelAnimationFrame(flight.current);
    }
    if (!box.current!.hasPointerCapture(e.pointerId)) box.current!.setPointerCapture(e.pointerId);
    aim.current = 'free';
    const other = [...fingers.current].find(([id]) => id !== e.pointerId)?.[1];
    const c = cam.current;
    if (other) {
      const b = box.current!.getBoundingClientRect();
      const by = Math.hypot(now.x - other.x, now.y - other.y) / Math.max(1, Math.hypot(was.x - other.x, was.y - other.y));
      zoom(by, (now.x + other.x) / 2 - b.left, (now.y + other.y) / 2 - b.top, true);
    } else show({ ...c, x: c.x + now.x - was.x, y: c.y + now.y - was.y });
    fingers.current.set(e.pointerId, now);
  };
  const up = (e: Pointer) => void fingers.current.delete(e.pointerId);

  // ---------------------------------------------------------------- what is drawn

  const byHand = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    const by: Record<string, [number, number]> = { ArrowLeft: [90, 0], ArrowRight: [-90, 0], ArrowUp: [0, 90], ArrowDown: [0, -90] };
    const d = by[e.key];
    if (d) {
      e.preventDefault();
      aim.current = 'free';
      const c = cam.current;
      show({ ...c, x: c.x + d[0], y: c.y + d[1] });
    } else if (e.key === '+' || e.key === '=') zoom(1.25);
    else if (e.key === '-') zoom(0.8);
    else if (e.key === '0') whole();
  };
  const whole = () => {
    aim.current = 'all';
    look();
  };
  const spot = ([x, y]: readonly [number, number]) => ({ '--x': `${x}px`, '--y': `${y}px` }) as CSSProperties;
  const near = asked ? around(asked.place).flatMap((p) => rooms.filter((r) => key(r.place) === key(p) && r.x.count > 0)) : [];
  const lit = (p: Place) => (over === key(p) || (asked && key(asked.place) === key(p)) ? ' on' : '');
  const under = (e: { clientX: number; clientY: number }) => {
    const b = box.current!.getBoundingClientRect();
    return art.current!.find(e.clientX - b.left, e.clientY - b.top);
  };

  return (
    <section
      ref={box}
      className="map"
      aria-label="세션 지도"
      tabIndex={-1}
      onKeyDown={byHand}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onClickCapture={(e) => {
        if (!dragged.current) return;
        dragged.current = false;
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <canvas
        ref={canvas}
        aria-hidden="true"
        onPointerMove={(e) => {
          if (e.pointerType !== 'mouse' || e.buttons) return;
          const hit = under(e);
          e.currentTarget.style.cursor = hit.room || hit.free ? 'pointer' : '';
          setOver(hit.free ?? '');
        }}
        onPointerLeave={() => setOver('')}
        onClick={(e) => {
          const hit = under(e);
          const id = hit.room ?? (first && hit.free);
          if (id) onOpen(id);
          else if (hit.free) box.current?.querySelector<HTMLElement>(`[data-free="${hit.free}"]`)?.click();
        }}
      />
      <div className="map-signs" ref={signs}>
        {first && (
          <button type="button" className="map-first" style={spot(middle(places.get(first.id)!))} onClick={() => onOpen(first.id)}>
            <Icon name="plus" size={22} />
            <b>첫 세션 시작하기</b>
            <span>AI들이 여기서 함께 일해요</span>
          </button>
        )}
        {!first &&
          rooms.map(({ x, at, look: l }) =>
            desksIn(l).map(({ seat: s, x: dx, y: dy, size }) => (
              <button
                key={`${x.id} ${s.id}`}
                type="button"
                className="map-seat"
                style={{ ...spot([at[0] + dx, at[1] + dy + SEAT_BOX.top * size]), '--w': `${(SEAT_BOX.right - SEAT_BOX.left) * size}px`, '--h': `${(SEAT_BOX.bottom - SEAT_BOX.top) * size}px` } as CSSProperties}
                aria-label={`${x.title}: ${s.name}${s.note ? `, ${s.note}` : ''}`}
                data-name={s.name}
                data-note={s.note ?? (s.quiet ? '듣고 있어요. 부르면 답해요' : l.asleep ? '한참 쉬고 있어요' : '쉬고 있어요')}
                onPointerEnter={() => art.current?.light(`${x.id} ${s.id}`)}
                onPointerLeave={() => art.current?.light('')}
                onClick={() => onOpen(x.id, s.id)}
              />
            )),
          )}
        {free.map((p) => (
          <button
            key={key(p)}
            type="button"
            data-free={key(p)}
            className={`map-new${lit(p)}`}
            style={spot(middle(p))}
            onPointerEnter={() => setOver(key(p))}
            onPointerLeave={() => setOver('')}
            aria-haspopup="menu"
            aria-label="새 세션"
            onClick={(e) => setAsked({ place: p, anchor: e.currentTarget })}
          >
            <Icon name="plus" size={20} />
            <span>새 세션</span>
          </button>
        ))}
        {!first &&
          rooms.map(({ x, at, look: l, says, now }) => (
            <div key={x.id} className={`map-sign ${says.tone}${l.open ? ' open' : ''}${l.asleep ? ' asleep' : ''}`} style={spot([at[0], at[1] + R * DEEP - 40])}>
              <button type="button" className="map-name" onClick={() => onOpen(x.id)} title={`${x.title}\n${now?.wait?.text ?? says.text}`} aria-current={l.open || undefined}>
                {says.tone && <i className="dot small" />}
                <b>{x.title}</b>
                {now?.job && says.tone === 'on' ? (
                  <span className="map-steps" aria-label={says.text}>
                    {STEPS.map((s, i) => (
                      <span key={s} className={i < now.job!.step ? 'ok' : i === now.job!.step ? 'on' : ''}>
                        <span>
                          {s}
                          {i === 1 && now.job!.step === 1 && ` ${now.job!.done}/${now.job!.parts.length}`}
                        </span>
                      </span>
                    ))}
                  </span>
                ) : (
                  <span className="says">
                    {says.tone && <i className="dot" />}
                    <span>{says.text}</span>
                  </span>
                )}
              </button>
              <MenuButton className="icon-btn map-more" title={`${x.title} 메뉴`} items={menu(x)} />
            </div>
          ))}
        {!first &&
          rooms.map(({ x, at, look: l }) =>
            desksIn(l).map(({ seat: s, x: dx, y: dy, size }) => (
              <span key={`${x.id} ${s.id}`} className="map-who" style={spot([at[0] + dx, at[1] + dy + 24 * size])} aria-hidden="true">
                {s.name}
                {s.quiet ? ' · 듣기' : ''}
                {l.seats.length > DESKS && s === l.seats[DESKS - 1] ? ` 외 ${l.seats.length - DESKS}` : ''}
              </span>
            )),
          )}
      </div>
      <Tip box={box} />
      <div className="map-zoom" onPointerDown={(e) => e.stopPropagation()}>
        <button type="button" className="icon-btn" title="가까이 (+)" aria-label="가까이" onClick={() => zoom(1.3)}>
          <Icon name="plus" />
        </button>
        <button type="button" className="icon-btn" title="멀리 (−)" aria-label="멀리" onClick={() => zoom(1 / 1.3)}>
          <Icon name="minus" />
        </button>
        <button type="button" className="icon-btn" title="모든 세션 보기 (0)" aria-label="모든 세션 보기" onClick={whole}>
          <Icon name="fit" />
        </button>
      </div>
      {asked && (
        <Popover anchor={asked.anchor} onClose={() => setAsked(null)} className="menu map-ask" label="새 세션" role="menu">
          <button
            type="button"
            role="menuitem"
            disabled={!canLeave(state)}
            onClick={() => {
              setAsked(null);
              onNew(asked.place);
            }}
          >
            <Icon name="plus" />
            <span className="menu-label">새로 시작</span>
          </button>
          {near.map((r) => (
            <button
              key={r.x.id}
              type="button"
              role="menuitem"
              disabled={!canLeave(state)}
              title={`「${r.x.title}」의 대화를 AI가 요약하고, 그 요약으로 시작해요`}
              onClick={() => {
                setAsked(null);
                onNew(asked.place, r.x);
              }}
            >
              <Icon name="reply" className="turned" />
              <span className="menu-label">「{r.x.title}」 이어받기</span>
            </button>
          ))}
          {!canLeave(state) && <div className="menu-text">AI가 답하는 중에는 만들 수 없어요</div>}
        </Popover>
      )}
    </section>
  );
}

/** What the AI under the mouse does. */
function Tip({ box }: { box: { current: HTMLDivElement | null } }) {
  const [tip, setTip] = useState<{ x: number; y: number; name: string; note: string } | null>(null);
  useEffect(() => {
    const el = box.current!;
    const over = (e: Event) => {
      const seat = (e.target as Element).closest?.<HTMLElement>('.map-seat');
      // A click gives the focus too: only the keyboard's is meant here.
      if (!seat || (e.type === 'focusin' && !seat.matches(':focus-visible'))) return setTip(null);
      const [a, b] = [seat.getBoundingClientRect(), el.getBoundingClientRect()];
      setTip({ x: Math.max(110, Math.min(b.width - 110, a.left + a.width / 2 - b.left)), y: a.top - b.top, name: seat.dataset.name ?? '', note: seat.dataset.note ?? '' });
    };
    const out = () => setTip(null);
    el.addEventListener('pointerover', over);
    el.addEventListener('focusin', over);
    for (const t of ['pointerdown', 'pointerleave', 'wheel', 'click']) el.addEventListener(t, out);
    return () => {
      el.removeEventListener('pointerover', over);
      el.removeEventListener('focusin', over);
      for (const t of ['pointerdown', 'pointerleave', 'wheel', 'click']) el.removeEventListener(t, out);
    };
  }, []);
  if (!tip) return null;
  return (
    <div className="map-tip" style={{ left: tip.x, top: tip.y }} role="status">
      <b>{tip.name}</b> {tip.note}
      <span>누르면 말을 걸어요</span>
    </div>
  );
}
