// The places of the session map: hexagons with their points up and down, seen from a corner of the ceiling, so that a circle
// on the floor is an oval.

/** A place: column and row, the row's columns shifted by half a place for each row. */
export type Place = readonly [q: number, r: number];

/** From the middle of a floor to its points, before it is seen at an angle. */
export const R = 190;
/** How much of its depth the floor keeps, and of its height what stands on it. */
export const DEEP = 0.6;
export const TALL = 0.8;
export const HALF = (R * Math.sqrt(3)) / 2;
const ROW = 1.5 * R * DEEP;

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

/** The places of a sector lie side by side without gaps. */
export const middle = ([q, r]: Place): [number, number] => [2 * HALF * (q + r / 2), ROW * r];
export const key = ([q, r]: Place): string => `${q},${r}`;

/** The neighbours, in the order of the sides they are at: the side from corner i to the next one leads to AROUND[i]. */
const AROUND: Place[] = [[1, -1], [1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1]];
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

/** Those places that hang together, the most of them: a sector is one floor also after sessions in its middle are gone. */
export function joined(list: Place[]): Place[] {
  const left = new Map(list.map((p) => [key(p), p]));
  let best: Place[] = [];
  for (const first of list) {
    if (!left.delete(key(first))) continue;
    const part = [first];
    for (const p of part) for (const n of around(p)) if (left.delete(key(n))) part.push(n);
    if (part.length > best.length) best = part;
  }
  return best;
}

/** Where the next session goes by itself: the free place nearest to the first one, or to `by`. Windows are wider than high, so is the map. */
export function next(taken: Place[], may: (p: Place) => boolean = () => true, by: Place = [0, 0]): Place {
  if (!taken.length) return [0, 0];
  const [bx, by0] = middle(by);
  const far = (p: Place) => {
    const [x, y] = [middle(p)[0] - bx, middle(p)[1] - by0];
    return Math.hypot(x, y * 1.7) + (y < 0 ? 1 : 0) + (x < 0 ? 0.5 : 0);
  };
  const all = edge(taken);
  const list = all.filter(may);
  return (list.length ? list : all).reduce((a, b) => (far(b) < far(a) ? b : a));
}
