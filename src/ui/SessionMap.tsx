// The sessions as a map: a board on which one sees at a glance who works and who waits. Each folder is a sector, a floor of
// its own on which its sessions are rooms side by side, with their AIs at the desks. The map only shows and leads there:
// a new session starts from the box below it, what is old is found by its name, and what is decided is decided in the
// conversation. It is drawn on canvases (mapcanvas.ts); what has words lies over it as real buttons, and each robot has one
// too, so the keyboard and a screen reader reach them all.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as Pointer } from 'react';
import { isOld } from '../core/now';
import { around, DEEP, joined, key, middle, next, R, type Place } from './hex';
import { Icon } from './icons';
import { FAR, MapCanvas, NEAR, STEP, type Camera, type Hit } from './mapcanvas';
import { PastSessions, SessionLists, StartBox } from './MapPanels';
import { MenuButton } from './Menu';
import { MINI, SEAT_BOX, type RoomLook } from './roomart';
import { DESKS, planAt, planFor } from './roomplans';
import { AROUND, COLORS, hueOf } from './sectorart';
import { meets, settle, type Lot, type XY } from './sectors';
import { castIn, foldOld, nowIn, sectorsOf, standing, urgency, useSessionActs } from './sessions';
import type { SectorState } from './store';
import { nth } from '../core/twins';
import { agentIcon, folderName, useApp } from './util';

const STEPS = ['계획', '작업', '확인', '합치기'];

interface Sector extends SectorState {
  /** Where each session is, by id. It stays there: people find a place again by where it was. */
  places: Map<string, Place>;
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

function useSectors(list: SectorState[]): Sector[] {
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
      // One in the middle has gone, and the floor would be in pieces: the smaller ones move up.
      const floor = new Set(joined([...places.values()]).map(key));
      for (const [id, p] of places) if (!floor.has(key(p))) places.delete(id);
      return { ...s, places, was, lot: lots[s.dir] as Lot | undefined };
    });
    // The oldest first, whichever folder is open: when two get in each other's way the later one moves.
    out.sort((a, b) => (a.lot?.hue ?? 99) - (b.lot?.hue ?? 99));
    for (const s of out) {
      const others = out.filter((o) => o !== s && o.lot).flatMap((o) => [...o.places.values()].map((p) => inWorld(o.lot!, p)));
      const may = (p: Place) => !s.lot || !meets(inWorld(s.lot, p), others);
      for (const x of [...s.list].sort((a, b) => a.createdAt - b.createdAt))
        // One that goes on from another lies next to it.
        if (!s.places.has(x.id)) s.places.set(x.id, next([...s.places.values()], may, x.from ? s.places.get(x.from) : undefined));
      const now = JSON.stringify(Object.fromEntries(s.places));
      if (now !== JSON.stringify(s.was)) localStorage.setItem(`ai-de.map:${s.dir}`, now);
    }
    const now = settle(out.map((s) => ({ dir: s.dir, cells: [...s.places.values()] })), lots, COLORS);
    const all = JSON.stringify({ ...lots, ...now });
    if (all !== JSON.stringify(lots)) localStorage.setItem('ai-de.sectors', all);
    return out.map(({ dir, list: l, places }) => ({ dir, list: l, places, lot: now[dir] })).sort((a, b) => a.lot.hue - b.lot.hue);
  }, [list.map((s) => `${s.dir}:${s.list.map((x) => x.id).join()}`).join('|')]);
}

const NEAREST = 1.7;
const FARTHEST = 0.18;
const hold = (z: number, min = FARTHEST, max = NEAREST) => Math.min(max, Math.max(min, z));
/** Looked at as a whole, one session, or the sector of a folder: kept so when the window changes. free: as the user has moved it. */
type Aim = 'all' | 'one' | 'free' | { dir: string };
/** Where a session's sign ends, below the middle of its room: in its front corner, off the rooms below. */
const SIGN = R * DEEP - 4;

export interface MapProps {
  /** The conversation is open beside the map. */
  open: boolean;
  onOpen: (dir: string, id: string, agentId?: string) => void;
  /** A new session begins with this text; whether it did. */
  onStart: (dir: string, text: string, ids: string[]) => Promise<boolean>;
  /** Another folder is to be opened. */
  onFolder: () => void;
}

export function SessionMap({ open, onOpen, onStart, onFolder }: MapProps) {
  const { state } = useApp();
  const { menu } = useSessionActs();
  const here = state.room?.projectDir ?? '';
  const activeId = state.sessions?.activeId;
  const list = sectorsOf(state).map((s) => foldOld(state, s));
  const sectors = useSectors(list);
  // One that was never used: there is nothing to tell of it yet.
  const first = !open && list.length === 1 && list[0].list.length === 1 && !list[0].past.length && !list[0].list[0].count;
  const [tip, setTip] = useState<{ room: string; agent: string } | null>(null);

  const rooms = sectors.flatMap((s) =>
    // As the state has them now: only their number and their places are kept.
    list.find((o) => o.dir === s.dir)!.list.map((x) => {
      const now = nowIn(state, x);
      const place = s.places.get(x.id)!;
      const asleep = isOld(x, now);
      const cast = castIn(state, x);
      const listeners = now?.quiet ?? x.cast?.listenerIds ?? [];
      const look: RoomLook = {
        seats: cast.map((p) => {
          const does = now?.agents[p.id];
          return { id: p.id, name: p.name, color: p.color, icon: agentIcon(p), n: nth(p), doing: does?.doing ?? 'rest', quiet: listeners.includes(p.id) || undefined, note: does?.note, with: does?.with, leader: now?.job?.parts.some((j) => j.agentId === p.id) ? now.job.leaderId : undefined };
        }),
        wait: now?.wait?.kind,
        board: now?.job?.parts,
        asleep,
        open: open && x.id === activeId,
        fresh: first || undefined,
      };
      const plan = planAt(place, s.lot.hue);
      return { x, dir: s.dir, now, place, look, plan, at: inWorld(s.lot, place), says: standing(state, x, now), desks: planFor(plan, look.seats.length, !!look.board).desks };
    }),
  );
  // The nearer room is drawn over the one behind it.
  rooms.sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0]);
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
        cells: rooms
          .filter((r) => r.dir === s.dir)
          .map(({ place, look: l, plan }) => {
            const works = l.seats.some((x) => x.doing === 'work');
            return { at: place, works, idle: !works && !l.wait && !l.open && !first, open: l.open, wait: l.wait, rug: planFor(plan, l.seats.length, !!l.board).rug };
          }),
      })),
      rooms: rooms.map((r) => ({ id: r.x.id, at: r.at, look: r.look, plan: r.plan })),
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
  const lists = useRef<HTMLElement>(null);
  const starts = useRef<HTMLFormElement>(null);
  /** The camera that has these places in view, beside the list and above the box; what lies around them shows as far as there is room. */
  const around0 = (list: XY[], max: number, pad: number): Camera | undefined => {
    const el = box.current;
    if (!el?.clientWidth || !el.clientHeight) return undefined;
    const [w, h] = [el.clientWidth, el.clientHeight];
    const pts = list.length ? list : [[0, 0] as const];
    const x0 = Math.min(...pts.map((p) => p[0])) - AROUND.side;
    const x1 = Math.max(...pts.map((p) => p[0])) + AROUND.side;
    const y0 = Math.min(...pts.map((p) => p[1])) - AROUND.top;
    const y1 = Math.max(...pts.map((p) => p[1])) + AROUND.bottom;
    // What lies over the map. Hidden for want of room it has no size.
    const [l, s] = [lists.current, starts.current];
    // A folder's sign may reach out over the left end of its floor.
    const left = open || first ? 0 : 40 + (l?.offsetWidth ? l.offsetLeft + l.offsetWidth : 0);
    const low = !open && s ? h - s.offsetTop : 0;
    // Above the highest floor its sign needs room, in the same size whatever the zoom.
    const top = open ? 0 : 52;
    const z = hold(Math.min((w - left - pad) / (x1 - x0), (h - low - top - pad) / (y1 - y0)), FARTHEST, max);
    return { z, x: (w + left) / 2 - ((x0 + x1) / 2) * z, y: (h - low + top) / 2 - ((y0 + y1) / 2) * z };
  };
  const look = (quick = false) => {
    const a = aim.current;
    if (a === 'free') return;
    const one = a === 'one' ? rooms.find((r) => r.x.id === activeId) : undefined;
    const cells = (s: Sector) => [...s.places.values()].map((p) => inWorld(s.lot, p));
    const some = typeof a === 'object' ? sectors.filter((s) => s.dir === a.dir) : [];
    const to = one ? around0([one.at], 1.35, 6) : some.length ? around0(some.flatMap(cells), 1.3, 24) : around0(sectors.flatMap(cells), 1.3, 24);
    if (to) fly(to, quick);
  };
  const latest = useRef(look);
  latest.current = look;

  const shape = sectors.map((s) => `${s.lot.x},${s.lot.y} ${[...s.places.values()].map(key).join(' ')}`).join('|');
  const began = useRef(false);
  /** Beside a conversation it is small: the way there and back is flown, a window that is being resized is followed. */
  const side = useRef({ open, was: open });
  side.current.open = open;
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
      const turned = side.current.was !== side.current.open;
      side.current.was = side.current.open;
      // The first size may come late: a page behind another one starts without any.
      const fly = turned && !!size && size !== '0 0';
      size = now;
      latest.current(!fly);
      art.current!.draw();
    });
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);
  useEffect(() => () => cancelAnimationFrame(flight.current), []);

  // What the robots move by: a few times a second while hands move, more often while somebody walks. Nothing while the map is
  // not to be seen, and nothing is drawn while nobody does anything.
  const mouse = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let last = performance.now();
    let t = 0;
    const on = () => {
      const now = performance.now();
      let wait = 1000;
      if (!document.hidden && box.current?.clientWidth) {
        const { tock, walks } = art.current!.step(Math.min(300, now - last));
        box.current.classList.toggle('tock', tock);
        // Somebody may have walked under the mouse, or away from it.
        if (walks && mouse.current) hover.current(mouse.current);
        wait = walks ? STEP : 3 * STEP;
      }
      last = now;
      t = window.setTimeout(on, wait);
    };
    t = window.setTimeout(on, STEP);
    return () => clearTimeout(t);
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
    else if (e.key === '0') aimAt();
  };
  const spot = ([x, y]: XY) => ({ '--x': `${x}px`, '--y': `${y}px` }) as CSSProperties;
  const under = (e: { x: number; y: number }): Hit => {
    const b = box.current!.getBoundingClientRect();
    return art.current!.find(e.x - b.left, e.y - b.top);
  };
  const hover = useRef<(at: { x: number; y: number }) => void>(() => undefined);
  hover.current = (at) => {
    const hit = under(at);
    art.current!.light(hit);
    canvas.current!.style.cursor = hit.room ? 'pointer' : '';
    setTip((was) => (!hit.agent ? null : was?.room === hit.room && was?.agent === hit.agent ? was : { room: hit.room!, agent: hit.agent }));
  };
  const leave = () => {
    mouse.current = null;
    art.current?.light({});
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
    <div className={`map-side${open ? ' open' : first ? '' : ' listed'}`}>
      {/* First what the user came for: the keyboard and a screen reader go in this order. */}
      {!first && <SessionLists ref={lists} rows={rooms} open={open} onOpen={onOpen} />}
      {!open && <StartBox ref={starts} sectors={list} colors={Object.fromEntries(sectors.map((s) => [s.dir, hueOf(s.lot.hue).edge]))} first={first} onStart={onStart} onFolder={onFolder} />}
      <section
        ref={box}
        className="map"
        role="group"
        aria-label="세션 지도 (화살표로 옮기고 +와 -로 크기를 바꿔요)"
        tabIndex={0}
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
            if (hit.room) onOpen(dirOf(hit.room), hit.room, hit.agent);
          }}
        />
        <div className="map-signs" ref={signs}>
          {!first &&
            sectors.map((s) => {
              const cells = [...s.places.values()].map((p) => inWorld(s.lot, p));
              const top = Math.min(...cells.map((c) => c[1]));
              const left = Math.min(...cells.filter((c) => c[1] === top).map((c) => c[0]));
              const mine = rooms.filter((r) => r.dir === s.dir);
              const [works, waits] = [mine.filter((r) => Object.values(r.now?.agents ?? {}).some((a) => a.doing === 'work')).length, mine.filter((r) => urgency(state, r.x, r.now) !== undefined).length];
              const fresh = mine.filter((r) => r.says.tone === 'new').length;
              const past = list.find((o) => o.dir === s.dir)!.past;
              return (
                <div key={s.dir} className="map-sector" style={{ ...spot([left - 14, top - R * DEEP * 0.78 - 34]), '--edge': hueOf(s.lot.hue).edge, '--floor': hueOf(s.lot.hue).floor } as CSSProperties}>
                  <button type="button" title={`${s.dir}\n누르면 이 섹터만 크게 봐요`} onClick={() => aimAt(s.dir)}>
                    <b>
                      <Icon name="folder" size={15} />
                      {folderName(s.dir)}
                    </b>
                    <span>{[works && `일하는 중 ${works}`, waits && `기다림 ${waits}`, fresh && `새 답 ${fresh}`].filter(Boolean).join(' · ') || `세션 ${mine.length}`}</span>
                  </button>
                  {past.length > 0 && <PastSessions list={past} onOpen={(id) => onOpen(s.dir, id)} />}
                </div>
              );
            })}
          {rooms.map(({ x, dir, at, look: l, desks }) =>
            // At its desk, wherever it is: this one is for the keyboard, the mouse finds the robot itself.
            l.seats.slice(0, DESKS).map((s, n) => (
              <button
                key={`${x.id} ${s.id}`}
                type="button"
                className="map-seat"
                // Beside a conversation only its own room is in sight; on the whole map the keyboard goes by the names of the sessions.
                tabIndex={l.open ? 0 : -1}
                style={{ ...spot([at[0] + desks[n].x, at[1] + desks[n].y + SEAT_BOX.top * MINI]), '--w': `${(SEAT_BOX.right - SEAT_BOX.left) * MINI}px`, '--h': `${(SEAT_BOX.bottom - SEAT_BOX.top) * MINI}px` } as CSSProperties}
                aria-label={`${x.title}: ${s.name}${s.note ? `, ${s.note}` : ''}`}
                onFocus={(e) => e.currentTarget.matches(':focus-visible') && setTip({ room: x.id, agent: s.id })}
                onBlur={() => setTip(null)}
                onClick={() => onOpen(dir, x.id, s.id)}
              />
            )),
          )}
          {!first &&
            rooms.map(({ x, dir, at, look: l, says, now }) => (
              <div key={x.id} className={`map-sign ${says.tone}${l.open ? ' open' : ''}${l.asleep ? ' asleep' : ''}`} style={spot([at[0], at[1] + SIGN])}>
                <button type="button" className="map-name" aria-label={[x.title, says.text, l.seats.map((s) => s.name).join(', ')].filter(Boolean).join(', ')} onClick={() => onOpen(dir, x.id)} title={`${x.title}\n${now?.wait?.text ?? says.text}`} aria-current={l.open || undefined}>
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
        {who && <Tip art={art} box={box} at={tip!} name={who.name} note={who.note ?? (who.quiet ? '듣고 있어요. 부르면 답해요' : '쉬고 있어요')} />}
        <div className="map-zoom" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" className="icon-btn" title="가까이 (+)" aria-label="가까이" onClick={() => zoom(1.3)}>
            <Icon name="plus" />
          </button>
          <button type="button" className="icon-btn" title="멀리 (−)" aria-label="멀리" onClick={() => zoom(1 / 1.3)}>
            <Icon name="minus" />
          </button>
          <button type="button" className="icon-btn" title="모든 세션 보기 (0)" aria-label="모든 세션 보기" onClick={() => aimAt()}>
            <Icon name="fit" />
          </button>
        </div>
      </section>
    </div>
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
