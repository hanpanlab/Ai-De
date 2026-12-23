// The places of the session map: hexagons with their points up and down, seen from a corner of the ceiling, so that a circle
// on the floor is an oval.

/** A place: column and row, the row's columns shifted by half a place for each row. */
export type Place = readonly [q: number, r: number];

/** From the middle of a floor to its points, before it is seen at an angle. */
export const R = 190;
/** How much of its depth the floor keeps, and of its height what stands on it. */
export const DEEP = 0.6;
export const TALL = 0.8;
const HALF = (R * Math.sqrt(3)) / 2;
const GAP = 1.12;
const ROW = 1.5 * R * DEEP * GAP + 26;

/** The floor's points from the top one clockwise. */
export const CORNERS: [number, number][] = [
  [0, -R * DEEP],
  [HALF, (-R / 2) * DEEP],
  [HALF, (R / 2) * DEEP],
  [0, R * DEEP],
  [-HALF, (R / 2) * DEEP],
  [-HALF, (-R / 2) * DEEP],
];

/** Whether a point is in a shape without dents, whose points are given clockwise. */
export function inShape([x, y]: readonly [number, number], shape: readonly (readonly [number, number])[]): boolean {
  return shape.every(([ax, ay], i) => {
    const [bx, by] = shape[(i + 1) % shape.length];
    return (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= 0;
  });
}

/** What a place with its sign takes on the map, from its middle. */
export const BOX = { left: -HALF - 14, right: HALF + 14, top: -R * DEEP - 60, bottom: R * DEEP + 46 };

export const middle = ([q, r]: Place): [number, number] => [2 * HALF * GAP * (q + r / 2), ROW * r];
export const key = ([q, r]: Place): string => `${q},${r}`;

const AROUND: Place[] = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];
export const around = ([q, r]: Place): Place[] => AROUND.map(([a, b]) => [q + a, r + b] as const);

/** The free places next to those taken. */
export function edge(taken: Place[]): Place[] {
  const seen = new Set(taken.map(key));
  const out: Place[] = [];
  for (const p of taken)
    for (const n of around(p)) {
      if (seen.has(key(n))) continue;
      seen.add(key(n));
      out.push(n);
    }
  return out;
}

/** Where the next session goes by itself: the free place nearest to the first one. Windows are wider than high, so is the map. */
export function next(taken: Place[]): Place {
  if (!taken.length) return [0, 0];
  const far = (p: Place) => {
    const [x, y] = middle(p);
    return Math.hypot(x, y * 1.7) + (y < 0 ? 1 : 0) + (x < 0 ? 0.5 : 0);
  };
  return edge(taken).reduce((a, b) => (far(b) < far(a) ? b : a));
}
