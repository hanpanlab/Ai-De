// How the things of a room look: the robots, at their desks and on their feet, the furniture, the bubbles. Everything here
// draws on a canvas around the point where it stands, in units of its own (MINI says how large they are on the map);
// mapcanvas.ts keeps the results as pictures. GPT drew the robots, after the app's own character, and the furniture.
import type { Doing, WaitKind } from '../core/now';
import { DEEP, TALL } from './hex';
import { iconShapes, type IconName } from './icons';
import type { Actor, Body, Word } from './roomlife';
import type { Item, Thing } from './roomplans';
import type { XY } from './sectors';

export type Pen = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Matrix = [number, number, number, number, number, number];
export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** The size of everything in a room: a small world, seen from above. */
export const MINI = 0.5;

const S = Math.SQRT1_2;
/** A point of a desk's own space on the screen: u to the lower right, v to the lower left, h up. */
const at = (u: number, v: number, h: number): XY => [(u - v) * S, (u + v) * S * DEEP - h * TALL];

/** A colour with some of another one in it. */
export function mix(a: string, b: string, part: number): string {
  const n = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const [x, y] = [n(/^#[0-9a-f]{6}$/i.test(a) ? a : '#6f7891'), n(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * part).toString(16).padStart(2, '0')).join('')}`;
}

// ---------------------------------------------------------------- the pen

interface Ink {
  fill?: string;
  line?: string;
  width?: number;
  alpha?: number;
}

export function ink(g: Pen, p: Path2D, { fill, line, width = 1, alpha = 1 }: Ink): void {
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

export function shape(list: readonly XY[], open = false): Path2D {
  const p = new Path2D();
  list.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
  if (!open) p.closePath();
  return p;
}

export function oval([x, y]: XY, rx: number, ry: number): Path2D {
  const p = new Path2D();
  p.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  return p;
}

export function plate(x: number, y: number, w: number, h: number, r: number): Path2D {
  const p = new Path2D();
  p.roundRect(x, y, w, h, r);
  return p;
}

/** Draws in a space of its own: moved, turned or leaning. */
export function inside(g: Pen, m: Matrix, draw: () => void): void {
  g.save();
  g.transform(...m);
  draw();
  g.restore();
}
const moved = (x: number, y: number, sx = 1, sy = sx): Matrix => [sx, 0, 0, sy, x, y];

// ---------------------------------------------------------------- GPT's pictures

/** desk: a robot in its chair, by what it does. walk: on its feet. The `-tint` ones say where their colour goes. */
const SHEETS = ['desk', 'desk-tint', 'walk', 'walk-tint', 'things'] as const;
type Sheet = (typeof SHEETS)[number];
let sheets: Record<Sheet, HTMLImageElement> | undefined;
export async function loadArt(): Promise<void> {
  if (sheets) return;
  const load = async (name: Sheet) => {
    const i = new Image();
    i.src = `/assets/map/${name}.webp`;
    await i.decode();
    return [name, i] as const;
  };
  sheets = Object.fromEntries(await Promise.all(SHEETS.map(load))) as Record<Sheet, HTMLImageElement>;
}
/** The places in the sheets are told in dots of GPT's originals; the files are smaller. */
const FILE = 0.6;

/** A piece of a sheet: its corner and size, the point of it that stands on the floor, and how large a dot of it is. */
interface Piece {
  x: number;
  y: number;
  w: number;
  h: number;
  foot: XY;
  unit: number;
}
function put(g: Pen, sheet: Sheet, p: Piece): void {
  if (!sheets) return;
  g.imageSmoothingQuality = 'high';
  g.drawImage(sheets[sheet], p.x * FILE, p.y * FILE, p.w * FILE, p.h * FILE, (p.x - p.foot[0]) * p.unit, (p.y - p.foot[1]) * p.unit, p.w * p.unit, p.h * p.unit);
}
const boxOf = (p: Piece): Box => ({ left: (p.x - p.foot[0]) * p.unit, right: (p.x + p.w - p.foot[0]) * p.unit, top: (p.y - p.foot[1]) * p.unit, bottom: (p.y + p.h - p.foot[1]) * p.unit });

/** Colours what is on the canvas so far, or lies over it. */
function over(g: Pen, how: 'source-in' | 'source-atop', color: string): void {
  g.globalCompositeOperation = how;
  g.fillStyle = color;
  g.fillRect(-500, -500, 1000, 1000);
}
/** A piece in an AI's colour, on an empty canvas: the colouring takes all that is there. */
function tinted(g: Pen, sheet: 'desk' | 'walk', p: Piece, color: string): void {
  put(g, `${sheet}-tint`, p);
  over(g, 'source-in', mix(color, '#ffffff', 0));
  g.globalCompositeOperation = 'lighter';
  put(g, sheet, p);
  g.globalCompositeOperation = 'source-over';
}

// ---------------------------------------------------------------- a robot at its desk

const POSES = ['work', 'work2', 'wait', 'wait2', 'rest', 'hear', 'error', 'asleep', 'plant'] as const;
type Pose = (typeof POSES)[number];
const CELL = { w: 388, h: 440, columns: 3, x: 176, y: 364, unit: 0.32 };
const cellOf = (pose: Pose): Piece => {
  const n = POSES.indexOf(pose);
  const [x, y] = [(n % CELL.columns) * CELL.w, Math.floor(n / CELL.columns) * CELL.h];
  return { x, y, w: CELL.w, h: CELL.h, foot: [x + CELL.x, y + CELL.y], unit: CELL.unit };
};
/** A point of a cell from the desk's place. */
const dot = (x: number, y: number): XY => [(x - CELL.x) * CELL.unit, (y - CELL.y) * CELL.unit];

export interface Seat {
  id: string;
  name: string;
  color: string;
  icon?: IconName;
  doing: Doing;
  /** Only listens. */
  quiet?: boolean;
  note?: string;
  /** The AI it asks, or whose work it reviews. */
  with?: string;
}

/** Where its movements are: the hands on the keys, the hand that waves, the eyes shut for a moment. */
export interface Beat {
  tick: boolean;
  tock: boolean;
  wink: boolean;
}

/** One robot as it is drawn at its desk. Two that are the same in all of this are the same picture (see robotName). */
export interface Robot {
  seat: Seat;
  /** It looks to the lower right, not to the lower left. */
  flip: boolean;
  asleep: boolean;
  beat: Beat;
  /** Under the mouse. */
  hot: boolean;
}

/** What a session shows on the map. */
export interface RoomLook {
  seats: Seat[];
  wait?: WaitKind;
  board?: { agentId: string; title: string; at: number }[];
  /** Nobody has worked here for long: the lights are off. */
  asleep: boolean;
  open: boolean;
}

/** What makes two robots look the same. A movement that this one does not make is left out. */
export function robotName({ seat: s, flip, asleep, beat, hot }: Robot): string {
  const pose = `${s.doing === 'work' && beat.tick ? 't' : ''}${s.doing === 'wait' && beat.tock ? 'n' : ''}${beat.wink && eyesOf(poseOf(s, asleep, beat)) ? 'w' : ''}`;
  return [s.color, s.icon ?? letter(s), s.doing, s.quiet ? 'q' : '', asleep ? 'z' : '', flip ? 'f' : '', hot ? 'h' : '', pose].join('|');
}
const poseOf = (s: Seat, asleep: boolean, beat: Beat): Pose =>
  s.doing === 'work' ? (beat.tick ? 'work2' : 'work') : s.doing === 'wait' ? (beat.tock ? 'wait2' : 'wait') : s.doing === 'error' ? 'error' : s.quiet ? 'hear' : asleep ? 'asleep' : 'rest';
/** The open eyes in a cell. */
const eyesOf = (pose: Pose): XY[] | undefined => (pose === 'hear' ? [[180, 134], [230, 149]] : pose.startsWith('w') ? [[191, 133], [241, 148]] : undefined);
const letter = (s: Seat) => (s.name.trim()[0] ?? '?').toUpperCase();

/** What a robot with its desk takes, from the desk's place. */
export const ROBOT_BOX: Box = { left: -84, right: 84, top: -138, bottom: 28 };
export const GLOW_BOX: Box = { left: -118, right: 118, top: -64, bottom: 68 };
/** Where one is clicked: in its chair, on its feet. */
export const SEAT_BOX: Box = { left: -50, right: 50, top: -106, bottom: 22 };
export const FEET_BOX: Box = { left: -36, right: 36, top: -90, bottom: 6 };

/** The light of a screen on the floor. */
export function drawGlow(g: Pen, seat: Seat, flip: boolean): void {
  if (flip) g.scale(-1, 1);
  const [x, y] = at(0, 4, 0);
  g.translate(x, y);
  g.scale(112, 62);
  const shine = seat.doing === 'error' ? '#f07178' : mix(seat.color, '#ffffff', 0);
  const light = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  light.addColorStop(0.2, `${shine}78`);
  light.addColorStop(1, `${shine}00`);
  g.fillStyle = light;
  g.fill(oval([0, 0], 1, 1));
}

export function drawRobot(g: Pen, { seat: s, flip, asleep, beat, hot }: Robot): void {
  if (!sheets) return;
  const pose = poseOf(s, asleep, beat);
  const broken = s.doing === 'error';
  const lit = s.doing !== 'rest' && !asleep;
  if (flip) g.scale(-1, 1);
  g.lineCap = g.lineJoin = 'round';
  tinted(g, 'desk', cellOf(pose), s.color);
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
  if (asleep && !lit)
    inside(g, moved(44, -104, flip ? -1 : 1, 1), () => {
      ink(g, new Path2D('M0 0 h7 l-7 8 h7'), { line: '#7685a6', width: 2.4 });
      ink(g, new Path2D('M11 -13 h5 l-5 6 h5'), { line: '#7685a6', width: 2 });
    });
}

// ---------------------------------------------------------------- a robot on its feet

const FEET = { w: 262, h: 284, x: 131, y: 270, unit: 0.35 };
const feet = (x: number, y: number): Piece => ({ x: x - FEET.x, y: y - FEET.y, w: FEET.w, h: FEET.h, foot: [x, y], unit: FEET.unit });
/** By where the feet are in the sheet. */
const STANDS = {
  stand: feet(197, 322),
  step1: feet(579, 322),
  step2: feet(963, 322),
  talk: feet(1346, 322),
  back: feet(203, 618),
  back1: feet(586, 618),
  back2: feet(970, 618),
  reach: feet(1348, 619),
  cheer: feet(192, 952),
  mug: feet(574, 956),
  sit: feet(960, 948),
  read: feet(1342, 956),
};
type Stand = keyof typeof STANDS;
export const WALK_BOX: Box = boxOf(STANDS.stand);
const WALK: Stand[] = ['step1', 'stand', 'step2', 'stand'];
const AWAY: Stand[] = ['back1', 'back', 'back2', 'back'];

/** The picture for what one does, and whether it is mirrored. */
export function standOf(a: Pick<Actor, 'body' | 'look' | 'step'>): { pose: Stand; flip: boolean } {
  const away = a.look === 'ne' || a.look === 'nw';
  const flip = a.look === 'se' || a.look === 'nw';
  if (a.step !== undefined) return { pose: (away ? AWAY : WALK)[a.step], flip };
  const seen: Record<Body, Stand> = { stand: away ? 'back' : 'stand', reach: 'reach', talk: 'talk', cheer: 'cheer', mug: 'mug', sit: 'sit', read: 'read' };
  return { pose: seen[a.body], flip };
}

export function drawStand(g: Pen, pose: Stand, flip: boolean, color: string, hot: boolean): void {
  if (!sheets) return;
  if (flip) g.scale(-1, 1);
  tinted(g, 'walk', STANDS[pose], color);
  if (hot) over(g, 'source-atop', '#ffffff24');
  if (pose === 'sit') return;
  g.globalCompositeOperation = 'destination-over';
  ink(g, oval([1, -1], 27, 9), { fill: '#05070d', alpha: 0.34 });
}

// ---------------------------------------------------------------- the furniture

const piece = (x0: number, y0: number, x1: number, y1: number, fx: number, fy: number, unit = 0.373): Piece => ({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, foot: [fx, fy], unit });
const PIECES: Record<Exclude<Thing, 'plant'> | 'desk', Piece> = {
  desk: piece(62, 80, 354, 340, 212, 274),
  sofa: piece(414, 74, 740, 346, 577, 288, 0.4),
  bag: piece(814, 94, 1092, 332, 952, 292, 0.31),
  shelf: piece(1214, 28, 1442, 352, 1330, 305, 0.36),
  bar: piece(62, 384, 366, 674, 213, 615, 0.35),
  cooler: piece(500, 362, 658, 668, 580, 632, 0.32),
  round: piece(800, 430, 1096, 662, 948, 618, 0.36),
  board: piece(1176, 372, 1474, 686, 1325, 632, 0.38),
  lamp: piece(136, 700, 276, 996, 205, 964, 0.34),
  rack: piece(470, 692, 680, 1000, 575, 950, 0.34),
  low: piece(792, 760, 1100, 982, 946, 910, 0.33),
  tall: piece(1188, 704, 1448, 996, 1318, 966, 0.29),
};
const SMALL_PLANT: Piece = { ...cellOf('plant'), foot: [cellOf('plant').x + 191, cellOf('plant').y + 398], unit: 0.18 };
const pieceOf = (t: Thing | 'desk'): Piece => (t === 'plant' ? SMALL_PLANT : PIECES[t]);
const both = (b: Box): Box => ({ ...b, left: Math.min(b.left, -b.right), right: Math.max(b.right, -b.left), bottom: b.bottom + 6 });
/** What a thing takes, mirrored or not. */
export const thingBox = (t: Thing | 'desk'): Box => both(boxOf(pieceOf(t)));

/** `notes`: the parts of a split job on the board, each in its AI's colour, in the column of the step it is in. */
export function drawThing(g: Pen, thing: Thing | 'desk', flip: boolean, asleep: boolean, notes: readonly { color: string; at: number }[] = []): void {
  if (!sheets) return;
  if (flip) g.scale(-1, 1);
  put(g, thing === 'plant' ? 'desk' : 'things', pieceOf(thing));
  if (thing === 'board') {
    const p = PIECES.board;
    const seen = [0, 0, 0, 0];
    // The white of the board leans: 100 to the right and 74 down on it.
    inside(g, [1.94 * p.unit, 0.48 * p.unit, 0, 1.93 * p.unit, (1225 - p.foot[0]) * p.unit, (393 - p.foot[1]) * p.unit], () => {
      ink(g, new Path2D('M26 6 V68 M50 6 V68 M74 6 V68'), { line: '#c3cbe0', width: 1.6 });
      for (const n of notes) {
        const k = seen[n.at]++;
        // Mirrored as a whole: the first column has to be on the left all the same.
        const column = flip ? 3 - n.at : n.at;
        ink(g, plate(4 + column * 24 + (k % 2) * 10, 9 + Math.floor(k / 2) * 15, 9, 12, 1.5), { fill: n.color });
      }
    });
  }
  if (asleep) over(g, 'source-atop', '#0b0e1688');
}
export const itemName = (i: Item): string => `${i.thing}${i.flip ? '|f' : ''}`;

// ---------------------------------------------------------------- bubbles

const MARK: Record<WaitKind, string> = {
  careful: 'M0 -7 V1 M0 6 V6.4',
  command: 'M-5 -1 H5 V6 H-5 Z M-3 -1 V-3.5 A3 3 0 0 1 3 -3.5 V-1',
  question: 'M-3.6 -3.4 C-3.6 -8.4 3.8 -8.4 3.8 -3.4 C3.8 -0.4 0 -0.6 0 2.4 M0 6.4 V6.8',
  stuck: 'M0 -7 V1 M0 6 V6.4',
  ready: 'M-5.5 0 L-1.5 4.5 L6 -4.5',
  plan: 'M-5 -5 H6 M-5 0 H6 M-5 5 H2',
};
/** The outline of GPT's pictures. */
const OUTER = '#1a1a38';
/** From the point over its head that a bubble points to. */
export const BUBBLE_BOX: Box = { left: -26, right: 26, top: -44, bottom: 6 };
/** It waits for the user. This one is larger than what the robots say to one another. */
export function drawAsk(g: Pen, kind: WaitKind): void {
  g.lineCap = g.lineJoin = 'round';
  g.translate(0, -21);
  ink(g, new Path2D('M-15 -17 h30 a6 6 0 0 1 6 6 v20 a6 6 0 0 1 -6 6 h-9 l-6 7 l-6 -7 h-9 a6 6 0 0 1 -6 -6 v-20 a6 6 0 0 1 6 -6 Z'), { fill: kind === 'careful' ? '#f07178' : '#f0b44c', line: OUTER, width: 2.6 });
  g.translate(0, -1);
  ink(g, new Path2D(MARK[kind]), { line: '#191307', width: 3 });
}

const SAID: Record<Word, { d: string; fill?: string; line?: string }[]> = {
  dots: [{ d: 'M-6 0 v.1 M0 0 v.1 M6 0 v.1', line: '#4b557a' }],
  note: [{ d: 'M-3 5 V-6 L5 -8 V3', line: '#5a63c4' }, { d: 'M-5.4 5 a2.4 2 0 1 0 4.8 0 a2.4 2 0 1 0 -4.8 0 M2.6 3 a2.4 2 0 1 0 4.8 0 a2.4 2 0 1 0 -4.8 0', fill: '#5a63c4' }],
  heart: [{ d: 'M0 7 C-9 1 -8 -7 -3.6 -7 C-1.6 -7 -.4 -5.6 0 -4.4 C.4 -5.6 1.6 -7 3.6 -7 C8 -7 9 1 0 7 Z', fill: '#e8697f' }],
  smile: [{ d: 'M-4.5 -3.5 v.1 M4.5 -3.5 v.1 M-5.5 1.5 C-3.5 6.5 3.5 6.5 5.5 1.5', line: '#3f7fd0' }],
  bulb: [{ d: 'M0 -8 a5.6 5.6 0 0 1 3 10.2 V4 H-3 V2.2 A5.6 5.6 0 0 1 0 -8 Z', fill: '#f2bd4b' }, { d: 'M-2.2 7.4 H2.2', line: '#7f86a5' }],
  cup: [{ d: 'M-6 -2 H4 V3 a4 4 0 0 1 -4 4 H-2 a4 4 0 0 1 -4 -4 Z M4 -.5 h1.6 a2.4 2.4 0 0 1 0 5 H4', line: '#7b5f4c' }, { d: 'M-3.5 -8 v2 M.5 -8 v2', line: '#a9adc4' }],
  check: [{ d: 'M-5.5 0 L-1.5 4.5 L6 -4.5', line: '#1f9a72' }],
};
/** What the robots say to one another: only a picture. */
export function drawSay(g: Pen, word: Word): void {
  g.lineCap = g.lineJoin = 'round';
  g.translate(0, -20);
  ink(g, new Path2D('M-9 -14 h18 a7 7 0 0 1 7 7 v13 a7 7 0 0 1 -7 7 h-5 l-4 6 l-4 -6 h-5 a7 7 0 0 1 -7 -7 v-13 a7 7 0 0 1 7 -7 Z'), { fill: '#eef2fb', line: OUTER, width: 2.4 });
  for (const p of SAID[word]) ink(g, new Path2D(p.d), { fill: p.fill, line: p.line, width: word === 'dots' ? 4 : 2.6 });
}
