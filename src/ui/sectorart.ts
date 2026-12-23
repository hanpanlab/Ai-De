// The floors of the map: a sector's floor with its border and the low wall behind it, the dotted lines between its sessions,
// and how a session stands. It is a canvas of its own (mapcanvas.ts): the robots walk over it without it being drawn again.
import type { WaitKind } from '../core/now';
import { CORNERS, DEEP, HALF, key, middle, R, TALL, type Place } from './hex';
import { ink, inside, mix, oval, plate, shape, type Pen } from './roomart';
import { borders, seams, wider, type XY } from './sectors';

/** The colours of the sectors, in the order they are given out. The first is the app's own navy. */
const HUES = [
  { floor: '#1c2a4a', edge: '#5b8ae0' },
  { floor: '#16322f', edge: '#38a08f' },
  { floor: '#2a2148', edge: '#8d70e0' },
  { floor: '#263218', edge: '#7fa84c' },
  { floor: '#371f38', edge: '#b765b0' },
  { floor: '#173142', edge: '#3c9cc4' },
];
export const COLORS = HUES.length;
/** For the sector's sign and its button. */
export const hueOf = (n: number): { floor: string; edge: string } => HUES[n % COLORS];

export interface Cell {
  at: Place;
  /** A place for the next session, not one that is there. */
  free?: boolean;
  works?: boolean;
  asleep?: boolean;
  open?: boolean;
  wait?: WaitKind;
  rug?: readonly [x: number, y: number, rx: number, ry: number];
}
export interface Ground {
  at: XY;
  hue: number;
  cells: Cell[];
}

/** From the places to the border, how wide that is, how thick the floor is, and how high the wall. */
const EDGE = 11;
const KERB = 7;
const THICK = 26;
const WALL = 34;
const DASH = [9, 9];

const lift = (p: XY, by: number): XY => [p[0], p[1] - by];

/** Its paths, made once for the places it has. */
interface Cut {
  outer: XY[][];
  inner: XY[][];
  ways: number[][];
  seams: Path2D;
  /** The strips between the places at the border and the wall, by the place. */
  strips: Map<string, XY[][]>;
}
const cuts = new WeakMap<Ground, Cut>();
function cutOf(s: Ground): Cut {
  const was = cuts.get(s);
  if (was) return was;
  const places = s.cells.map((c) => c.at);
  const loops = borders(places);
  const lines = new Path2D();
  for (const [a, b] of seams(places)) {
    lines.moveTo(...a);
    lines.lineTo(...b);
  }
  const inner = loops.map((l) => wider(l, EDGE));
  const strips = new Map<string, XY[][]>();
  loops.forEach((l, n) => l.forEach((x, i) => strips.set(x.of, [...(strips.get(x.of) ?? []), [x.from, inner[n][i], inner[n][(i + 1) % l.length], x.to]])));
  const cut: Cut = { outer: loops.map((l) => wider(l, EDGE + KERB)), inner, ways: loops.map((l) => l.map((x) => x.way)), seams: lines, strips };
  cuts.set(s, cut);
  return cut;
}
const all = (loops: readonly XY[][], down = 0): Path2D => {
  const p = new Path2D();
  for (const l of loops) p.addPath(shape(l.map((c) => lift(c, -down))));
  return p;
};

/** The sector without what stands on it. `bare`: too far away for the lines of its floor. */
export function drawGround(g: Pen, s: Ground, bare: boolean): void {
  const { floor, edge } = hueOf(s.hue);
  const { outer, inner, ways, seams: lines, strips } = cutOf(s);
  g.lineJoin = g.lineCap = 'round';
  g.setLineDash([]);

  // It lies on nothing: a shadow below, then the thickness of the floor where we see it.
  ink(g, all(outer, THICK + 14), { fill: '#000000', line: '#000000', width: 16, alpha: 0.34 });
  const deep = [mix(edge, '#0a0e18', 0.62), mix(edge, '#0a0e18', 0.76)];
  outer.forEach((l, n) =>
    l.forEach((a, i) => {
      const b = l[(i + 1) % l.length];
      const way = ways[n][i];
      if (way === 2 || way === 3) ink(g, shape([a, b, lift(b, -THICK), lift(a, -THICK)]), { fill: deep[way === 3 ? 0 : 1], line: deep[way === 3 ? 0 : 1], width: 1.5 });
    }),
  );
  // The border: this is what tells one sector from the next.
  ink(g, all(outer), { fill: edge, line: edge, width: 3 });
  const ground = all(inner);
  ink(g, ground, { fill: floor, line: mix(edge, '#0a0e18', 0.5), width: 2 });

  g.save();
  g.clip(ground);
  for (const c of s.cells) {
    const [x, y] = middle(c.at);
    const tile = shape(CORNERS.map(([a, b]): XY => [x + a, y + b]));
    for (const l of strips.get(key(c.at)) ?? []) tile.addPath(shape(l));
    if (c.works || c.wait) ink(g, tile, { fill: '#ffffff', alpha: 0.055 });
    if (c.asleep) ink(g, tile, { fill: '#05070d', alpha: 0.36 });
    if (c.free) ink(g, tile, { fill: '#05070d', alpha: 0.2 });
    if (!bare && !c.free) {
      const boards = new Path2D();
      for (let i = -9; i <= 9; i++)
        for (const k of [-1, 1]) {
          boards.moveTo(x + i * 34 - 200, y - 200 * DEEP * k);
          boards.lineTo(x + i * 34 + 200, y + 200 * DEEP * k);
        }
      g.save();
      g.clip(tile);
      ink(g, boards, { line: '#ffffff', width: 1.1, alpha: c.asleep ? 0.02 : 0.042 });
      g.restore();
    }
    if (c.rug) {
      const [a, b, rx, ry] = c.rug;
      ink(g, oval([x + a, y + b], rx, ry), { fill: mix(edge, floor, 0.62), alpha: c.asleep ? 0.4 : 0.9 });
      ink(g, oval([x + a, y + b], rx - 6, ry - 3.6), { line: mix(edge, floor, 0.3), width: 1.6, alpha: c.asleep ? 0.3 : 0.7 });
    }
  }
  g.restore();

  // Between the sessions: dots, not walls. It is one floor.
  g.lineCap = 'butt';
  g.setLineDash(DASH);
  ink(g, lines, { line: mix(edge, '#ffffff', 0.35), width: 2.4, alpha: 0.62 });
  for (const c of s.cells) {
    const tone = c.wait === 'careful' ? '#f07178' : c.wait ? '#f0b44c' : c.open ? '#7db1ff' : undefined;
    if (!tone) continue;
    const [x, y] = middle(c.at);
    const tile = shape(CORNERS.map(([a, b]): XY => [x + a * 0.965, y + b * 0.965]));
    ink(g, tile, { fill: tone, alpha: c.wait ? 0.07 : 0.04 });
    ink(g, tile, { line: tone, width: 4 });
  }
  g.setLineDash([]);

  // The low wall at the sides away from us.
  g.lineCap = 'round';
  inner.forEach((l, n) =>
    l.forEach((a, i) => {
      const way = ways[n][i];
      if (way !== 0 && way !== 5) return;
      const k = (i + 1) % l.length;
      const [b, c, d] = [l[k], outer[n][k], outer[n][i]];
      const h = WALL * TALL;
      const wall = mix(edge, '#111827', way === 5 ? 0.66 : 0.76);
      ink(g, shape([a, b, lift(b, h), lift(a, h)]), { fill: wall, line: wall, width: 1 });
      if (!bare) drawWindow(g, a, b, way === 0 ? 0.62 : 0.38, mix(edge, '#111827', 0.5));
      // Its ends, where no other wall goes on.
      const end = mix(edge, '#0a0e18', 0.35);
      if (ways[n].at(i - 1) !== 5) ink(g, shape([a, d, lift(d, h), lift(a, h)]), { fill: end, line: end, width: 1 });
      if (ways[n][k] !== 0) ink(g, shape([b, c, lift(c, h), lift(b, h)]), { fill: end, line: end, width: 1 });
      ink(g, shape([lift(a, h), lift(b, h), lift(c, h), lift(d, h)]), { fill: edge, line: edge, width: 1.6 });
    }),
  );
}

/** A small window with the night behind it. */
function drawWindow(g: Pen, a: XY, b: XY, where: number, frame: string): void {
  const [dx, dy] = [(b[0] - a[0]) / HALF, (b[1] - a[1]) / HALF];
  inside(g, [dx, dy, 0, TALL, a[0] + (b[0] - a[0]) * where, a[1] + (b[1] - a[1]) * where - WALL * TALL], () => {
    ink(g, plate(-19, 7, 38, 19, 2), { fill: '#0c1220', line: frame, width: 2.4 });
    ink(g, oval([9, 13], 3, 3), { fill: '#e9dfb8', alpha: 0.85 });
    ink(g, new Path2D('M-11 13 v.1 M-5 20 v.1 M3 21 v.1'), { line: '#dfe7f7', width: 1.5, alpha: 0.75 });
    ink(g, new Path2D('M0 7 V26'), { line: frame, width: 1.8 });
  });
}

/** What a sector takes on the map around its places. */
export const AROUND = { side: HALF + EDGE + KERB + 6, top: R * DEEP + WALL + 14, bottom: R * DEEP + THICK + 30 };

/** A dotted place outside of a sector, while the mouse is over it. */
export function drawGhost(g: Pen, [x, y]: XY, hue: number, on: boolean): void {
  const { edge } = hueOf(hue);
  g.lineCap = 'round';
  g.setLineDash([10, 11]);
  ink(g, shape(CORNERS.map(([a, b]): XY => [x + a * 0.9, y + b * 0.9])), { fill: `${edge}1c`, line: on ? edge : '#3a4560', width: 2.4 });
  g.setLineDash([]);
}

/** From a session to the one that went on from it: steps over the line between the two. */
export function drawWay(g: Pen, a: XY, b: XY): void {
  g.lineCap = 'round';
  g.setLineDash([1, 13]);
  const on = (k: number): XY => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  ink(g, shape([on(0.4), on(0.6)], true), { line: '#7db1ff', width: 7 });
  g.setLineDash([]);
}
