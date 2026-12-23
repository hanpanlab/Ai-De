// The sessions as a map. Each folder is a sector: a floor of its own, on which its sessions are rooms side by side, with their
// AIs at their desks and about, and a dotted place for a new one. The map only shows and leads there; what is decided is
// decided in the conversation. It is drawn on canvases (mapcanvas.ts); what has words lies over it as real buttons, and each
// robot has one too, so the keyboard and a screen reader reach them all.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as Pointer } from 'react';
import type { SessionNow, WaitKind } from '../core/now';
import { around, DEEP, edge, key, middle, next, R, type Place } from './hex';
import { Icon } from './icons';
import { FAR, MapCanvas, NEAR, STEP, type Camera, type Hit } from './mapcanvas';
import { MenuButton, Popover } from './Menu';
import { MINI, SEAT_BOX, type RoomLook } from './roomart';
import { DESKS, planAt, planFor } from './roomplans';
import { AROUND, COLORS, hueOf } from './sectorart';
import { lotFor, meets, settle, type Lot, type XY } from './sectors';
import { canLeave, castIn, isAsleep, nowIn, sectorsOf, useSessionActs } from './sessions';
import type { SectorState, SessionMeta, UiState } from './store';
import { ago, agentIcon, folderName, useApp } from './util';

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

/** A place of the map: in which folder's sector it is, and where there. */
export interface Spot {
  dir: string;
  place: Place;
}
interface Sector extends SectorState {
  /** Where each session is, by id. It stays there: people find a place again by where it was. */
  places: Map<string, Place>;
  /** Where the next one goes. */
  free: Place;
  lot: Lot;
}

const kept = <T,>(name: string): Record<string, T> => {
  try {
    const v = JSON.parse(localStorage.getItem(name) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    // Kept badly: placed anew.
    return {};
  }
};
const inWorld = (l: Lot, p: Place): XY => [middle(p)[0] + l.x, middle(p)[1] + l.y];

function useSectors(list: SectorState[], wanted: { current: Spot | null }): Sector[] {
  return useMemo(() => {
    const lots = kept<Lot>('ai-de.sectors');
    // First where all of them are, then where the new ones go: not up to another folder's sector.
    const out = list.map((s) => {
      const was = kept<Place>(`ai-de.map:${s.dir}`);
      const places = new Map<string, Place>();
      const used = new Set<string>();
      for (const x of s.list) {
        const p = was[x.id];
        if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isInteger) || used.has(key(p))) continue;
        places.set(x.id, p);
        used.add(key(p));
      }
      return { ...s, places, was, free: undefined as Place | undefined, lot: lots[s.dir] as Lot | undefined };
    });
    // The oldest first, whichever folder is open: when two get in each other's way the later one moves.
    out.sort((a, b) => (a.lot?.hue ?? 99) - (b.lot?.hue ?? 99));
    for (const s of out) {
      const others = out.filter((o) => o !== s && o.lot).flatMap((o) => [...o.places.values(), ...(o.free ? [o.free] : [])].map((p) => inWorld(o.lot!, p)));
      const may = (p: Place) => !s.lot || !meets(inWorld(s.lot, p), others);
      for (const x of [...s.list].sort((a, b) => a.createdAt - b.createdAt)) {
        if (s.places.has(x.id)) continue;
        const w = wanted.current?.dir === s.dir ? wanted.current.place : undefined;
        if (w) wanted.current = null;
        const taken = [...s.places.values()];
        s.places.set(x.id, w && !taken.some((p) => key(p) === key(w)) ? w : next(taken, may));
      }
      s.free = next([...s.places.values()], may);
      const now = JSON.stringify(Object.fromEntries(s.places));
      if (now !== JSON.stringify(s.was)) localStorage.setItem(`ai-de.map:${s.dir}`, now);
    }
    const now = settle(out.map((s) => ({ dir: s.dir, cells: [...s.places.values(), s.free!] })), lots, COLORS);
    const all = JSON.stringify({ ...lots, ...now });
    if (all !== JSON.stringify(lots)) localStorage.setItem('ai-de.sectors', all);
    return out.map(({ dir, list: l, places, free }) => ({ dir, list: l, places, free: free!, lot: now[dir] })).sort((a, b) => a.lot.hue - b.lot.hue);
  }, [list.map((s) => `${s.dir}:${s.list.map((x) => x.id).join()}`).join('|')]);
}

const NEAREST = 1.7;
const FARTHEST = 0.24;
const hold = (z: number, min = FARTHEST, max = NEAREST) => Math.min(max, Math.max(min, z));
/** Looked at as a whole, one session, or the sector of a folder: kept so when the window changes. free: as the user has moved it. */
type Aim = 'all' | 'one' | 'free' | { dir: string };
/** The robots that rest stand still when nobody has touched the window for so long. */
const WATCHED = 2 * 60_000;
/** Where a session's sign ends, below the middle of its room: in its front corner, off the rooms below. */
const SIGN = R * DEEP - 4;

export interface MapProps {
  /** The conversation is open beside the map. */
  open: boolean;
  onOpen: (dir: string, id: string, agentId?: string) => void;
  /** Begins one at a place of the map; `from`: it takes over what was said in that session. */
  onNew: (spot: Spot, from?: SessionMeta) => void;
  /** Another folder is to be opened. */
  onFolder: () => void;
  /** The place the next new session goes to. */
  wanted: { current: Spot | null };
}

export function SessionMap({ open, onOpen, onNew, onFolder, wanted }: MapProps) {
  const { state } = useApp();
  const { menu } = useSessionActs();
  const here = state.room?.projectDir ?? '';
  const activeId = state.sessions?.activeId;
  const list = sectorsOf(state);
  const sectors = useSectors(list, wanted);
  // One that was never used is no room yet, but the dotted place where the first one begins.
  const only = sectors.length === 1 && list[0].list.length === 1 ? list[0].list[0] : undefined;
  const first = only && !only.count && !open ? only : undefined;
  /** The dotted place under the mouse: its sign lies over it, in another layer. */
  const [over, setOver] = useState('');
  const [asked, setAsked] = useState<{ spot: Spot; anchor: HTMLElement } | null>(null);
  const [tip, setTip] = useState<{ room: string; agent: string } | null>(null);

  const rooms = sectors.flatMap((s) =>
    // As the state has them now: only their number and their places are kept.
    list.find((o) => o.dir === s.dir)!.list.map((x) => {
      const now = nowIn(state, x);
      const place = s.places.get(x.id)!;
      const asleep = isAsleep(x, now);
      const cast = castIn(state, x);
      const listeners = now?.quiet ?? x.cast?.listenerIds ?? [];
      const look: RoomLook = {
        seats: cast.map((p) => {
          const does = now?.agents[p.id];
          return { id: p.id, name: p.name, color: p.color, icon: agentIcon(p), doing: does?.doing ?? 'rest', quiet: listeners.includes(p.id) || undefined, note: does?.note, with: does?.with };
        }),
        wait: now?.wait?.kind,
        board: now?.job?.parts,
        asleep,
        open: open && x.id === activeId,
      };
      const plan = planAt(place, s.lot.hue);
      return { x, dir: s.dir, now, place, look, plan, at: inWorld(s.lot, place), says: standing(state, x, now), desks: planFor(plan, look.seats.length, !!look.board).desks };
    }),
  );
  // The nearer room is drawn over the one behind it.
  rooms.sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0]);
  /** Where a new session can go: the one on the floor, and those around it, which show under the mouse. */
  const free = first
    ? []
    : sectors.flatMap((s) => {
        const others = sectors.filter((o) => o !== s).flatMap((o) => [...o.places.values(), o.free].map((p) => inWorld(o.lot, p)));
        const around = edge([...s.places.values()]).filter((p) => key(p) !== key(s.free) && !meets(inWorld(s.lot, p), others));
        return [s.free, ...around].map((place, i) => ({ key: `${s.dir} ${key(place)}`, dir: s.dir, place, at: inWorld(s.lot, place), hue: i ? s.lot.hue : undefined }));
      });
  /** Where one more folder would lie: only next to others, a single one has the whole map. */
  const more = useMemo(() => (sectors.length > 1 ? lotFor([[0, 0]], sectors.flatMap((s) => [...s.places.values(), s.free].map((p) => inWorld(s.lot, p)))) : undefined), [sectors]);

  // ---------------------------------------------------------------- the camera
  // It moves outside React: a drag redraws nothing, it only shifts what is there.
  const box = useRef<HTMLDivElement>(null);
  const ground = useRef<HTMLCanvasElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const art = useRef<MapCanvas | null>(null);
  useLayoutEffect(() => {
    const a = (art.current = new MapCanvas(ground.current!, canvas.current!, !matchMedia('(prefers-reduced-motion: reduce)').matches));
    return () => a.dispose();
  }, []);
  useLayoutEffect(() => {
    art.current!.show({
      sectors: sectors.map((s) => ({
        at: [s.lot.x, s.lot.y],
        hue: s.lot.hue,
        cells: first
          ? [{ at: s.places.get(first.id)!, free: true }]
          : [
              ...rooms
                .filter((r) => r.dir === s.dir)
                .map(({ place, look: l, plan }) => ({ at: place, works: l.seats.some((x) => x.doing === 'work'), asleep: l.asleep, open: l.open, wait: l.wait, rug: planFor(plan, l.seats.length, !!l.board).rug })),
              { at: s.free, free: true },
            ],
      })),
      rooms: first ? [] : rooms.map((r) => ({ id: r.x.id, at: r.at, look: r.look, plan: r.plan })),
      free: [...(first ? [{ key: first.id, at: inWorld(sectors[0].lot, sectors[0].places.get(first.id)!) }] : free.map(({ key, at, hue }) => ({ key, at, hue }))), ...(more ? [{ key: 'more', at: [more.x, more.y] as const, hue: 0, always: true }] : [])],
      // A session that went on from the one next to it.
      ways: rooms.flatMap((r) => {
        const from = rooms.find((o) => o.dir === r.dir && o.x.id === r.x.from);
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
    box.current?.classList.toggle('near', c.z >= NEAR);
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
  const around0 = (list: XY[], max: number, pad: number): Camera | undefined => {
    const el = box.current;
    if (!el?.clientWidth || !el.clientHeight) return undefined;
    const [w, h] = [el.clientWidth, el.clientHeight];
    const pts = list.length ? list : [[0, 0] as const];
    const x0 = Math.min(...pts.map((p) => p[0])) - AROUND.side;
    const x1 = Math.max(...pts.map((p) => p[0])) + AROUND.side;
    const y0 = Math.min(...pts.map((p) => p[1])) - AROUND.top;
    const y1 = Math.max(...pts.map((p) => p[1])) + AROUND.bottom;
    // Above the highest floor its sign needs room, in the same size whatever the zoom.
    const z = hold(Math.min((w - pad) / (x1 - x0), (h - pad - 46) / (y1 - y0)), 0.3, max);
    return { z, x: w / 2 - ((x0 + x1) / 2) * z, y: (h + 46) / 2 - ((y0 + y1) / 2) * z };
  };
  const look = (quick = false) => {
    const a = aim.current;
    if (a === 'free') return;
    const one = a === 'one' ? rooms.find((r) => r.x.id === activeId) : undefined;
    const cells = (s: Sector) => (first ? [...s.places.values()] : [...s.places.values(), s.free]).map((p) => inWorld(s.lot, p));
    const some = typeof a === 'object' ? sectors.filter((s) => s.dir === a.dir) : [];
    const to = one ? around0([one.at], 1.35, 10) : some.length ? around0(some.flatMap(cells), 1.3, 24) : around0([...sectors.flatMap(cells), ...(more ? [[more.x, more.y] as const] : [])], 1.3, 24);
    if (to) fly(to, quick);
  };
  const latest = useRef(look);
  latest.current = look;

  const shape = sectors.map((s) => `${s.lot.x},${s.lot.y} ${[...s.places.values(), s.free].map(key).join(' ')}`).join('|');
  const began = useRef(false);
  useLayoutEffect(() => {
    aim.current = open ? 'one' : 'all';
    latest.current(!began.current);
    began.current = true;
    // Another folder is another place of the same map, unless it is the only one on it.
  }, [open, open ? activeId : '', open ? '' : shape, sectors.length > 1 ? '' : here]);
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

  // What the robots move by: a few times a second while hands move, more often while somebody walks. Nothing while the map is
  // not to be seen, and those that rest stand still once nobody is there to look.
  const mouse = useRef<{ x: number; y: number } | null>(null);
  const touched = useRef(Date.now());
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const seen = () => (touched.current = Date.now());
    const kinds = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const;
    for (const k of kinds) window.addEventListener(k, seen, { passive: true });
    let last = performance.now();
    let t = 0;
    const on = () => {
      const now = performance.now();
      const about = Date.now() - touched.current < WATCHED;
      let wait = 1000;
      if (!document.hidden && box.current?.clientWidth) {
        const { tock, walks } = art.current!.step(Math.min(300, now - last), about);
        box.current.classList.toggle('tock', tock);
        // Somebody may have walked under the mouse, or away from it.
        if (mouse.current) hover.current(mouse.current);
        wait = walks ? STEP : 3 * STEP;
      }
      last = now;
      t = window.setTimeout(on, wait);
    };
    t = window.setTimeout(on, STEP);
    return () => {
      clearTimeout(t);
      for (const k of kinds) window.removeEventListener(k, seen);
    };
  }, []);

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
  const spot = ([x, y]: XY) => ({ '--x': `${x}px`, '--y': `${y}px` }) as CSSProperties;
  const near = asked ? around(asked.spot.place).flatMap((p) => rooms.filter((r) => r.dir === asked.spot.dir && key(r.place) === key(p) && r.x.count > 0)) : [];
  const askedAt = asked ? `${asked.spot.dir} ${key(asked.spot.place)}` : '';
  const lit = (k: string) => (over === k || askedAt === k ? ' on' : '');
  const under = (e: { x: number; y: number }): Hit => {
    const b = box.current!.getBoundingClientRect();
    return art.current!.find(e.x - b.left, e.y - b.top);
  };
  const hover = useRef<(at: { x: number; y: number }) => void>(() => undefined);
  hover.current = (at) => {
    const hit = under(at);
    art.current!.light(askedAt && !hit.free ? { ...hit, free: askedAt } : hit);
    canvas.current!.style.cursor = hit.room || hit.free ? 'pointer' : '';
    setOver(hit.free ?? '');
    setTip((was) => (!hit.agent ? null : was?.room === hit.room && was?.agent === hit.agent ? was : { room: hit.room!, agent: hit.agent }));
  };
  const leave = () => {
    mouse.current = null;
    art.current?.light({ free: askedAt || undefined });
    setOver('');
    setTip(null);
  };
  const aimAt = (dir?: string) => {
    aim.current = dir ? { dir } : 'all';
    look();
  };
  const dirOf = (id: string) => rooms.find((r) => r.x.id === id)?.dir ?? here;
  const told = tip && rooms.find((r) => r.x.id === tip.room);
  const who = told && told.look.seats.find((s) => s.id === tip.agent);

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
      <canvas ref={ground} aria-hidden="true" />
      <canvas
        ref={canvas}
        aria-hidden="true"
        onPointerMove={(e) => {
          if (e.pointerType !== 'mouse' || e.buttons) return;
          mouse.current = { x: e.clientX, y: e.clientY };
          hover.current(mouse.current);
        }}
        onPointerLeave={leave}
        onPointerDown={() => setTip(null)}
        onClick={(e) => {
          const hit = under({ x: e.clientX, y: e.clientY });
          const id = hit.room ?? (first && hit.free);
          if (id) onOpen(dirOf(id), id, hit.agent);
          else if (hit.free) [...box.current!.querySelectorAll<HTMLElement>('[data-free]')].find((b) => b.dataset.free === hit.free)?.click();
        }}
      />
      <div className="map-signs" ref={signs}>
        {!first &&
          sectors.map((s) => {
            const cells = [...s.places.values(), s.free].map((p) => inWorld(s.lot, p));
            const top = Math.min(...cells.map((c) => c[1]));
            const left = Math.min(...cells.filter((c) => c[1] === top).map((c) => c[0]));
            const mine = rooms.filter((r) => r.dir === s.dir);
            const [works, waits] = [mine.filter((r) => r.look.seats.some((x) => x.doing === 'work')).length, mine.filter((r) => r.now?.wait).length];
            return (
              <button
                key={s.dir}
                type="button"
                className={`map-sector${s.dir === here ? ' here' : ''}`}
                style={{ ...spot([left - AROUND.side + 26, top - R * DEEP * 0.78 - 34]), '--edge': hueOf(s.lot.hue).edge, '--floor': hueOf(s.lot.hue).floor } as CSSProperties}
                title={`${s.dir}\n누르면 이 섹터만 크게 봐요`}
                onClick={() => aimAt(s.dir)}
              >
                <b>
                  <Icon name="folder" size={15} />
                  {folderName(s.dir)}
                </b>
                <span>{[`세션 ${s.places.size}`, works && `일하는 중 ${works}`, waits && `기다림 ${waits}`].filter(Boolean).join(' · ')}</span>
              </button>
            );
          })}
        {first && (
          <button type="button" className="map-first" style={spot(inWorld(sectors[0].lot, sectors[0].places.get(first.id)!))} onClick={() => onOpen(here, first.id)}>
            <Icon name="plus" size={22} />
            <b>첫 세션 시작하기</b>
            <span>AI들이 여기서 함께 일해요</span>
          </button>
        )}
        {!first &&
          rooms.map(({ x, dir, at, look: l, desks }) =>
            // At its desk, wherever it walks about: this one is for the keyboard, the mouse finds the robot itself.
            l.seats.slice(0, DESKS).map((s, n) => (
              <button
                key={`${x.id} ${s.id}`}
                type="button"
                className="map-seat"
                style={{ ...spot([at[0] + desks[n].x, at[1] + desks[n].y + SEAT_BOX.top * MINI]), '--w': `${(SEAT_BOX.right - SEAT_BOX.left) * MINI}px`, '--h': `${(SEAT_BOX.bottom - SEAT_BOX.top) * MINI}px` } as CSSProperties}
                aria-label={`${x.title}: ${s.name}${s.note ? `, ${s.note}` : ''}`}
                onFocus={(e) => e.currentTarget.matches(':focus-visible') && setTip({ room: x.id, agent: s.id })}
                onBlur={() => setTip(null)}
                onClick={() => onOpen(dir, x.id, s.id)}
              />
            )),
          )}
        {free.map((f) => (
          <button
            key={f.key}
            type="button"
            data-free={f.key}
            className={`map-new${f.hue === undefined ? '' : ' beyond'}${lit(f.key)}`}
            style={{ ...spot(f.at), '--edge': hueOf(f.hue ?? sectors.find((s) => s.dir === f.dir)!.lot.hue).edge } as CSSProperties}
            onPointerEnter={() => setOver(f.key)}
            onFocus={() => art.current?.light({ free: f.key })}
            onBlur={() => art.current?.light({})}
            aria-haspopup="menu"
            aria-label={`${folderName(f.dir)}에 새 세션`}
            onClick={(e) => setAsked({ spot: { dir: f.dir, place: f.place }, anchor: e.currentTarget })}
          >
            <Icon name="plus" size={20} />
            <span>새 세션</span>
          </button>
        ))}
        {more && (
          <button type="button" data-free="more" className={`map-new more${lit('more')}`} style={spot([more.x, more.y])} onPointerEnter={() => setOver('more')} onClick={onFolder} title="다른 폴더를 열면 새 섹터가 생겨요">
            <Icon name="folder" size={19} />
            <span>새 섹터</span>
          </button>
        )}
        {!first &&
          rooms.map(({ x, dir, at, look: l, says, now }) => (
            <div key={x.id} className={`map-sign ${says.tone}${l.open ? ' open' : ''}${l.asleep ? ' asleep' : ''}`} style={spot([at[0], at[1] + SIGN])}>
              <button type="button" className="map-name" onClick={() => onOpen(dir, x.id)} title={`${x.title}\n${now?.wait?.text ?? says.text}`} aria-current={l.open || undefined}>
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
                    <span>
                      {says.text}
                      {l.seats.length > DESKS && ` · AI ${l.seats.length}명`}
                    </span>
                  </span>
                )}
              </button>
              {/* The server knows what to do with those of the open folder only. */}
              {dir === here && <MenuButton className="icon-btn map-more" title={`${x.title} 메뉴`} items={menu(x)} />}
            </div>
          ))}
      </div>
      {sectors.length > 1 && (
        <nav className="map-sectors" aria-label="섹터" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" onClick={() => aimAt()}>
            전체
          </button>
          {sectors.map((s) => {
            const waits = rooms.filter((r) => r.dir === s.dir && r.now?.wait).length;
            return (
              <button key={s.dir} type="button" title={s.dir} onClick={() => aimAt(s.dir)}>
                <i style={{ background: hueOf(s.lot.hue).edge }} />
                {folderName(s.dir)}
                {waits > 0 && <em aria-label={`기다리는 세션 ${waits}개`}>{waits}</em>}
              </button>
            );
          })}
        </nav>
      )}
      {who && <Tip art={art} box={box} at={tip!} name={who.name} note={who.note ?? (who.quiet ? '듣고 있어요. 부르면 답해요' : told!.look.asleep ? '한참 쉬고 있어요' : '쉬고 있어요')} />}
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
              onNew(asked.spot);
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
                onNew(asked.spot, r.x);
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

/** What the AI under the mouse does, over its head. */
function Tip({ art, box, at, name, note }: { art: { current: MapCanvas | null }; box: { current: HTMLDivElement | null }; at: { room: string; agent: string }; name: string; note: string }) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = art.current?.headOf(at.room, at.agent);
    if (!p || !el.current) return;
    const w = box.current!.clientWidth;
    el.current.style.left = `${Math.max(110, Math.min(w - 110, p[0]))}px`;
    el.current.style.top = `${p[1]}px`;
  });
  return (
    <div className="map-tip" ref={el} role="status">
      <b>{name}</b> {note}
      <span>누르면 말을 걸어요</span>
    </div>
  );
}
