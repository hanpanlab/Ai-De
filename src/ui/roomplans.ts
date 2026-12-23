// How a room is furnished. There are a few plans, so that a session is known by its room; which one it has goes by its place
// and stays. Everything is in the map's units from the middle of the room, and stands on the floor where x and y say.
import { DEEP, R, HALF, type Place } from './hex';
import type { XY } from './sectors';

export const THINGS = ['sofa', 'bag', 'shelf', 'bar', 'cooler', 'round', 'board', 'lamp', 'rack', 'low', 'tall', 'plant'] as const;
export type Thing = (typeof THINGS)[number];

/** Which way someone looks: to the lower left as the pictures do, to the lower right, or with the back to us. */
export type Look = 'sw' | 'se' | 'ne' | 'nw';
/** What it does there. */
export type Act = 'sit' | 'cup' | 'book' | 'look';

export interface Item {
  thing: Thing;
  x: number;
  y: number;
  /** Mirrored: its front is at the lower right. */
  flip?: boolean;
}
export interface Desk {
  x: number;
  y: number;
  flip: boolean;
}
/** A place where an AI that rests spends some time. */
export interface Spot {
  x: number;
  y: number;
  /** Above the floor, on what it sits on. */
  up: number;
  look: Look;
  act: Act;
}

/** What a thing covers of the floor (two half-widths, one for desks' chairs too), and what can be done at it. Not mirrored. */
const USE: Record<Thing | 'desk', { covers: [dx: number, dy: number, rx: number, ry: number][]; spots?: Omit<Spot, 'look'>[] }> = {
  desk: { covers: [[-2, 0, 27, 15], [15, -13, 14, 9]] },
  sofa: { covers: [[0, 0, 29, 16]], spots: [{ x: -11, y: 2, up: 8, act: 'sit' }, { x: 11, y: 8, up: 8, act: 'sit' }] },
  bag: { covers: [[0, 0, 19, 10]], spots: [{ x: -2, y: 2, up: 7, act: 'sit' }] },
  shelf: { covers: [[0, 0, 20, 12]], spots: [{ x: -19, y: 13, up: 0, act: 'book' }] },
  bar: { covers: [[0, 0, 27, 14]], spots: [{ x: -18, y: 14, up: 0, act: 'cup' }] },
  cooler: { covers: [[0, 0, 13, 8]], spots: [{ x: -16, y: 11, up: 0, act: 'cup' }] },
  round: { covers: [[0, 0, 25, 14]] },
  board: { covers: [[0, 0, 26, 12]], spots: [{ x: -16, y: 17, up: 0, act: 'look' }] },
  lamp: { covers: [[0, 0, 9, 5]] },
  rack: { covers: [[0, 0, 18, 11]], spots: [{ x: -18, y: 13, up: 0, act: 'look' }] },
  low: { covers: [[0, 0, 23, 13]] },
  tall: { covers: [[0, 0, 11, 6]], spots: [{ x: -15, y: 9, up: 0, act: 'look' }] },
  plant: { covers: [[0, 0, 8, 5]] },
};

interface Sketch {
  /** In the order they are taken. What stands there while a desk is not needed: `spare`, by its number. */
  desks: [x: number, y: number, flip: boolean][];
  items: [Thing, x: number, y: number, flip?: boolean][];
  spare?: Record<number, [Thing, x: number, y: number, flip?: boolean][]>;
  /** The place of the board, which is there while a job is split; and what is there otherwise. */
  board: [x: number, y: number, flip: boolean, instead?: Thing];
  rug?: [x: number, y: number, rx: number, ry: number];
  /** Where two meet for a chat. */
  meet: XY[];
}

// The first desks are at the sides, below the middle: the signs of the rooms behind lie over the upper corners, its own over
// the front one, and who waits for the user has a bubble over its head.
const SKETCHES: Sketch[] = [
  // An office: the desks along the sides, all looking to the middle.
  {
    desks: [[-111, 19, true], [111, 20, false], [-50, -34, true], [54, -32, false]],
    items: [['shelf', -92, -50, true], ['cooler', 122, -38]],
    spare: { 2: [['tall', -44, -62]], 3: [['low', 52, -36]] },
    board: [18, -78, false, 'plant'],
    meet: [[0, 4], [-8, 32]],
  },
  // A lounge: a sofa with a low table on a rug.
  {
    desks: [[-111, 19, true], [108, 28, false], [-54, -40, true], [-32, 30, true]],
    items: [['sofa', 76, -42], ['low', 40, -10], ['lamp', 124, -30]],
    spare: { 2: [['tall', -76, -54]], 3: [['plant', -142, -12]] },
    board: [10, -82, false, 'plant'],
    rug: [48, -18, 74, 36],
    meet: [[-34, -4], [22, 28]],
  },
  // A reading room: shelves along the wall and a bean bag under the lamp.
  {
    desks: [[111, 19, false], [6, 19, true], [62, -36, false], [-52, 32, true]],
    items: [['shelf', -98, -46, true], ['shelf', -56, -68, true], ['bag', -106, 14, true], ['lamp', -138, -4]],
    spare: { 2: [['low', 66, -40]], 3: [['plant', -70, 36]] },
    board: [20, -80, false, 'tall'],
    rug: [-96, 12, 48, 23],
    meet: [[54, 30], [-34, -20]],
  },
  // A meeting room: a round table in the middle.
  {
    desks: [[-111, 19, true], [111, 19, false], [-66, -42, true], [70, -40, false]],
    items: [['round', 0, -16], ['cooler', 134, -30]],
    spare: { 2: [['tall', -80, -52]], 3: [['plant', 74, -58]] },
    board: [22, -82, false, 'rack'],
    rug: [0, -12, 56, 28],
    meet: [[0, 24], [-46, 14]],
  },
  // A kitchen corner: the coffee machine at the wall.
  {
    desks: [[-111, 19, true], [106, 25, false], [-54, -38, true], [-20, 26, true]],
    items: [['bar', 62, -60], ['cooler', 106, -42], ['tall', 142, -14]],
    spare: { 2: [['sofa', -66, -44, true]], 3: [['plant', -146, -14]] },
    board: [4, -86, false, 'plant'],
    meet: [[24, -10], [32, 28]],
  },
  // A machine room: racks at the wall.
  {
    desks: [[-111, 19, true], [84, 25, false], [-50, -38, true], [120, -12, false]],
    items: [['rack', 50, -72], ['rack', 90, -54], ['lamp', -136, -18]],
    spare: { 2: [['low', -60, -44]], 3: [['bag', 124, -10]] },
    board: [2, -86, false, 'plant'],
    meet: [[12, -8], [-10, 28]],
  },
];
/** Five or six: desks first. */
const FULL: Sketch = {
  desks: [[-114, 14, true], [114, 14, false], [-58, -36, true], [60, -36, false], [-46, 30, true], [48, 32, false]],
  items: [['plant', -24, -84], ['tall', 142, -20]],
  board: [16, -82, false, 'cooler'],
  meet: [[0, -6]],
};

export const PLANS = SKETCHES.length;
/** How many desks a room has: more AIs than this are only counted. */
export const DESKS = FULL.desks.length;

/** Which plan a place has: never that of a neighbour. */
export const planAt = ([q, r]: Place, sector = 0): number => (((q + 2 * r + sector * 3) % PLANS) + PLANS) % PLANS;

export interface Plan {
  desks: Desk[];
  items: Item[];
  rug?: [x: number, y: number, rx: number, ry: number];
  spots: Spot[];
  meet: XY[];
  /** Where one gets up from its desk, and where another one stands to talk to it: on the side of the room's middle. */
  beside: XY[];
  floor: Floor;
}

const made = new Map<string, Plan>();
/** A room as it stands for so many AIs. The same object each time. */
export function planFor(kind: number, seats: number, board: boolean): Plan {
  const n = Math.min(DESKS, Math.max(1, seats));
  const name = `${n > 4 ? 'full' : kind}|${n}|${board}`;
  const was = made.get(name);
  if (was) return was;
  const s = n > 4 ? FULL : SKETCHES[kind];
  const desks = s.desks.slice(0, n).map(([x, y, flip]) => ({ x, y, flip }));
  const [bx, by, bf, instead] = s.board;
  const items = [
    ...s.items,
    ...Object.entries(s.spare ?? {}).flatMap(([i, list]) => (Number(i) >= n ? list : [])),
    ...(board ? [['board', bx, by, bf] as const] : instead ? [[instead, bx, by, bf] as const] : []),
  ].map(([thing, x, y, flip]) => ({ thing, x, y, ...(flip && { flip }) }));
  const floor = new Floor();
  const cover = (what: Thing | 'desk', x: number, y: number, flip?: boolean) => {
    for (const [dx, dy, rx, ry] of USE[what].covers) floor.cover(x + (flip ? -dx : dx), y + dy, rx, ry);
  };
  for (const d of desks) cover('desk', d.x, d.y, d.flip);
  for (const i of items) cover(i.thing, i.x, i.y, i.flip);
  const spots = items.flatMap((i): Spot[] =>
    (USE[i.thing].spots ?? []).map((p) => {
      const back = p.act !== 'sit';
      return { ...p, x: i.x + (i.flip ? -p.x : p.x), y: i.y + p.y, look: i.flip ? (back ? 'nw' : 'se') : back ? 'ne' : 'sw' };
    }),
  );
  const plan: Plan = { desks, items, rug: s.rug, spots, meet: s.meet.filter(([x, y]) => floor.free(x - 17, y) && floor.free(x + 17, y)), beside: desks.map((d) => floor.near([d.x + (d.flip ? 33 : -33), d.y - 15])), floor };
  made.set(name, plan);
  return plan;
}

// ---------------------------------------------------------------- the floor

const GX = 7;
const GY = 4.5;
const NX = Math.ceil(HALF / GX);
const NY = Math.ceil((R * DEEP) / GY);
const WIDE = 2 * NX + 1;
const COUNT = WIDE * (2 * NY + 1);

/** Where one can walk in a room, and the way from one point to another around what stands there. */
export class Floor {
  private readonly shut = new Uint8Array(COUNT);
  private readonly ways = new Map<string, XY[]>();

  constructor() {
    for (let n = 0; n < COUNT; n++) {
      const [x, y] = this.at(n);
      // Not up to the border, nor under the sign.
      const rim = R * DEEP * 0.9 - Math.max(Math.abs(y) + Math.abs(x) * (57 / HALF), 0);
      if (rim < 0 || Math.abs(x) > HALF * 0.88 || y > 58) this.shut[n] = 1;
    }
  }
  private at(n: number): XY {
    return [((n % WIDE) - NX) * GX, (Math.floor(n / WIDE) - NY) * GY];
  }
  private cell([x, y]: XY): number {
    const i = Math.max(-NX, Math.min(NX, Math.round(x / GX)));
    const j = Math.max(-NY, Math.min(NY, Math.round(y / GY)));
    return (j + NY) * WIDE + i + NX;
  }
  /** Something stands here. The feet need some room around it. */
  cover(x: number, y: number, rx: number, ry: number): void {
    for (let n = 0; n < COUNT; n++) {
      const [a, b] = this.at(n);
      if (((a - x) / (rx + 5)) ** 2 + ((b - y) / (ry + 3)) ** 2 < 1) this.shut[n] = 1;
    }
  }
  free(x: number, y: number): boolean {
    return !this.shut[this.cell([x, y])];
  }
  /** The free point next to one. */
  near(p: XY): XY {
    if (this.free(...p)) return p;
    let best: XY = [0, 0];
    let least = Infinity;
    for (let n = 0; n < COUNT; n++) {
      if (this.shut[n]) continue;
      const q = this.at(n);
      const d = Math.hypot(q[0] - p[0], (q[1] - p[1]) / DEEP);
      if (d < least) [best, least] = [q, d];
    }
    return best;
  }
  private clear(a: XY, b: XY): boolean {
    const steps = Math.ceil(Math.max(Math.abs(b[0] - a[0]) / GX, Math.abs(b[1] - a[1]) / GY) * 2);
    for (let i = 1; i < steps; i++) if (!this.free(a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps)) return false;
    return true;
  }
  /** The points to walk to, one after the other; the last one is `to`, even where something stands: a sofa is sat on. */
  way(from: XY, to: XY): XY[] {
    const [a, b] = [this.cell(this.near(from)), this.cell(this.near(to))];
    const name = `${a} ${b}`;
    let way = this.ways.get(name);
    if (!way) {
      way = this.search(a, b);
      if (this.ways.size > 500) this.ways.clear();
      this.ways.set(name, way);
    }
    return [...way, to];
  }
  private search(a: number, b: number): XY[] {
    const cost = new Float32Array(COUNT).fill(Infinity);
    const came = new Int32Array(COUNT).fill(-1);
    const goal = this.at(b);
    const left = (n: number) => Math.hypot(this.at(n)[0] - goal[0], (this.at(n)[1] - goal[1]) / DEEP);
    const open = new Map<number, number>([[a, left(a)]]);
    cost[a] = 0;
    while (open.size) {
      let n = -1;
      let least = Infinity;
      for (const [k, v] of open) if (v < least) [n, least] = [k, v];
      if (n === b) break;
      open.delete(n);
      for (const dy of [-1, 0, 1])
        for (const dx of [-1, 0, 1]) {
          const i = (n % WIDE) + dx;
          const m = n + dy * WIDE + dx;
          if ((!dx && !dy) || i < 0 || i >= WIDE || m < 0 || m >= COUNT || this.shut[m]) continue;
          const c = cost[n] + Math.hypot(dx * GX, (dy * GY) / DEEP);
          if (c < cost[m] - 1e-3) {
            cost[m] = c;
            came[m] = n;
            open.set(m, c + left(m));
          }
        }
    }
    const back: XY[] = [];
    for (let n = b; n >= 0; n = came[n]) back.push(this.at(n));
    // Walled in: straight there, rather than not at all.
    if (came[b] < 0) return [goal];
    back.reverse();
    // Straight on as far as nothing is in the way.
    const out: XY[] = [];
    for (let i = 0; i < back.length - 1; ) {
      let k = back.length - 1;
      while (k > i + 1 && !this.clear(back[i], back[k])) k--;
      out.push(back[k]);
      i = k;
    }
    return out;
  }
}
