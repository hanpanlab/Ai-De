// Puts the session map on two canvases: the floors below (sectorart.ts), and over them what stands and walks on them
// (roomart.ts). Each thing and each robot is drawn once for every way it can look and kept as a picture; a frame only lays
// these pictures out, and the floors are drawn again only when the map moves or a session changes. Nothing here knows React.
import { CORNERS, HALF, inShape } from './hex';
import { BUBBLE_BOX, drawAsk, drawGlow, drawRobot, drawSay, drawStand, drawThing, FEET_BOX, GLOW_BOX, itemName, loadArt, MINI, ROBOT_BOX, robotName, SEAT_BOX, standOf, thingBox, WALK_BOX, type Beat, type Box, type Pen, type Robot, type RoomLook, type Seat } from './roomart';
import { RoomLife, type Actor } from './roomlife';
import { planFor, type Plan } from './roomplans';
import { AROUND, drawGhost, drawGround, drawWay, type Ground } from './sectorart';
import type { XY } from './sectors';

/** What is on the map. */
export interface Scene {
  sectors: Ground[];
  /** From the farthest to the nearest, so that these are drawn over the ones behind them. `plan`: how it is furnished. */
  rooms: { id: string; at: XY; look: RoomLook; plan: number }[];
  /** Where a new session can go: on the floor of a sector, or next to it (`hue`), which shows under the mouse only, unless `always`. */
  free: { key: string; at: XY; hue?: number; always?: boolean }[];
  ways: [from: XY, to: XY][];
}

export interface Camera {
  x: number;
  y: number;
  z: number;
}
/** What is at a point of the map. */
export interface Hit {
  room?: string;
  agent?: string;
  free?: string;
}

/** Below this the floors are bare, and the map's .far and .near rules change the signs (SessionMap.tsx). */
export const FAR = 0.42;
/** From here on the robots have their names under them. */
export const NEAR = 1.05;
/** Pictures that nobody looked at in the last frame go beyond this many dots, about 64 MB. */
const ROOM_FOR = 16e6;
/** The robots' clock: how long a movement of the hands takes, and a part of a step. */
const BEAT = 240;
export const STEP = 100;

interface Picture {
  bitmap: ImageBitmap;
  scale: number;
  /** The middle of what it shows, from its upper left corner. */
  x: number;
  y: number;
  frame: number;
}
interface Room {
  id: string;
  at: XY;
  look: RoomLook;
  plan: Plan;
  life: RoomLife;
}

const TAG_BOX: Box = { left: -90, right: 90, top: 0, bottom: 18 };

export class MapCanvas {
  readonly cam: Camera = { x: 0, y: 0, z: 1 };
  private scene: Scene = { sectors: [], rooms: [], free: [], ways: [] };
  private rooms: Room[] = [];
  private said = '';
  private beat: Beat = { tick: false, tock: false, wink: false };
  private time = 0;
  private beats = 0;
  /** Those that rest walk about: somebody looks at the map, and does not mind movement. */
  private about: boolean;
  private hot: Hit = {};
  private size: [number, number] = [0, 0];
  private readonly pen: CanvasRenderingContext2D;
  private readonly floor: CanvasRenderingContext2D;
  private readonly kept = new Map<string, Picture>();
  private dots = 0;
  private frame = 0;
  private asked = 0;
  private stale = true;
  private gone = false;
  /** The zoom the pictures are made for. While it changes the ones there are do, and are made anew where it ends. */
  private sharp = 0;
  private settling: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ground: HTMLCanvasElement, private readonly el: HTMLCanvasElement, lively: boolean) {
    this.pen = el.getContext('2d')!;
    // Nothing shows through the lower one: that spares the graphics card half of the work of laying them over each other.
    this.floor = ground.getContext('2d', { alpha: false })!;
    this.about = lively;
    // The graphics card was reset, as after sleep: what it held is gone.
    for (const c of [el, ground]) c.addEventListener('contextrestored', this.forget);
    // Until then the rooms are empty; without them the names and signs still say all there is to know.
    loadArt().then(this.forget, (e) => console.error('The map has no robots:', e));
  }

  dispose(): void {
    this.gone = true;
    cancelAnimationFrame(this.asked);
    clearTimeout(this.settling);
    for (const c of [this.el, this.ground]) c.removeEventListener('contextrestored', this.forget);
    this.clear();
  }

  private clear(): void {
    for (const p of this.kept.values()) p.bitmap.close();
    this.kept.clear();
    this.dots = 0;
  }
  private readonly forget = () => {
    this.clear();
    this.ask(true);
  };

  /** Draws with the next frame of the screen, however often it is asked for until then. `floors`: these too. */
  readonly ask = (floors = false): void => {
    this.stale ||= floors;
    if (!this.gone) this.asked ||= requestAnimationFrame(this.draw);
  };

  show(scene: Scene): void {
    const says = JSON.stringify(scene);
    if (says === this.said) return;
    this.said = says;
    this.scene = scene;
    const was = new Map(this.rooms.map((r) => [r.id, r.life]));
    this.rooms = scene.rooms.map(({ id, at, look, plan: kind }) => {
      const plan = planFor(kind, look.seats.length, !!look.board);
      const life = was.get(id) ?? new RoomLife();
      life.show(plan, look.seats, look.asleep, this.about);
      return { id, at, look, plan, life };
    });
    this.ask(true);
  }
  move(cam: Camera): void {
    Object.assign(this.cam, cam);
    if (!this.sharp) this.sharp = cam.z;
    else if (this.sharp !== cam.z) {
      clearTimeout(this.settling);
      this.settling = setTimeout(this.settle, 140);
    }
    this.ask(true);
  }
  /** The zoom stays as it is now. */
  readonly settle = (): void => {
    clearTimeout(this.settling);
    if (this.sharp === this.cam.z) return;
    this.sharp = this.cam.z;
    this.ask(true);
  };
  /** The map lies on whole dots of the screen when it is still: its pictures stay sharp, and so do the signs over it. */
  offset(): XY {
    const d = devicePixelRatio;
    return this.sharp === this.cam.z ? [Math.round(this.cam.x * d) / d, Math.round(this.cam.y * d) / d] : [this.cam.x, this.cam.y];
  }
  resize(w: number, h: number): void {
    this.size = [w, h];
    this.stale = true;
  }

  /** So many milliseconds went by. Says whether somebody walks: then the next step is due soon, otherwise the next beat is. */
  step(ms: number, about: boolean): { tock: boolean; walks: boolean } {
    this.about = about;
    this.time += ms;
    let changed = false;
    if (this.time >= BEAT) {
      this.time %= BEAT;
      const n = ++this.beats;
      this.beat = { tick: n % 2 === 1, tock: n % 8 >= 4, wink: n % 23 === 0 };
      changed = this.rooms.some((r) => r.look.seats.some((s) => s.doing === 'work' || s.doing === 'wait' || (s.quiet && this.beat.wink)));
    }
    let walks = false;
    for (const r of this.rooms) {
      if (r.look.asleep || !this.sees(r.at)) continue;
      if (r.life.step(ms, about)) changed = true;
      walks ||= r.life.moves;
    }
    if (changed && this.size[0]) this.ask();
    return { tock: this.beat.tock, walks };
  }

  /** What is under the mouse. The robot there stands still until the mouse is gone. */
  light(hit: Hit): void {
    if (hit.room === this.hot.room && hit.agent === this.hot.agent && hit.free === this.hot.free) return;
    const floors = hit.free !== this.hot.free;
    this.hot = hit;
    for (const r of this.rooms) r.life.hold(r.id === hit.room ? (hit.agent ?? '') : '');
    this.ask(floors);
  }

  /** What is at a point of the element. */
  find(x: number, y: number): Hit {
    const p: XY = [(x - this.cam.x) / this.cam.z, (y - this.cam.y) / this.cam.z];
    let best: (Hit & { y: number }) | undefined;
    for (const r of this.rooms) {
      if (Math.abs(p[0] - r.at[0]) > HALF + 30 || Math.abs(p[1] - r.at[1]) > 170) continue;
      for (const a of r.life.actors) {
        const b = a.home ? SEAT_BOX : FEET_BOX;
        const [ax, ay] = [r.at[0] + a.x, r.at[1] + a.y - a.up];
        if (p[0] < ax + b.left * MINI || p[0] > ax + b.right * MINI || p[1] < ay + b.top * MINI || p[1] > ay + b.bottom * MINI) continue;
        if (!best || ay > best.y) best = { room: r.id, agent: a.id, y: ay };
      }
    }
    if (best) return { room: best.room, agent: best.agent };
    const on = (at: XY) => inShape([p[0] - at[0], p[1] - at[1]], CORNERS);
    const room = this.rooms.find((r) => on(r.at));
    return room ? { room: room.id } : { free: this.scene.free.find((f) => on(f.at))?.key };
  }
  /** Over a robot's head, on the element. */
  headOf(room: string, agent: string): XY | undefined {
    const r = this.rooms.find((x) => x.id === room);
    const a = r?.life.actors.find((x) => x.id === agent);
    if (!r || !a) return undefined;
    const [x, y] = head(a);
    return [this.cam.x + (r.at[0] + x) * this.cam.z, this.cam.y + (r.at[1] + y) * this.cam.z];
  }

  /** Whether a place is on the screen. */
  private sees([x, y]: XY): boolean {
    const { z } = this.cam;
    const [w, h] = this.size;
    const [px, py] = [this.cam.x + x * z, this.cam.y + y * z];
    return px + AROUND.side * z > 0 && px - AROUND.side * z < w && py + AROUND.bottom * z > 0 && py - AROUND.top * z < h;
  }

  readonly draw = (): void => {
    cancelAnimationFrame(this.asked);
    this.asked = 0;
    const [w, h] = this.size;
    if (!w || !h) return;
    const d = devicePixelRatio;
    const [pw, ph] = [Math.round(w * d), Math.round(h * d)];
    for (const c of [this.el, this.ground]) {
      if (c.width === pw && c.height === ph) continue;
      // Setting it empties the canvas.
      [c.width, c.height] = [pw, ph];
      this.stale = true;
    }
    this.frame++;
    const z = this.cam.z * d;
    const [ox, oy] = this.offset().map((v) => v * d);
    const place = ([x, y]: XY, dx = 0, dy = 0): XY => [ox + (x + dx) * z, oy + (y + dy) * z];
    if (this.stale) this.drawFloors(z, ox, oy, pw, ph, place);
    this.stale = false;

    const g = this.pen;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, pw, ph);
    const over: (() => void)[] = [];
    for (const r of this.rooms) {
      if (!this.sees(r.at)) continue;
      const list: { y: number; draw: () => void }[] = r.plan.items.map((i) => ({ y: i.y, draw: () => this.thing(r, itemName(i), i.thing, i.x, i.y, !!i.flip, place) }));
      for (const [n, a] of r.life.actors.entries()) {
        const seat = r.look.seats[n];
        const hot = this.hot.room === r.id && this.hot.agent === a.id;
        const asleep = r.look.asleep && seat.doing === 'rest';
        if (a.home) {
          // Two that sit next to each other do not type in step.
          const robot: Robot = { seat, flip: a.desk.flip, asleep, beat: { ...this.beat, tick: this.beat.tick !== (n % 2 === 1) }, hot };
          list.push({ y: a.y, draw: () => this.lay(g, `robot|${robotName(robot)}`, ROBOT_BOX, place(r.at, a.x, a.y), MINI, (pen) => drawRobot(pen, robot)) });
        } else {
          list.push({ y: a.desk.y, draw: () => this.thing(r, `desk|${a.desk.flip}`, 'desk', a.desk.x, a.desk.y, a.desk.flip, place) });
          // Held under the mouse it turns to us.
          const { pose, flip } = standOf(hot && !seatAway(seat) && a.body !== 'sit' ? { body: 'stand', look: a.look === 'ne' || a.look === 'se' ? 'se' : 'sw' } : a);
          list.push({ y: a.y, draw: () => this.lay(g, `stand|${pose}|${flip}|${seat.color}|${hot}`, WALK_BOX2, place(r.at, a.x, a.y - a.up), MINI, (pen) => drawStand(pen, pose, flip, seat.color, hot)) });
        }
        const [hx, hy] = head(a);
        const wait = seat.doing === 'wait' ? (r.look.wait ?? 'question') : undefined;
        if (wait) over.push(() => this.lay(g, `ask|${wait}`, BUBBLE_BOX, place(r.at, hx, hy - (this.beat.tock ? 2 : 0)), 0.68, (pen) => drawAsk(pen, wait)));
        else if (a.say) over.push(() => this.lay(g, `say|${a.say}`, BUBBLE_BOX, place(r.at, hx, hy), 0.56, (pen) => drawSay(pen, a.say!)));
        if (this.cam.z >= NEAR) over.push(() => this.tag(g, seat, place(r.at, a.x, a.y - a.up + (a.home ? 17 : 5))));
      }
      list.sort((a, b) => a.y - b.y);
      for (const x of list) x.draw();
    }
    // Over everything: a bubble must not be behind the robot of the next room.
    for (const x of over) x();
    this.tidy();
  };

  private drawFloors(z: number, ox: number, oy: number, pw: number, ph: number, place: (p: XY, dx?: number, dy?: number) => XY): void {
    const g = this.floor;
    g.setTransform(1, 0, 0, 1, 0, 0);
    const back = g.createRadialGradient(pw / 2, ph * 0.42, 0, pw / 2, ph * 0.42, Math.max(pw, ph) * 0.62);
    back.addColorStop(0, '#171d2d');
    back.addColorStop(1, '#0f1117');
    g.fillStyle = back;
    g.fillRect(0, 0, pw, ph);
    const bare = this.cam.z < FAR;
    for (const f of this.scene.free)
      if (f.hue !== undefined && (f.always || f.key === this.hot.free)) {
        g.setTransform(z, 0, 0, z, ox, oy);
        drawGhost(g, f.at, f.hue, f.key === this.hot.free);
      }
    for (const s of this.scene.sectors) {
      g.setTransform(z, 0, 0, z, ox + s.at[0] * z, oy + s.at[1] * z);
      drawGround(g, s, bare);
    }
    g.setTransform(z, 0, 0, z, ox, oy);
    for (const [a, b] of this.scene.ways) drawWay(g, a, b);
    for (const r of this.rooms) {
      if (!this.sees(r.at)) continue;
      r.plan.desks.forEach((desk, n) => {
        const seat = r.look.seats[n];
        if (!seat || seat.doing === 'rest') return;
        this.lay(g, `glow|${seat.doing === 'error' ? 'error' : seat.color}|${desk.flip}`, GLOW_BOX, place(r.at, desk.x, desk.y), MINI, (pen) => drawGlow(pen, seat, desk.flip));
      });
    }
  }

  private thing(r: Room, name: string, what: Parameters<typeof drawThing>[1], x: number, y: number, flip: boolean, place: (p: XY, dx?: number, dy?: number) => XY): void {
    const notes = what === 'board' ? (r.look.board ?? []).map((p) => ({ at: p.at, color: r.look.seats.find((s) => s.id === p.agentId)?.color ?? '#8f9cb8' })) : [];
    this.lay(this.pen, `${name}|${r.look.asleep}|${notes.map((n) => n.at + n.color).join()}`, thingBox(what), place(r.at, x, y), MINI, (pen) => drawThing(pen, what, flip, r.look.asleep, notes));
  }

  /** An AI's name, in the same size whatever the zoom. */
  private tag(g: Pen, seat: Seat, p: XY): void {
    const text = `${seat.name}${seat.quiet ? ' · 듣기' : ''}`;
    this.lay(g, `tag|${text}`, TAG_BOX, p, 1 / this.cam.z, (pen) => {
      pen.font = "11px 'Segoe UI Variable Text', 'Segoe UI', 'Malgun Gothic', sans-serif";
      pen.textAlign = 'center';
      const wide = Math.min(170, pen.measureText(text).width + 12);
      pen.fillStyle = '#0f1117c4';
      pen.beginPath();
      pen.roundRect(-wide / 2, 0, wide, 16, 8);
      pen.fill();
      pen.fillStyle = '#b9c3da';
      pen.fillText(text, 0, 12, 158);
    });
  }

  /** Lays a picture out with its middle at a point of the canvas, and makes it first when it is not there in this size. */
  private lay(g: Pen, name: string, box: Box, [x, y]: XY, size: number, how: (pen: Pen) => void): void {
    const fixed = name.startsWith('tag|');
    const still = fixed || this.sharp === this.cam.z;
    const d = devicePixelRatio;
    const wanted = fixed ? d : this.sharp * d * size;
    let p = this.kept.get(name);
    if (!p || (still && Math.abs(p.scale - wanted) > 1e-6)) {
      if (p) this.drop(name, p);
      p = this.make(box, wanted, how);
    } else this.kept.delete(name);
    p.frame = this.frame;
    // The last one used is at the end: tidy() begins at the other.
    this.kept.set(name, p);
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (still) return g.drawImage(p.bitmap, Math.round(x) - p.x, Math.round(y) - p.y);
    const k = (this.cam.z * d * size) / p.scale;
    g.drawImage(p.bitmap, x - p.x * k, y - p.y * k, p.bitmap.width * k, p.bitmap.height * k);
  }

  private make(box: Box, scale: number, how: (pen: Pen) => void): Picture {
    const [x, y] = [Math.ceil(-box.left * scale), Math.ceil(-box.top * scale)];
    const [w, h] = [Math.max(1, x + Math.ceil(box.right * scale)), Math.max(1, y + Math.ceil(box.bottom * scale))];
    const canvas = new OffscreenCanvas(w, h);
    const pen = canvas.getContext('2d')!;
    pen.setTransform(scale, 0, 0, scale, x, y);
    how(pen);
    this.dots += w * h;
    return { bitmap: canvas.transferToImageBitmap(), scale, x, y, frame: this.frame };
  }
  private drop(name: string, p: Picture): void {
    this.dots -= p.bitmap.width * p.bitmap.height;
    p.bitmap.close();
    this.kept.delete(name);
  }
  private tidy(): void {
    for (const [name, p] of this.kept) {
      if (this.dots <= ROOM_FOR || p.frame === this.frame) return;
      this.drop(name, p);
    }
  }
}

/** Mirrored it takes the same place. */
const WALK_BOX2: Box = { ...WALK_BOX, left: Math.min(WALK_BOX.left, -WALK_BOX.right), right: Math.max(WALK_BOX.right, -WALK_BOX.left), bottom: WALK_BOX.bottom + 6 };
/** It is at another one's desk for a reason: the mouse does not stop that. */
const seatAway = (s: Seat): boolean => s.doing !== 'rest';
/** Where its bubble points to, from the middle of the room. */
const head = (a: Actor): XY => (a.home ? [a.x + (a.desk.flip ? -22 : 22) * MINI, a.y - 106 * MINI] : [a.x, a.y - a.up - 86 * MINI]);
