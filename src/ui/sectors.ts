// A folder's sessions lie side by side on a floor of their own: its sector. This says where the sectors are on the map,
// far enough from one another to be told apart, and what their borders are.
import { around, CORNERS, DEEP, HALF, key, middle, type Place } from './hex';

export type XY = readonly [number, number];

/** Where a sector lies, and which of the colours it has. Both stay as they are: people find a folder again by them. */
export interface Lot {
  x: number;
  y: number;
  hue: number;
}

/** How far two places are apart as seen from above: 1 for two that lie side by side. */
const apart = (dx: number, dy: number): number => {
  const v = (dy / DEEP) * (Math.sqrt(3) / 2);
  return Math.max(Math.abs(dx), Math.abs(dx / 2 + v), Math.abs(dx / 2 - v)) / (2 * HALF);
};
/** From side to side between two sectors, and what the wall and the sign of the one below take besides. */
const GAP = 1.3;
const ABOVE = 46;
const near = (a: XY, b: XY): boolean => apart(a[0] - b[0], Math.max(0, Math.abs(a[1] - b[1]) - ABOVE)) < GAP;

/** Whether a place of one sector is too close to another sector. */
export const meets = (spot: XY, others: readonly XY[]): boolean => others.some((o) => near(spot, o));

const placed = (cells: readonly Place[], l: { x: number; y: number }): XY[] => cells.map((c) => [middle(c)[0] + l.x, middle(c)[1] + l.y]);

/** Gives every sector its lot. One that has grown into another, or is new, goes where the whole map stays smallest. */
export function settle(list: readonly { dir: string; cells: readonly Place[] }[], kept: Readonly<Record<string, Lot>>, hues: number): Record<string, Lot> {
  const out: Record<string, Lot> = {};
  const taken: XY[] = [];
  const used = new Set<number>();
  const good = (l: unknown): l is Lot => !!l && [(l as Lot).x, (l as Lot).y, (l as Lot).hue].every(Number.isFinite);
  const put = (dir: string, cells: readonly Place[], l: Lot) => {
    // Two of the same colour only when there are no more: each of them may have been alone on the map before.
    let { hue } = l;
    if (used.has(hue)) for (let n = 0; n < hues; n++) if (!used.has(n)) { hue = n; break; }
    out[dir] = { x: l.x, y: l.y, hue };
    taken.push(...placed(cells, l));
    used.add(hue);
  };
  const later: typeof list[number][] = [];
  for (const s of list) {
    const l = kept[s.dir];
    if (good(l) && !placed(s.cells, l).some((p) => meets(p, taken))) put(s.dir, s.cells, l);
    else later.push(s);
  }
  for (const s of later) {
    const was = kept[s.dir];
    put(s.dir, s.cells, { ...lotFor(s.cells, taken), hue: good(was) ? was.hue : 0 });
  }
  return out;
}

const span = (v: number[]): [number, number] => [Math.min(...v), Math.max(...v)];
/** Where one more sector with these places fits. */
export function lotFor(cells: readonly Place[], taken: readonly XY[]): { x: number; y: number } {
  if (!taken.length) return { x: 0, y: 0 };
  const own = placed(cells, { x: 0, y: 0 });
  const [x0, x1] = span(taken.map((p) => p[0]));
  const [y0, y1] = span(taken.map((p) => p[1]));
  const [a0, a1] = span(own.map((p) => p[0]));
  const [b0, b1] = span(own.map((p) => p[1]));
  let best = { x: x1 - a0 + 2 * HALF * GAP, y: 0 };
  let least = Infinity;
  for (let y = y0 - b1 - 340; y <= y1 - b0 + 340; y += 19)
    for (let x = x0 - a1 - 460; x <= x1 - a0 + 460; x += HALF / 4) {
      const w = Math.max(x1, a1 + x) - Math.min(x0, a0 + x) + 2 * HALF;
      const h = Math.max(y1, b1 + y) - Math.min(y0, b0 + y) + 280;
      // Windows are wider than high. Of two that fit the same way, the one that is closer.
      const cost = Math.max(w / 1.7, h) + 0.12 * Math.hypot(x + (a0 + a1 - x0 - x1) / 2, y + (b0 + b1 - y0 - y1) / 2) + (y < 0 ? 1 : 0);
      if (cost < least && !own.some((p) => meets([p[0] + x, p[1] + y], taken))) [best, least] = [{ x: Math.round(x), y: Math.round(y) }, cost];
    }
  return best;
}

/** One side of a floor: from corner to corner, clockwise, and which way it looks (0: upper right, then clockwise). */
export interface Side {
  from: XY;
  to: XY;
  way: number;
  /** The place whose side it is, by its key. */
  of: string;
}

/** The border of a floor as closed ways around it, and around each hole in it. */
export function borders(cells: readonly Place[]): Side[][] {
  const own = new Set(cells.map(key));
  const at = ([x, y]: XY) => `${Math.round(x)},${Math.round(y)}`;
  const from = new Map<string, Side[]>();
  for (const c of cells) {
    const [mx, my] = middle(c);
    around(c).forEach((n, way) => {
      if (own.has(key(n))) return;
      const [a, b] = [CORNERS[way], CORNERS[(way + 1) % 6]];
      const side: Side = { from: [mx + a[0], my + a[1]], to: [mx + b[0], my + b[1]], way, of: key(c) };
      from.set(at(side.from), [...(from.get(at(side.from)) ?? []), side]);
    });
  }
  const loops: Side[][] = [];
  for (;;) {
    const first = [...from.values()].find((l) => l.length)?.[0];
    if (!first) return loops;
    const loop: Side[] = [];
    for (let s: Side | undefined = first; s; s = from.get(at(s.to))?.[0]) {
      from.get(at(s.from))!.shift();
      loop.push(s);
    }
    loops.push(loop);
  }
}

/** The corners of a border moved outwards by the same distance on the floor. */
export function wider(loop: readonly Side[], by: number): XY[] {
  // As seen from above, where the sides look every 60 degrees.
  const out = (way: number): XY => [Math.cos(((way * 60 - 60) * Math.PI) / 180), Math.sin(((way * 60 - 60) * Math.PI) / 180)];
  return loop.map((s, i) => {
    const [a, b] = [out(loop.at(i - 1)!.way), out(s.way)];
    const k = by / (1 + a[0] * b[0] + a[1] * b[1]);
    return [s.from[0] + (a[0] + b[0]) * k, s.from[1] + (a[1] + b[1]) * k * DEEP];
  });
}

/** The lines between the places of one floor, each once. */
export function seams(cells: readonly Place[]): [XY, XY][] {
  const own = new Set(cells.map(key));
  return cells.flatMap((c) => {
    const [mx, my] = middle(c);
    // Three of the six sides: the other three are the neighbours' own.
    return around(c).flatMap((n, way) => (way < 3 && own.has(key(n)) ? [[[mx + CORNERS[way][0], my + CORNERS[way][1]], [mx + CORNERS[(way + 1) % 6][0], my + CORNERS[(way + 1) % 6][1]]] as [XY, XY]] : []));
  });
}
