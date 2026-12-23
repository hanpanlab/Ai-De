// One session as the map draws it: a hexagonal room seen from a corner of the ceiling, with a robot at a desk for each AI
// that takes part.
import { memo, type KeyboardEvent, type ReactNode } from 'react';
import type { Doing, WaitKind } from '../core/now';
import { CORNERS, DEEP, R, TALL } from './hex';
import { Icon, type IconName } from './icons';

const S = Math.SQRT1_2;
type XY = readonly [number, number];
/** A point of a desk's own space on the screen: u to the lower right, v to the lower left, h up. */
const at = (u: number, v: number, h: number): XY => [(u - v) * S, (u + v) * S * DEEP - h * TALL];
const pts = (list: readonly XY[]) => list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

/** A colour with some of another one in it. */
export function mix(a: string, b: string, part: number): string {
  const n = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const [x, y] = [n(/^#[0-9a-f]{6}$/i.test(a) ? a : '#6f7891'), n(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * part).toString(16).padStart(2, '0')).join('')}`;
}

/** The light comes from the upper left, also on a desk that is drawn the other way round. */
interface Paint {
  top: string;
  left: string;
  right: string;
}
const paint = (c: string, flip: boolean): Paint => {
  const [light, dark] = [mix(c, '#0b0e16', 0.16), mix(c, '#0b0e16', 0.42)];
  return { top: mix(c, '#ffffff', 0.16), left: flip ? dark : light, right: flip ? light : dark };
};

function Box({ u, v, h, w, d, t, c, round = 0 }: { u: number; v: number; h: number; w: number; d: number; t: number; c: Paint; round?: number }) {
  const [a, b] = [u + w, v + d];
  const side = (fill: string, list: XY[]) => <polygon points={pts(list)} fill={fill} stroke={round ? fill : undefined} strokeWidth={round || undefined} strokeLinejoin="round" />;
  return (
    <>
      {side(c.left, [at(u, b, h), at(a, b, h), at(a, b, h + t), at(u, b, h + t)])}
      {side(c.right, [at(a, v, h), at(a, b, h), at(a, b, h + t), at(a, v, h + t)])}
      {side(c.top, [at(u, v, h + t), at(a, v, h + t), at(a, b, h + t), at(u, b, h + t)])}
    </>
  );
}

/** Draws flat things on the side of a box that looks to the lower left: x along it, y down from h. */
const onFront = (v: number, h: number, lean = 0) => {
  const [e, f] = at(0, v, h);
  return `matrix(${S},${S * DEEP},${lean * S},${TALL - lean * S * DEEP},${e},${f})`;
};

const NAVY = { desk: '#3a4b78', leg: '#22304f', chair: '#2a3759' };
const EYES = '#eaf2ff';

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

const MARK: Record<WaitKind, ReactNode> = {
  careful: <path d="M0 -7 V1 M0 6 V6.4" />,
  command: <path d="M-5 -1 H5 V6 H-5 Z M-3 -1 V-3.5 A3 3 0 0 1 3 -3.5 V-1" />,
  question: <path d="M-3.6 -3.4 C-3.6 -8.4 3.8 -8.4 3.8 -3.4 C3.8 -0.4 0 -0.6 0 2.4 M0 6.4 V6.8" />,
  stuck: <path d="M0 -7 V1 M0 6 V6.4" />,
  ready: <path d="M-5.5 0 L-1.5 4.5 L6 -4.5" />,
  plan: <path d="M-5 -5 H6 M-5 0 H6 M-5 5 H2" />,
};

/** An AI at its desk. It looks to the lower left; `flip`: to the lower right. */
function Robot({ s, flip, wait, asleep }: { s: Seat; flip: boolean; wait?: WaitKind; asleep: boolean }) {
  const busy = s.doing === 'work';
  const waits = s.doing === 'wait';
  const broken = s.doing === 'error';
  const rests = !busy && !waits && !broken;
  const body = paint(mix(s.color, '#0b0e16', asleep ? 0.5 : 0.12), flip);
  const head = paint(asleep ? mix(s.color, '#0b0e16', 0.45) : s.color, flip);
  const limb = mix(s.color, '#0b0e16', asleep ? 0.6 : 0.34);
  const desk = paint(NAVY.desk, flip);
  const leg = paint(NAVY.leg, flip);
  const chair = paint(NAVY.chair, flip);
  // Leaning back: the whole robot moves away from the desk.
  const v = rests && !s.quiet ? -52 : -45;
  const lit = busy || waits || broken;
  const shine = broken ? '#f07178' : mix(s.color, '#ffffff', 0);
  const lid = broken ? '#7a2f36' : lit ? '#dfe7f7' : '#465372';
  const ink = broken ? '#ffd9db' : lit ? s.color : '#76839f';
  const [hx, hy] = at(0, v, 88);
  const arm = (d: string, cls?: string) => <path className={cls} d={d} fill="none" stroke={limb} strokeWidth="8.5" strokeLinecap="round" strokeLinejoin="round" />;
  const reach = (side: number) => {
    const [a, b, c] = [at(side * 17, v + 4, 40), at(side * 21, -26, 37), at(side * 11, -9, 41)];
    return `M${a} Q${b} ${c}`;
  };
  const hang = (side: number) => {
    const [a, b] = [at(side * 18, v + 2, 40), at(side * 22, v + 6, 22)];
    return `M${a} L${b}`;
  };
  return (
    <g transform={flip ? 'scale(-1,1)' : undefined}>
      <ellipse cx={at(0, -20, 0)[0]} cy={at(0, -20, 0)[1]} rx="62" ry="33" fill="#05070d" opacity=".32" />
      {lit && !asleep && (
        <>
          {/* The same for every desk of this colour, whichever of them is there first. */}
          <radialGradient id={`light-${shine.slice(1)}`}>
            <stop offset=".25" stopColor={shine} stopOpacity=".42" />
            <stop offset="1" stopColor={shine} stopOpacity="0" />
          </radialGradient>
          <ellipse cx={at(0, 4, 0)[0]} cy={at(0, 4, 0)[1]} rx="112" ry="62" fill={`url(#light-${shine.slice(1)})`} />
        </>
      )}
      {/* the chair */}
      <Box u={-4} v={v - 4} h={0} w={8} d={8} t={14} c={leg} />
      <Box u={-17} v={v - 15} h={14} w={34} d={30} t={4} c={chair} round={3} />
      <Box u={-15} v={v - 19} h={20} w={30} d={4} t={30} c={chair} round={3} />
      <g className={busy ? 'bot busy' : s.quiet && !asleep ? 'bot hears' : 'bot'}>
        <Box u={-14} v={v - 10} h={21} w={28} d={20} t={22} c={body} round={6} />
        {rests && !s.quiet && arm(hang(1))}
        <g className="head">
          <Box u={-19} v={v - 15} h={50} w={38} d={30} t={27} c={head} round={8} />
          <g transform={onFront(v + 19, 78)}>
            <rect x="-17" y="3" width="34" height="22" rx="8" fill="#111725" />
            {busy && <rect x="-17" y="3" width="34" height="22" rx="8" fill={s.color} opacity=".22" />}
            <g stroke={EYES} strokeWidth="3" strokeLinecap="round" fill="none" opacity={asleep ? 0.45 : 1}>
              {broken ? (
                <path d="M-10 10 l6 7 M-4 10 l-6 7 M4 10 l6 7 M10 10 l-6 7" strokeWidth="2.4" />
              ) : asleep ? (
                <path d="M-10.5 14 h6 M4.5 14 h6" strokeWidth="2.4" />
              ) : rests && !s.quiet ? (
                <path d="M-11 15 q3.5 -4.5 7 0 M4 15 q3.5 -4.5 7 0" strokeWidth="2.6" />
              ) : (
                <path className="eyes" d="M-7.5 11.5 v5 M7.5 11.5 v5" strokeWidth="5" />
              )}
            </g>
          </g>
          {s.quiet ? (
            <>
              <path d={`M${at(-22, v, 66)} C${at(-24, v, 104)} ${at(24, v, 104)} ${at(22, v, 66)}`} fill="none" stroke="#e6ecf8" strokeWidth="5" strokeLinecap="round" opacity={asleep ? 0.5 : 1} />
              <ellipse cx={at(24, v, 64)[0]} cy={at(24, v, 64)[1]} rx="7.5" ry="10" fill="#e6ecf8" opacity={asleep ? 0.6 : 1} />
              <ellipse cx={at(26, v, 64)[0]} cy={at(26, v, 64)[1]} rx="4.4" ry="6.4" fill={limb} />
            </>
          ) : (
            <>
              <path d={`M${at(0, v, 80)} V${hy + 1}`} stroke={limb} strokeWidth="3.5" strokeLinecap="round" />
              <circle className={busy ? 'lamp' : undefined} cx={hx} cy={hy - 3} r="5" fill={asleep ? limb : mix(s.color, '#ffffff', busy ? 0.6 : 0.3)} />
              <ellipse cx={at(22, v, 64)[0]} cy={at(22, v, 64)[1]} rx="4.5" ry="7" fill={limb} />
            </>
          )}
        </g>
      </g>
      {/* the desk */}
      <Box u={-40} v={-20} h={0} w={7} d={42} t={29} c={leg} />
      <Box u={33} v={-20} h={0} w={7} d={42} t={29} c={leg} />
      <Box u={-43} v={-24} h={29} w={86} d={48} t={5} c={desk} round={2.5} />
      {lit && !asleep && <polygon points={pts([at(-24, -16, 34.6), at(24, -16, 34.6), at(17, 6, 34.6), at(-17, 6, 34.6)])} fill={broken ? '#f07178' : '#dbe8ff'} opacity=".3" />}
      {/* a mug and some paper */}
      <polygon points={pts([at(24, -4, 34.4), at(37, -4, 34.4), at(37, 13, 34.4), at(24, 13, 34.4)])} fill="#c9d3e8" opacity={asleep ? 0.25 : 0.7} />
      <Box u={-37} v={2} h={34} w={7} d={7} t={8} c={paint(asleep ? limb : mix(s.color, '#ffffff', 0.12), flip)} round={2} />
      {busy && (
        <>
          {arm(reach(1), 'type-a')}
          {arm(reach(-1), 'type-b')}
        </>
      )}
      {(broken || s.quiet) && (
        <>
          {arm(reach(1))}
          {arm(reach(-1))}
        </>
      )}
      {waits && arm(reach(-1))}
      {s.quiet && rests ? (
        <Box u={-16} v={-11} h={34} w={32} d={20} t={2.5} c={paint('#465372', flip)} round={2} />
      ) : (
        <>
          <Box u={-16} v={-14} h={34} w={32} d={20} t={1.6} c={paint(lit ? '#8f9cb8' : '#3d4964', flip)} />
          <g transform={onFront(13, 58, -0.28)}>
            <rect x="-19" y="0" width="38" height="27" rx="3" fill={lid} stroke={mix(lid, '#0b0e16', 0.35)} strokeWidth="1.5" />
            <g transform={`${flip ? 'scale(-1,1) ' : ''}translate(-9,4.5) scale(1.12)`} style={{ color: ink }}>
              {broken ? <path d="M8 3 V9 M8 12.4 V12.8" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /> : <Sign s={s} />}
            </g>
          </g>
        </>
      )}
      {waits && (
        <g className="hand">
          {arm(`M${at(18, v + 2, 38)} Q${at(42, v + 2, 48)} ${at(41, v, 92)}`)}
          <circle cx={at(41, v, 96)[0]} cy={at(41, v, 96)[1]} r="7" fill={mix(s.color, '#ffffff', 0.25)} />
        </g>
      )}
      {waits && (
        // On the side of the room's middle: over the head it would be behind the sign of the room above.
        <g transform={`translate(${hx - 47},${hy - 16}) scale(${flip ? -1 : 1},1)`}>
          <g className="bubble">
            <path transform={flip ? 'scale(-1,1)' : undefined} d="M-15 -17 h30 a6 6 0 0 1 6 6 v13 l9 8 l-10 3 a6 6 0 0 1 -5 2 h-30 a6 6 0 0 1 -6 -6 v-20 a6 6 0 0 1 6 -6 Z" fill={wait === 'careful' ? '#f07178' : '#f0b44c'} />
            <g fill="none" stroke="#191307" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" transform="translate(0,-1)">
              {MARK[wait ?? 'question']}
            </g>
          </g>
        </g>
      )}
      {asleep && (
        <g transform={`translate(${hx + 14},${hy - 6}) scale(${flip ? -1 : 1},1)`} fill="none" stroke="#7685a6" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M0 0 h7 l-7 8 h7" />
          <path d="M11 -13 h5 l-5 6 h5" strokeWidth="2" />
        </g>
      )}
    </g>
  );
}

function Sign({ s }: { s: Seat }) {
  if (s.icon) return <Icon name={s.icon} />;
  return (
    <text x="8" y="13" textAnchor="middle" fontSize="14" fontWeight="700" fill="currentColor">
      {(s.name.trim()[0] ?? '?').toUpperCase()}
    </text>
  );
}

/** How many desks a room has: more AIs than this are only counted. */
export const DESKS = 6;

/** Where the desks stand and how large they are, by how many. The ones on the left look right, so all look to the middle. */
const LAYOUT: Record<number, { size: number; desks: [x: number, y: number, flip: boolean][] }> = {
  1: { size: 1.2, desks: [[-6, 2, false]] },
  2: { size: 1.06, desks: [[-68, -4, true], [68, -4, false]] },
  3: { size: 0.9, desks: [[-80, -18, true], [80, -18, false], [-2, 28, false]] },
  4: { size: 0.8, desks: [[-66, -38, true], [66, -38, false], [-58, 28, true], [58, 28, false]] },
  5: { size: 0.72, desks: [[-96, -18, true], [0, -50, false], [96, -18, false], [-48, 32, true], [48, 32, false]] },
  6: { size: 0.68, desks: [[-96, -20, true], [0, -54, false], [96, -20, false], [-52, 32, true], [54, 32, false], [0, -4, true]] },
};

/** Where the desks of so many AIs are, from the middle of the room: for the names under them. */
export const desksOf = (n: number): [x: number, y: number][] => {
  const { size, desks } = LAYOUT[Math.max(1, Math.min(DESKS, n))];
  return desks.map(([x, y]) => [x, y + 34 * size]);
};

const WALL = 62;
/** Along the wall at the upper right, from the room's farthest point. */
const wall = (h: number) => `matrix(${Math.sqrt(3) / 2},${DEEP / 2},0,${TALL},0,${-R * DEEP - h * TALL})`;

/** The board on the wall: a note for each part of the job, in its AI's colour, in the column of the step it is in. */
function Board({ parts, colorOf }: { parts: { agentId: string; title: string; at: number }[]; colorOf: (id: string) => string }) {
  const seen = [0, 0, 0, 0];
  return (
    <g transform={wall(WALL - 6)}>
      <rect x="3" y="0" width="98" height="45" rx="3" fill="#e4eaf6" />
      <rect x="3" y="0" width="98" height="8" rx="3" fill="#b9c5dc" />
      <path d="M27.7 11 V41 M52 11 V41 M76.3 11 V41" stroke="#bcc7dc" strokeWidth="1.4" />
      {parts.map((p, i) => {
        const n = seen[p.at]++;
        return <rect key={i} x={5.4 + p.at * 24.3 + (n % 2) * 10.8} y={12.5 + Math.floor(n / 2) * 11.5} width="9.4" height="9.5" rx="1.4" fill={colorOf(p.agentId)} />;
      })}
    </g>
  );
}

/** A window with the night behind it, for a room without a board. */
function Night({ lit }: { lit: boolean }) {
  return (
    <g transform={wall(WALL - 8)}>
      <rect x="58" y="0" width="66" height="38" rx="3" fill="#0d1322" stroke="#3a4865" strokeWidth="3" />
      <circle cx="106" cy="13" r="6" fill="#e9dfb8" opacity={lit ? 0.9 : 0.55} />
      <path d="M70 12 v.1 M84 24 v.1 M95 27 v.1 M77 28 v.1" stroke="#dfe7f7" strokeWidth="2" strokeLinecap="round" opacity=".7" />
      <path d="M91 0 V38" stroke="#3a4865" strokeWidth="2.4" />
    </g>
  );
}

function Plant({ x, y, dark }: { x: number; y: number; dark: boolean }) {
  const c = dark ? '#22403a' : '#3f8a6a';
  return (
    <g transform={`translate(${x},${y})`}>
      <ellipse cx="0" cy="2" rx="13" ry="6" fill="#05070d" opacity=".3" />
      <path d="M0 -10 q-15 -6 -14 -22 q13 3 14 22 q-2 -20 6 -29 q9 12 -6 29 q4 -14 16 -15 q0 12 -16 15" fill={c} />
      <path d="M-8 -12 h16 l-2.5 14 a6 3 0 0 1 -11 0 Z" fill={dark ? '#39435a' : '#8492b3'} />
    </g>
  );
}

const FLOOR = pts(CORNERS);
const EDGE = 15;
const FRONT = pts([CORNERS[4], CORNERS[3], CORNERS[2], [CORNERS[2][0], CORNERS[2][1] + EDGE], [0, CORNERS[3][1] + EDGE], [CORNERS[4][0], CORNERS[4][1] + EDGE]]);
const up = ([x, y]: XY): XY => [x, y - WALL * TALL];
/** The boards of the floor, along the two ways the desks stand. */
const TILES = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map((i) => `M${at(i * 40, -260, 0)} L${at(i * 40, 260, 0)} M${at(-260, i * 40, 0)} L${at(260, i * 40, 0)}`).join(' ');

export const Floor = () => (
  <clipPath id="map-floor">
    <polygon points={FLOOR} />
  </clipPath>
);

export interface RoomLook {
  seats: Seat[];
  wait?: WaitKind;
  board?: { agentId: string; title: string; at: number }[];
  /** Nobody has worked here for long: the lights are off. */
  asleep: boolean;
  open: boolean;
}

/** What the look is made of, as text: a room is drawn again only when this changes. */
const same = (a: { look: RoomLook }, b: { look: RoomLook }) => JSON.stringify(a.look) === JSON.stringify(b.look);

export const SessionRoom = memo(function SessionRoom({ look, title, onSeat }: { look: RoomLook; title: string; onSeat: (id?: string) => void }) {
  const { seats, asleep, wait } = look;
  const shown = seats.slice(0, DESKS);
  const { size, desks } = LAYOUT[Math.max(1, shown.length)];
  const works = seats.some((s) => s.doing === 'work');
  const colorOf = (id: string) => seats.find((s) => s.id === id)?.color ?? '#8f9cb8';
  const floor = asleep ? '#121724' : works ? '#263352' : '#1d2740';
  const rim = wait === 'careful' ? '#f07178' : wait ? '#f0b44c' : look.open ? '#6ea8fe' : works ? '#4b629a' : asleep ? '#232c40' : '#34425f';
  const press = (id: string) => (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onSeat(id);
  };
  // The nearer desk is drawn over the one behind it.
  const order = shown.map((s, i) => ({ s, d: desks[i] })).sort((a, b) => a.d[1] - b.d[1]);
  return (
    <g className="room">
      <g onClick={() => onSeat()}>
        <polygon points={FRONT} fill={mix(floor, '#000000', 0.45)} stroke={mix(floor, '#000000', 0.45)} strokeWidth="5" strokeLinejoin="round" />
        <polygon points={FLOOR} fill={floor} stroke={rim} strokeWidth={wait || look.open ? 4.5 : 3} strokeLinejoin="round" />
        <path d={TILES} clipPath="url(#map-floor)" stroke="#ffffff" strokeWidth="1.2" opacity={asleep ? 0.025 : 0.05} fill="none" />
        <g className="fine">
          <polygon points={pts([CORNERS[5], CORNERS[0], up(CORNERS[0]), up(CORNERS[5])])} fill={asleep ? '#161d2d' : '#2b3854'} opacity=".82" />
          <polygon points={pts([CORNERS[0], CORNERS[1], up(CORNERS[1]), up(CORNERS[0])])} fill={asleep ? '#121826' : '#222d46'} opacity=".82" />
          <polyline points={pts([up(CORNERS[5]), up(CORNERS[0]), up(CORNERS[1])])} fill="none" stroke={asleep ? '#28324a' : '#50618a'} strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
          {look.board ? <Board parts={look.board} colorOf={colorOf} /> : <Night lit={!asleep} />}
          <Plant x={-138} y={-46} dark={asleep} />
        </g>
      </g>
      {order.map(({ s, d: [x, y, flip] }) => (
        <g key={s.id} className="seat" transform={`translate(${x},${y}) scale(${size})`} role="button" tabIndex={0} aria-label={`${title}: ${s.name}${s.note ? `, ${s.note}` : ''}`} data-name={s.name} data-note={s.note ?? (s.quiet ? '듣고 있어요. 부르면 답해요' : asleep ? '한참 쉬고 있어요' : '쉬고 있어요')} onClick={() => onSeat(s.id)} onKeyDown={press(s.id)}>
          <Robot s={s} flip={flip} wait={wait} asleep={asleep && s.doing === 'rest'} />
        </g>
      ))}
    </g>
  );
}, same);
