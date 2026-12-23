// Where in a file a search or a link leads.

/** A line from 1, and what was found in it, from `col` on. */
export interface Place {
  line: number;
  col?: number;
  hit?: string;
  /** The keyboard goes there too. */
  focus?: boolean;
}

/** The number, from 0, that a line has after edits. A line that is edited itself is where it would be. */
export function lineAfter(was: string[], now: string[], n: number): number {
  const both = Math.min(was.length, now.length);
  let top = 0;
  while (top < both && was[top] === now[top]) top++;
  if (n < top) return n;
  let end = 0;
  while (end < both - top && was[was.length - 1 - end] === now[now.length - 1 - end]) end++;
  if (n >= was.length - end) return n + now.length - was.length;
  // Between the first edit and the last one: of the lines like it, the one that is as many down.
  let nth = 0;
  for (let i = top; i < n; i++) if (was[i] === was[n]) nth++;
  let found = -1;
  for (let i = top; i < now.length - end && nth >= 0; i++)
    if (now[i] === was[n]) {
      found = i;
      nth--;
    }
  return found >= 0 ? found : Math.max(0, Math.min(n, now.length - end - 1));
}

/**
 * Where a place is in a text; `was`: the text it was found in, when this one may have been edited since. `gone`: its line
 * does not have what was found. Null when the text ends before it.
 */
export function placeIn(text: string, at: Place, was = text): { from: number; to: number; gone?: boolean } | null {
  const lines = text.split('\n');
  const n = was === text ? at.line - 1 : lineAfter(was.split('\n'), lines, at.line - 1);
  if (n < 0 || n >= lines.length) return null;
  let from = 0;
  for (let i = 0; i < n; i++) from += lines[i].length + 1;
  const line = lines[n];
  if (!at.hit) return { from, to: from + line.length };
  const col = line.startsWith(at.hit, at.col) ? (at.col ?? 0) : line.indexOf(at.hit);
  return col < 0 ? { from, to: from, gone: true } : { from: from + col, to: from + col + at.hit.length };
}
