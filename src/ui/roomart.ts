// How a session looks on the map: a hexagonal room seen from a corner of the ceiling, with a robot at a desk for each AI
// that takes part. Everything here draws on a canvas, in the map's units; mapcanvas.ts keeps the results as pictures.
// The robots and the plant are drawn by GPT after the app's own character; the room and what changes in it are drawn here.
import type { Doing, WaitKind } from '../core/now';
import { CORNERS, DEEP, R, TALL } from './hex';
import { iconShapes, type IconName } from './icons';

export type Pen = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type XY = readonly [number, number];
type Matrix = [number, number, number, number, number, number];

const S = Math.SQRT1_2;
/** A point of a desk's own space on the screen: u to the lower right, v to the lower left, h up. */
const at = (u: number, v: number, h: number): XY => [(u - v) * S, (u + v) * S * DEEP - h * TALL];

/** A colour with some of another one in it. */
function mix(a: string, b: string, part: number): string {
  const n = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const [x, y] = [n(/^#[0-9a-f]{6}$/i.test(a) ? a : '#6f7891'), n(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * part).toString(16).padStart(2, '0')).join('')}`;
}

// ---------------------------------------------------------------- the pen

interface Look {
  fill?: string;
  line?: string;
  width?: number;
  alpha?: number;
}

function ink(g: Pen, p: Path2D, { fill, line, width = 1, alpha = 1 }: Look): void {
  g.globalAlpha = alpha;
  if (fill) {
    g.fillStyle = fill;
    g.fill(p);
  }
  if (line) {
    g.strokeStyle = line;
    g.lineWidth = width;
    g.stroke(p);
  }
  g.globalAlpha = 1;
}

function shape(list: readonly XY[], open = false): Path2D {
  const p = new Path2D();
  list.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
  if (!open) p.closePath();
  return p;
}

function oval([x, y]: XY, rx: number, ry: number): Path2D {
  const p = new Path2D();
  p.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  return p;
}

function plate(x: number, y: number, w: number, h: number, r: number): Path2D {
  const p = new Path2D();
  p.roundRect(x, y, w, h, r);
  return p;
}

/** Draws in a space of its own: moved, turned or leaning. */
function inside(g: Pen, m: Matrix, draw: () => void): void {
  g.save();
  g.transform(...m);
  draw();
  g.restore();
}
const moved = (x: number, y: number, sx = 1, sy = sx): Matrix => [sx, 0, 0, sy, x, y];

// ---------------------------------------------------------------- a robot at its desk

/**
 * GPT's pictures, one cell of CELL for each pose, all with the desk at the same place. The body has no colour in `base`:
 * `tint` says how much of it was where, so each AI gets its own.
 */
interface Art {
  base: HTMLImageElement;
  tint: HTMLImageElement;
}
let art: Art | undefined;
export async function loadArt(): Promise<void> {
  if (art) return;
  const load = async (src: string) => {
    const i = new Image();
    i.src = src;
    await i.decode();
    return i;
  };
  const [base, tint] = await Promise.all([load('/assets/map/robots.webp'), load('/assets/map/robots-tint.webp')]);
  art = { base, tint };
}
const POSES = ['work', 'work2', 'wait', 'wait2', 'rest', 'hear', 'error', 'asleep', 'plant'] as const;
type Pose = (typeof POSES)[number];
/** x, y: the middle of the desk's floor in a cell; unit: a dot of the picture on the map. */
const CELL = { w: 388, h: 440, columns: 3, x: 176, y: 364, unit: 0.32 };
/** A point of a cell on the map. */
const dot = (x: number, y: number): XY => [(x - CELL.x) * CELL.unit, (y - CELL.y) * CELL.unit];
function put(g: Pen, from: HTMLImageElement, pose: Pose): void {
  const n = POSES.indexOf(pose);
  g.imageSmoothingQuality = 'high';
  g.drawImage(from, (n % CELL.columns) * CELL.w, Math.floor(n / CELL.columns) * CELL.h, CELL.w, CELL.h, ...dot(0, 0), CELL.w * CELL.unit, CELL.h * CELL.unit);
}
/** Colours what is on the canvas so far, or lies over it. */
function over(g: Pen, how: 'source-in' | 'source-atop', color: string): void {
  g.globalCompositeOperation = how;
  g.fillStyle = color;
  g.fillRect(-500, -500, 1000, 1000);
}

export interface Seat {
  id: string;
  name: string;
  color: string;
  icon?: IconName;
  doing: Doing;
  /** Only listens. */
  quiet?: boolean;
  note?: string;
}

/** Where its movements are: the hands on the keys, the hand that waves, the eyes shut for a moment. */
export interface Beat {
  tick: boolean;
  tock: boolean;
  wink: boolean;
}

/** One robot as it is drawn. Two that are the same in all of this are the same picture (see robotName). */
export interface Robot {
  seat: Seat;
  /** It looks to the lower right, not to the lower left. */
  flip: boolean;
  wait?: WaitKind;
  asleep: boolean;
  beat: Beat;
  /** Under the mouse. */
  hot: boolean;
}

const MARK: Record<WaitKind, string> = {
  careful: 'M0 -7 V1 M0 6 V6.4',
  command: 'M-5 -1 H5 V6 H-5 Z M-3 -1 V-3.5 A3 3 0 0 1 3 -3.5 V-1',
  question: 'M-3.6 -3.4 C-3.6 -8.4 3.8 -8.4 3.8 -3.4 C3.8 -0.4 0 -0.6 0 2.4 M0 6.4 V6.8',
  stuck: 'M0 -7 V1 M0 6 V6.4',
  ready: 'M-5.5 0 L-1.5 4.5 L6 -4.5',
  plan: 'M-5 -5 H6 M-5 0 H6 M-5 5 H2',
};

/** Its screen is on. */
const isLit = (r: Robot) => r.seat.doing !== 'rest' && !r.asleep;

/** What makes two robots look the same. A movement that this one does not make is left out. */
export function robotName({ seat: s, flip, wait, asleep, beat, hot }: Robot): string {
  const pose = `${s.doing === 'work' && beat.tick ? 't' : ''}${s.doing === 'wait' && beat.tock ? 'n' : ''}${beat.wink && eyesOf(poseOf(s, asleep, beat)) ? 'w' : ''}`;
  return [s.color, s.icon ?? letter(s), s.doing, s.quiet ? 'q' : '', s.doing === 'wait' ? wait : '', asleep ? 'z' : '', flip ? 'f' : '', hot ? 'h' : '', pose].join('|');
}
const poseOf = (s: Seat, asleep: boolean, beat: Beat): Pose =>
  s.doing === 'work' ? (beat.tick ? 'work2' : 'work') : s.doing === 'wait' ? (beat.tock ? 'wait2' : 'wait') : s.doing === 'error' ? 'error' : s.quiet ? 'hear' : asleep ? 'asleep' : 'rest';
/** The open eyes in a cell. */
const eyesOf = (pose: Pose): XY[] | undefined => (pose === 'hear' ? [[180, 134], [230, 149]] : pose.startsWith('w') ? [[191, 133], [241, 148]] : undefined);
const letter = (s: Seat) => (s.name.trim()[0] ?? '?').toUpperCase();

/** What a robot with its desk takes, from the desk's place. */
export const ROBOT_BOX = { left: -84, right: 84, top: -152, bottom: 28 };
/** Where it is clicked. */
export const SEAT_BOX = { left: -50, right: 50, top: -106, bottom: 22 };
export const GLOW_BOX = { left: -118, right: 118, top: -64, bottom: 68 };

/** The shadow and the light of the screen on the floor. */
export function drawGlow(g: Pen, r: Robot): void {
  if (r.flip) g.scale(-1, 1);
  ink(g, oval([6, -4], 66, 34), { fill: '#05070d', alpha: 0.32 });
  if (!isLit(r)) return;
  const [x, y] = at(0, 4, 0);
  g.translate(x, y);
  g.scale(112, 62);
  const shine = r.seat.doing === 'error' ? '#f07178' : mix(r.seat.color, '#ffffff', 0);
  const light = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  light.addColorStop(0.25, `${shine}6b`);
  light.addColorStop(1, `${shine}00`);
  g.fillStyle = light;
  g.fill(oval([0, 0], 1, 1));
}
export const glowName = (r: Robot) => [isLit(r) ? (r.seat.doing === 'error' ? 'error' : r.seat.color) : '', r.flip ? 'f' : ''].join('|');

/** On an empty canvas: the colouring takes all that is there. */
export function drawRobot(g: Pen, { seat: s, flip, wait, asleep, beat, hot }: Robot): void {
  if (!art) return;
  const pose = poseOf(s, asleep, beat);
  const [waits, broken] = [s.doing === 'wait', s.doing === 'error'];
  const lit = s.doing !== 'rest' && !asleep;
  if (flip) g.scale(-1, 1);
  g.lineCap = g.lineJoin = 'round';
  put(g, art.tint, pose);
  over(g, 'source-in', mix(s.color, '#ffffff', 0));
  g.globalCompositeOperation = 'lighter';
  put(g, art.base, pose);
  g.globalCompositeOperation = 'source-over';
  if (beat.wink) for (const [x, y] of eyesOf(pose) ?? []) ink(g, oval(dot(x, y), 5, 6.6), { fill: '#111739' });

  // On the lid of the computer: whose it is.
  if (pose !== 'hear') {
    const lid = shape([dot(64, 185), dot(158, 218), dot(174, 291), dot(83, 254)]);
    if (lit) ink(g, lid, { fill: broken ? '#c9444c' : '#ffffff', alpha: broken ? 0.75 : 0.5 });
    const [x, y] = dot(120, 237);
    inside(g, [1.02, 0.37, 0.24, 0.98, x, y], () => {
      if (flip) g.scale(-1, 1);
      g.translate(-8, -8);
      const sign = broken ? '#ffe3e4' : lit ? mix(s.color, '#0b0e16', 0.12) : '#6a6f94';
      if (broken) ink(g, new Path2D('M8 3 V9 M8 12.4 V12.8'), { line: sign, width: 2.6 });
      else if (s.icon) for (const p of iconShapes(s.icon)) ink(g, new Path2D(p.d), p.filled ? { fill: sign } : { line: sign, width: 1.7 });
      else {
        g.font = "700 14px 'Segoe UI', 'Malgun Gothic', sans-serif";
        g.textAlign = 'center';
        g.fillStyle = sign;
        g.fillText(letter(s), 8, 13);
      }
    });
  }
  if (hot) over(g, 'source-atop', '#ffffff24');
  if (asleep && !lit) over(g, 'source-atop', '#0b0e1688');
  g.globalCompositeOperation = 'source-over';

  if (waits)
    // On the side of the room's middle: over the head it would be behind the sign of the room above. Its mark is not mirrored.
    inside(g, moved(-36, -121 - (beat.tock ? 4 : 0)), () => {
      ink(g, new Path2D('M-15 -17 h30 a6 6 0 0 1 6 6 v13 l9 8 l-10 3 a6 6 0 0 1 -5 2 h-30 a6 6 0 0 1 -6 -6 v-20 a6 6 0 0 1 6 -6 Z'), { fill: wait === 'careful' ? '#f07178' : '#f0b44c', line: OUTER, width: 2.6 });
      if (flip) g.scale(-1, 1);
      g.translate(0, -1);
      ink(g, new Path2D(MARK[wait ?? 'question']), { line: '#191307', width: 3 });
    });
  if (asleep && !lit)
    inside(g, moved(44, -104, flip ? -1 : 1, 1), () => {
      ink(g, new Path2D('M0 0 h7 l-7 8 h7'), { line: '#7685a6', width: 2.4 });
      ink(g, new Path2D('M11 -13 h5 l-5 6 h5'), { line: '#7685a6', width: 2 });
    });
}
/** The outline of GPT's pictures. */
const OUTER = '#1a1a38';

// ---------------------------------------------------------------- the room

/** How many desks a room has: more AIs than this are only counted. */
export const DESKS = 6;

/** Where the desks stand and how large they are, by how many. The ones on the left look right, so all look to the middle. */
const LAYOUT: Record<number, { size: number; desks: [x: number, y: number, flip: boolean][] }> = {
  1: { size: 1.2, desks: [[-4, 16, false]] },
  2: { size: 1.06, desks: [[-70, 12, true], [70, 12, false]] },
  3: { size: 0.9, desks: [[-82, -12, true], [82, -12, false], [-2, 32, false]] },
  4: { size: 0.8, desks: [[-68, -30, true], [68, -30, false], [-58, 34, true], [58, 34, false]] },
  5: { size: 0.72, desks: [[-98, -10, true], [0, -42, false], [98, -10, false], [-48, 36, true], [48, 36, false]] },
  6: { size: 0.68, desks: [[-98, -12, true], [0, -46, false], [98, -12, false], [-52, 36, true], [54, 36, false], [0, 0, true]] },
};

export interface RoomLook {
  seats: Seat[];
  wait?: WaitKind;
  board?: { agentId: string; title: string; at: number }[];
  /** Nobody has worked here for long: the lights are off. */
  asleep: boolean;
  open: boolean;
}

/** The desks of a room from the middle of its floor, those farther away first: the nearer ones are drawn over them. */
export function desksIn(look: RoomLook): { seat: Seat; x: number; y: number; size: number; flip: boolean; odd: boolean }[] {
  const seats = look.seats.slice(0, DESKS);
  const { size, desks } = LAYOUT[Math.max(1, seats.length)];
  return seats
    .map((seat, i) => ({ seat, x: desks[i][0], y: desks[i][1], flip: desks[i][2], size }))
    .sort((a, b) => a.y - b.y)
    .map((d, i) => ({ ...d, odd: i % 2 === 1 }));
}

const WALL = 62;
const EDGE = 15;
const raised = ([x, y]: XY): XY => [x, y - WALL * TALL];
const lowered = ([x, y]: XY): XY => [x, y + EDGE];

/** The whole room with its walls, for finding the one under the mouse. */
export const OUTLINE: XY[] = [raised(CORNERS[0]), raised(CORNERS[1]), lowered(CORNERS[2]), lowered(CORNERS[3]), lowered(CORNERS[4]), raised(CORNERS[5])];
/** A dotted place. */
export const FREE: XY[] = CORNERS.map(([x, y]) => [x * 0.93, y * 0.93]);
/** What a room or a dotted place takes, from the middle of its floor. */
export const ROOM_BOX = { left: CORNERS[4][0] - 6, right: CORNERS[1][0] + 6, top: raised(CORNERS[0])[1] - 6, bottom: CORNERS[3][1] + EDGE + 6 };

/** Along the wall at the upper right, from the room's farthest point. */
const wall = (h: number): Matrix => [Math.sqrt(3) / 2, DEEP / 2, 0, TALL, 0, -R * DEEP - h * TALL];

/** The board on the wall: a note for each part of the job, in its AI's colour, in the column of the step it is in. */
function drawBoard(g: Pen, look: RoomLook): void {
  const seen = [0, 0, 0, 0];
  inside(g, wall(WALL - 6), () => {
    ink(g, plate(3, 0, 98, 45, 3), { fill: '#e4eaf6' });
    ink(g, plate(3, 0, 98, 8, 3), { fill: '#b9c5dc' });
    ink(g, new Path2D('M27.7 11 V41 M52 11 V41 M76.3 11 V41'), { line: '#bcc7dc', width: 1.4 });
    for (const p of look.board ?? []) {
      const n = seen[p.at]++;
      ink(g, plate(5.4 + p.at * 24.3 + (n % 2) * 10.8, 12.5 + Math.floor(n / 2) * 11.5, 9.4, 9.5, 1.4), { fill: colorOf(look, p.agentId) });
    }
  });
}
const colorOf = (look: RoomLook, id: string) => look.seats.find((s) => s.id === id)?.color ?? '#8f9cb8';

/** A window with the night behind it, for a room without a board. */
function drawNight(g: Pen, lit: boolean): void {
  inside(g, wall(WALL - 8), () => {
    ink(g, plate(58, 0, 66, 38, 3), { fill: '#0d1322', line: '#3a4865', width: 3 });
    ink(g, oval([106, 13], 6, 6), { fill: '#e9dfb8', alpha: lit ? 0.9 : 0.55 });
    ink(g, new Path2D('M70 12 v.1 M84 24 v.1 M95 27 v.1 M77 28 v.1'), { line: '#dfe7f7', width: 2, alpha: 0.7 });
    ink(g, new Path2D('M91 0 V38'), { line: '#3a4865', width: 2.4 });
  });
}

function drawPlant(g: Pen, x: number, y: number): void {
  ink(g, oval([x, y + 2], 15, 7), { fill: '#05070d', alpha: 0.3 });
  // Its foot in the cell is at 191, 398.
  const [fx, fy] = dot(191, 398);
  inside(g, moved(x - fx * 0.5, y - fy * 0.5, 0.5), () => art && put(g, art.base, 'plant'));
}

/** The room without its robots. `bare`: too small for what is on the walls. */
export function drawRoom(g: Pen, look: RoomLook, bare: boolean): void {
  const { asleep } = look;
  const { floor, rim, width } = toneOf(look);
  g.lineCap = g.lineJoin = 'round';
  const under = mix(floor, '#000000', 0.45);
  ink(g, shape([CORNERS[4], CORNERS[3], CORNERS[2], lowered(CORNERS[2]), lowered(CORNERS[3]), lowered(CORNERS[4])]), { fill: under, line: under, width: 5 });
  const ground = shape(CORNERS);
  ink(g, ground, { fill: floor, line: rim, width });
  // The boards of the floor, along the two ways the desks stand.
  g.save();
  g.clip(ground);
  const tiles = new Path2D();
  for (let i = -5; i <= 5; i++)
    for (const [a, b] of [[at(i * 40, -260, 0), at(i * 40, 260, 0)], [at(-260, i * 40, 0), at(260, i * 40, 0)]]) {
      tiles.moveTo(...a);
      tiles.lineTo(...b);
    }
  ink(g, tiles, { line: '#ffffff', width: 1.2, alpha: asleep ? 0.025 : 0.05 });
  g.restore();
  if (bare) return;
  const [left, back, right] = [CORNERS[5], CORNERS[0], CORNERS[1]];
  ink(g, shape([left, back, raised(back), raised(left)]), { fill: asleep ? '#161d2d' : '#2b3854', alpha: 0.82 });
  ink(g, shape([back, right, raised(right), raised(back)]), { fill: asleep ? '#121826' : '#222d46', alpha: 0.82 });
  ink(g, shape([raised(left), raised(back), raised(right)], true), { line: asleep ? '#28324a' : '#50618a', width: 3 });
  if (look.board) drawBoard(g, look);
  else drawNight(g, !asleep);
  g.globalAlpha = 1;
  drawPlant(g, -138, -44);
  if (asleep) ink(g, shape([left, back, right, raised(right), raised(back), raised(left)]), { fill: '#0b0e16', alpha: 0.35 });
}

function toneOf({ seats, wait, asleep, open }: RoomLook): { floor: string; rim: string; width: number } {
  const works = seats.some((s) => s.doing === 'work');
  return {
    floor: asleep ? '#121724' : works ? '#263352' : '#1d2740',
    rim: wait === 'careful' ? '#f07178' : wait ? '#f0b44c' : open ? '#6ea8fe' : works ? '#4b629a' : asleep ? '#232c40' : '#34425f',
    width: wait || open ? 4.5 : 3,
  };
}

/** What makes two rooms look the same, their robots left out. */
export function roomName(look: RoomLook, bare: boolean): string {
  const { floor, rim, width } = toneOf(look);
  return [floor, rim, width, bare ? 'bare' : look.board ? look.board.map((p) => p.at + colorOf(look, p.agentId)).join() : 'night', look.asleep ? 'z' : ''].join('|');
}

/** A dotted place for a new session. */
export function drawFree(g: Pen, on: boolean): void {
  g.lineCap = 'round';
  g.setLineDash([10, 11]);
  ink(g, shape(FREE), { fill: on ? '#6ea8fe14' : '#ffffff03', line: on ? '#6ea8fe' : '#333e58', width: 2.2 });
}

/** From a session to the one that went on from it: steps over the gap between the two. */
export function drawWay(g: Pen, a: XY, b: XY): void {
  g.lineCap = 'round';
  g.setLineDash([1, 13]);
  const on = (k: number): XY => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  ink(g, shape([on(0.4), on(0.6)], true), { line: '#6ea8fe', width: 7 });
}
