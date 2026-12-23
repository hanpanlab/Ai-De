// What the robots of a room do between their desks. Who works, waits or only listens is at its desk, as before; one that asks
// another AI or reviews its work goes over to that desk: both are true of the session. An AI with nothing to do walks about,
// has a coffee, or chats with another one that rests: that is only for the eye, and stops while nobody looks at the map.
import type { Doing } from '../core/now';
import type { Desk, Look, Plan, Spot } from './roomplans';
import type { XY } from './sectors';

export type Body = 'stand' | 'talk' | 'reach' | 'cheer' | 'mug' | 'sit' | 'read';
/** What the little bubble over one shows. No words: nothing was said that could be read up. */
export type Word = 'dots' | 'note' | 'heart' | 'smile' | 'bulb' | 'cup' | 'check';

export interface Someone {
  id: string;
  doing: Doing;
  quiet?: boolean;
  /** The AI it asks or whose work it reviews. */
  with?: string;
}

/** Where one is and what it does, to be drawn. */
export interface Actor {
  id: string;
  desk: Desk;
  /** In its chair: x and y are then the desk's. */
  home: boolean;
  x: number;
  y: number;
  up: number;
  body: Body;
  look: Look;
  /** Which of the four parts of a step, while it walks. */
  step?: number;
  say?: Word;
}

interface Stay {
  stay: number;
  body: Body;
  look: Look;
  say?: Word;
}
interface Pair {
  /** Who is there already. */
  there: Set<string>;
  over: boolean;
}
type Todo = { go: XY; up?: number } | { home: number } | { meet: Pair; look: Look } | Stay;

interface Robot extends Actor {
  n: number;
  must: string;
  todo: Todo[];
  /** How long the first of `todo` has gone on. */
  spent: number;
  path?: XY[];
  walked: number;
  pair?: Pair;
  spot?: Spot;
}

/** Units of floor in a second. */
const PACE = 34;
const HURRY = 78;
const DEPTH = 0.6;
const WORDS: Word[] = ['dots', 'note', 'heart', 'smile', 'bulb'];

export class RoomLife {
  private list: Robot[] = [];
  private plan!: Plan;
  private held = '';
  constructor(private readonly random: () => number = Math.random) {}

  get actors(): readonly Actor[] {
    return this.list;
  }
  /** Somebody is on the way. */
  get moves(): boolean {
    return this.list.some((r) => !!r.path);
  }

  /** What the session says now. `about`: those that rest may be anywhere in the room from the start. */
  show(plan: Plan, people: readonly Someone[], asleep: boolean, about: boolean): void {
    const moved = this.plan !== plan;
    this.plan = plan;
    const was = new Map(this.list.map((r) => [r.id, r]));
    const visited = new Set(people.filter((p) => p.doing === 'work' && p.with).map((p) => p.with));
    this.list = people.slice(0, plan.desks.length).map((p, n) => {
      const mate = p.doing === 'work' && p.with ? people.findIndex((o) => o.id === p.with) : -1;
      // Two that review each other's work: one of them stays, or both would stand at an empty desk.
      const goes = mate >= 0 && mate < plan.desks.length && mate !== n && !(people[mate].with === p.id && people[mate].doing === 'work' && n < mate);
      const must = goes ? `visit ${mate}` : p.doing !== 'rest' || p.quiet || asleep || visited.has(p.id) ? 'home' : '';
      const r = was.get(p.id);
      if (!r) return this.begin(p.id, n, must, about);
      if (moved || r.n !== n) {
        // Another desk, or other furniture: what it was up to there is over.
        this.stop(r);
        r.n = n;
        r.desk = plan.desks[n];
        if (r.home) this.sit(r);
        else [r.x, r.y] = plan.floor.near([r.x, r.y]);
        r.up = 0;
      }
      if (r.must !== must) {
        this.stop(r);
        r.must = must;
        // It has just finished: it stays in its chair for a moment.
        if (!must && r.home) r.todo = [{ home: 2500 + this.random() * 4000 }];
      }
      return r;
    });
  }

  /** The one under the mouse stands still, so that it can be clicked. */
  hold(id: string): void {
    this.held = id;
  }

  /** So many milliseconds later. `about`: those that rest go on with what they are up to. Says whether anything changed. */
  step(ms: number, about: boolean): boolean {
    let changed = false;
    for (const r of this.list) {
      if (r.id === this.held && !r.must) continue;
      if (!r.todo.length) this.next(r, about);
      const t = r.todo[0];
      if (!t) continue;
      const before = `${r.body}${r.look}${r.say}${r.home}${r.up}`;
      r.spent += ms;
      if ('go' in t) {
        // On the way it goes on also when nobody looks any more: nobody freezes in the middle of a step.
        this.walk(r, t, ms);
        changed = true;
      } else if ('home' in t) {
        if (!r.home) this.sit(r);
        if (about && r.spent >= t.home) this.done(r);
      } else if ('meet' in t) {
        this.pose(r, 'stand', t.look);
        t.meet.there.add(r.id);
        if (t.meet.over || r.spent > 15_000) this.stop(r);
        else if (t.meet.there.size === 2) this.chat(t.meet);
      } else {
        this.pose(r, t.body, t.look, t.say);
        if ((about || r.must) && r.spent >= t.stay) this.done(r);
      }
      if (before !== `${r.body}${r.look}${r.say}${r.home}${r.up}`) changed = true;
    }
    return changed;
  }

  // ---------------------------------------------------------------- one after the other

  private begin(id: string, n: number, must: string, about: boolean): Robot {
    const r: Robot = { id, n, desk: this.plan.desks[n], home: true, x: 0, y: 0, up: 0, body: 'stand', look: 'sw', must, todo: [], spent: 0, walked: 0 };
    this.sit(r);
    if (must || !about) return r;
    // The map opens on a room that has been lived in: some are at their desks, the others somewhere about.
    const spot = this.random() < 0.6 ? this.pick() : undefined;
    if (spot) {
      this.take(r, spot);
      const go = r.todo.shift() as { go: XY; up?: number };
      [r.x, r.y] = go.go;
      r.up = go.up ?? 0;
      r.home = false;
      const t = r.todo[0] as Stay;
      this.pose(r, t.body, t.look, t.say);
    } else r.todo = [{ home: 800 + this.random() * 5000 }];
    return r;
  }
  private sit(r: Robot): void {
    Object.assign(r, { home: true, x: r.desk.x, y: r.desk.y, up: 0, path: undefined, step: undefined, say: undefined });
  }
  private pose(r: Robot, body: Body, look: Look, say?: Word): void {
    Object.assign(r, { body, look, say, step: undefined });
  }
  private done(r: Robot): void {
    r.todo.shift();
    r.spent = 0;
    r.path = undefined;
    if (!r.todo.length) r.spot = undefined;
  }
  /** What it was about to do is off. Whoever it was with goes on alone. */
  private stop(r: Robot): void {
    if (r.pair) r.pair.over = true;
    const other = r.pair && this.list.find((o) => o !== r && o.pair === r.pair);
    for (const x of [r, other]) if (x) Object.assign(x, { todo: [], spent: 0, path: undefined, step: undefined, say: undefined, pair: undefined, spot: undefined });
  }

  private next(r: Robot, about: boolean): void {
    r.spent = 0;
    r.pair = undefined;
    if (r.must === 'home') {
      if (!r.home) r.todo = [{ go: this.plan.beside[r.n] }, { home: Infinity }];
      return;
    }
    if (r.must) {
      const mate = Number(r.must.split(' ')[1]);
      const look: Look = this.plan.desks[mate].flip ? 'sw' : 'se';
      const at = this.plan.beside[mate];
      const here = !r.home && Math.hypot(r.x - at[0], r.y - at[1]) < 3;
      r.todo = [...(here ? [] : [{ go: at }]), { stay: 1800 + this.random() * 900, body: 'talk', look, say: 'dots' }, { stay: 3200 + this.random() * 1500, body: 'read', look, ...(this.random() < 0.4 && { say: 'check' as const }) }];
      return;
    }
    if (!about) return;
    const dice = this.random();
    if (dice < 0.36 && this.invite(r)) return;
    if (dice < 0.8) {
      const spot = this.pick();
      if (spot) return this.take(r, spot);
    }
    if (dice < 0.9 && this.watch(r)) return;
    r.todo = [...(r.home ? [] : [{ go: this.plan.beside[r.n] }]), { home: 5000 + this.random() * 9000 }];
  }

  /** A free place to spend some time at. */
  private pick(): Spot | undefined {
    const free = this.plan.spots.filter((s) => !this.list.some((r) => r.spot === s));
    return free[Math.floor(this.random() * free.length)];
  }
  private take(r: Robot, s: Spot): void {
    const front: Look = s.look === 'ne' || s.look === 'sw' ? 'sw' : 'se';
    const long = (from: number, to: number) => from + this.random() * (to - from);
    r.spot = s;
    r.todo = [{ go: [s.x, s.y], up: s.up }];
    if (s.act === 'sit') r.todo.push({ stay: long(8000, 17000), body: 'sit', look: front, ...(this.random() < 0.35 && { say: 'note' as const }) });
    else if (s.act === 'cup') r.todo.push({ stay: long(1800, 2600), body: 'reach', look: s.look }, { stay: long(4000, 8000), body: 'mug', look: front, ...(this.random() < 0.5 && { say: 'cup' as const }) });
    else if (s.act === 'book') r.todo.push({ stay: long(1600, 2400), body: 'reach', look: s.look }, { stay: long(5000, 9000), body: 'read', look: front });
    else r.todo.push({ stay: long(3000, 6000), body: this.random() < 0.4 ? 'reach' : 'stand', look: s.look }, ...(this.random() < 0.4 ? [{ stay: 1500, body: 'talk' as const, look: front, say: 'bulb' as const }] : []));
  }
  /** Stands next to one that works, for a while. */
  private watch(r: Robot): boolean {
    const at = this.list.filter((o) => o !== r && o.home && o.must === 'home' && !this.list.some((x) => x.must === `visit ${o.n}`));
    const mate = at[Math.floor(this.random() * at.length)];
    if (!mate) return false;
    r.todo = [{ go: this.plan.beside[mate.n] }, { stay: 3000 + this.random() * 3000, body: 'stand', look: mate.desk.flip ? 'sw' : 'se' }];
    return true;
  }

  /** Asks another one that rests over for a chat. */
  private invite(r: Robot): boolean {
    const idle = this.list.filter((o) => o !== r && !o.must && !o.pair && !o.path && o.id !== this.held);
    const other = idle[Math.floor(this.random() * idle.length)];
    const spots = this.plan.meet.filter((_, i) => !this.list.some((o) => o.pair && o.todo.some((t) => 'go' in t && Math.abs(t.go[1] - this.plan.meet[i][1]) < 1 && Math.abs(t.go[0] - this.plan.meet[i][0]) < 24)));
    const spot = spots[Math.floor(this.random() * spots.length)];
    if (!other || !spot) return false;
    this.stop(other);
    const pair: Pair = { there: new Set(), over: false };
    const [left, right] = r.x <= other.x ? [r, other] : [other, r];
    left.todo = [{ go: [spot[0] - 17, spot[1]] }, { meet: pair, look: 'se' }];
    right.todo = [{ go: [spot[0] + 17, spot[1]] }, { meet: pair, look: 'sw' }];
    left.pair = right.pair = pair;
    left.spot = right.spot = undefined;
    left.spent = right.spent = 0;
    return true;
  }
  /** Both are there: one talks, then the other. */
  private chat(pair: Pair): void {
    const two = this.list.filter((r) => r.pair === pair);
    pair.there.clear();
    const turns = 3 + Math.floor(this.random() * 3);
    const long = Array.from({ length: turns }, () => 1300 + this.random() * 900);
    const glad = this.random() < 0.6;
    two.forEach((r, i) => {
      const look: Look = i === (two[0].x <= two[1]?.x ? 0 : 1) ? 'se' : 'sw';
      r.spent = 0;
      r.todo = [
        ...long.map((stay, k): Stay => (k % 2 === i ? { stay, body: 'talk', look, say: WORDS[Math.floor(this.random() * WORDS.length)] } : { stay, body: 'stand', look })),
        ...(glad ? [{ stay: 1100, body: 'cheer', look, say: 'smile' } as Stay] : []),
      ];
    });
  }

  private walk(r: Robot, t: { go: XY; up?: number }, ms: number): void {
    if (!r.path) {
      if (r.home) {
        [r.x, r.y] = this.plan.beside[r.n];
        r.home = false;
      }
      r.up = 0;
      r.say = undefined;
      r.path = this.plan.floor.way([r.x, r.y], t.go);
    }
    let left = ((r.must ? HURRY : PACE) * ms) / 1000;
    r.walked += ms;
    r.body = 'stand';
    r.step = Math.floor(r.walked / (r.must ? 110 : 170)) % 4;
    while (left > 0 && r.path.length) {
      const [dx, dy] = [r.path[0][0] - r.x, r.path[0][1] - r.y];
      const far = Math.hypot(dx, dy / DEPTH);
      if (far > 1) r.look = Math.abs(dy) < Math.abs(dx) * 0.12 || dy > 0 ? (dx < 0 ? 'sw' : 'se') : dx > 0 ? 'ne' : 'nw';
      const part = far <= left ? 1 : left / far;
      r.x += dx * part;
      r.y += dy * part;
      left -= far;
      if (part === 1) r.path.shift();
    }
    if (r.path.length) return;
    r.up = t.up ?? 0;
    r.step = undefined;
    this.done(r);
  }
}
