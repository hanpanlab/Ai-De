// What the robots of a room do between their desks, and only what is true of the session: one that asks another AI or reviews
// its work goes over to that desk, and one that is done with its part of a job tells the leader. All others are at their own
// desks. Nobody walks about for show: what moves on the map is worth a look.
import type { Doing } from '../core/now';
import type { Desk, Look, Plan } from './roomplans';
import type { XY } from './sectors';

export type Body = 'stand' | 'talk' | 'read' | 'cheer';
/** What the little bubble over one shows. No words: nothing was said that could be read up. */
export type Word = 'dots' | 'check';

export interface Someone {
  id: string;
  doing: Doing;
  /** The AI it asks or whose work it reviews. */
  with?: string;
  /** Who split the job it has a part of. */
  leader?: string;
}

/** Where one is and what it does, to be drawn. */
export interface Actor {
  id: string;
  desk: Desk;
  /** In its chair: x and y are then the desk's. */
  home: boolean;
  x: number;
  y: number;
  body: Body;
  look: Look;
  /** Which of the four parts of a step, while it walks. */
  step?: number;
  say?: Word;
}

type Todo = { go: XY } | { sit: true } | { stay: number; body: Body; look: Look; say?: Word };

interface Robot extends Actor {
  n: number;
  doing: Doing;
  /** `home`, or at whose desk it has to be: `visit 1` for as long as it asks or reviews, `tell 1` once. */
  must: string;
  todo: Todo[];
  /** How long the first of `todo` has gone on. */
  spent: number;
  path?: XY[];
  walked: number;
}

/** Units of floor in a second. */
const PACE = 78;
const DEPTH = 0.6;

export class RoomLife {
  private list: Robot[] = [];
  private plan!: Plan;
  constructor(private readonly random: () => number = Math.random) {}

  get actors(): readonly Actor[] {
    return this.list;
  }
  /** Somebody is up, on the way or at another one's desk. */
  get moves(): boolean {
    return this.list.some((r) => !!r.path);
  }

  /** What the session says now. Without `walks` all stay at their desks. */
  show(plan: Plan, people: readonly Someone[], walks = true): void {
    const moved = this.plan !== plan;
    this.plan = plan;
    const was = new Map(this.list.map((r) => [r.id, r]));
    const all = people.slice(0, plan.desks.length);
    const at = (id: string | undefined) => all.findIndex((o) => o.id === id);
    // Two that review each other's work: one of them stays, or both would stand at an empty desk.
    const goes = all.map((p, n) => {
      const mate = walks && p.doing === 'work' ? at(p.with) : -1;
      return mate >= 0 && mate !== n && !(all[mate].with === p.id && all[mate].doing === 'work' && n < mate) ? mate : -1;
    });
    this.list = all.map((p, n) => {
      const r = was.get(p.id);
      const boss = at(p.leader);
      const done = r?.doing === 'work' && p.doing === 'rest' && r.must === 'home';
      const must =
        goes[n] >= 0
          ? `visit ${goes[n]}`
          : walks && p.doing === 'rest' && !moved && r && (r.must.startsWith('tell') || (done && boss >= 0 && boss !== n && goes[boss] < 0))
            ? r.must.startsWith('tell') ? r.must : `tell ${boss}`
            : 'home';
      if (!r) return { id: p.id, n, desk: plan.desks[n], home: true, x: plan.desks[n].x, y: plan.desks[n].y, body: 'stand', look: 'sw', doing: p.doing, must, todo: [], spent: 0, walked: 0 };
      r.doing = p.doing;
      if (moved || r.n !== n) {
        // Another desk, or other furniture: what it was up to there is over.
        this.stop(r);
        r.n = n;
        r.desk = plan.desks[n];
        if (r.home || !walks) this.sit(r);
        else [r.x, r.y] = plan.floor.near([r.x, r.y]);
      }
      if (r.must !== must) {
        this.stop(r);
        r.must = must;
      }
      return r;
    });
  }

  /** So many milliseconds later. Says whether anything changed. */
  step(ms: number): boolean {
    let changed = false;
    for (const r of this.list) {
      if (!r.todo.length) this.next(r);
      const t = r.todo[0];
      if (!t) continue;
      const before = `${r.body}${r.look}${r.say}${r.home}`;
      r.spent += ms;
      if ('go' in t) {
        this.walk(r, t.go, ms);
        changed = true;
      } else if ('sit' in t) {
        this.sit(r);
        this.done(r);
      } else {
        Object.assign(r, { body: t.body, look: t.look, say: t.say, step: undefined });
        if (r.spent >= t.stay) this.done(r);
      }
      if (before !== `${r.body}${r.look}${r.say}${r.home}`) changed = true;
    }
    return changed;
  }

  // ---------------------------------------------------------------- one after the other

  private sit(r: Robot): void {
    Object.assign(r, { home: true, x: r.desk.x, y: r.desk.y, path: undefined, step: undefined, say: undefined });
  }
  private stop(r: Robot): void {
    Object.assign(r, { todo: [], spent: 0, path: undefined, step: undefined, say: undefined });
  }
  private done(r: Robot): void {
    r.todo.shift();
    r.spent = 0;
    r.path = undefined;
    if (!r.todo.length && r.must.startsWith('tell')) r.must = 'home';
  }

  private next(r: Robot): void {
    r.spent = 0;
    if (r.must === 'home') {
      if (!r.home) r.todo = [{ go: this.plan.beside[r.n] }, { sit: true }];
      return;
    }
    const [what, n] = r.must.split(' ');
    const mate = Number(n);
    const look: Look = this.plan.desks[mate].flip ? 'sw' : 'se';
    const at = this.plan.beside[mate];
    const here = !r.home && Math.hypot(r.x - at[0], r.y - at[1]) < 3;
    r.todo = here ? [] : [{ go: at }];
    if (what === 'tell') r.todo.push({ stay: 2400, body: 'cheer', look, say: 'check' });
    else r.todo.push({ stay: 1800 + this.random() * 900, body: 'talk', look, say: 'dots' }, { stay: 3200 + this.random() * 1500, body: 'read', look });
  }

  private walk(r: Robot, to: XY, ms: number): void {
    if (!r.path) {
      if (r.home) {
        [r.x, r.y] = this.plan.beside[r.n];
        r.home = false;
      }
      r.say = undefined;
      r.path = this.plan.floor.way([r.x, r.y], to);
    }
    let left = (PACE * ms) / 1000;
    r.walked += ms;
    r.body = 'stand';
    r.step = Math.floor(r.walked / 110) % 4;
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
    r.step = undefined;
    this.done(r);
  }
}
