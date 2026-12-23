// Where in a file a search or a link leads.

/** A line from 1, and what was found in it, from `col` on, with the line around it (see FoundLine). */
export interface Place {
  line: number;
  col?: number;
  hit?: string;
  before?: string;
  after?: string;
}

/** Whether the line around the letters at `i` is the one that was found. */
function sameLine(text: string, i: number, at: Place): boolean {
  const start = text.lastIndexOf('\n', i - 1) + 1;
  const to = i + at.hit!.length;
  const end = text.indexOf('\n', to);
  const after = at.after ?? '';
  return (
    (i ? text.slice(start, i) : '').trimStart().endsWith((at.before ?? '').replace(/^…/, '')) &&
    text.slice(to, end < 0 ? undefined : end).trimEnd().startsWith(after) &&
    (after !== '' || !text.slice(to, end < 0 ? undefined : end).trim())
  );
}

/**
 * Where it is in this text, or null. With `moved` the text may have been edited since: then it is the one on the same
 * line as it was then, else any other, and of several the nearest.
 */
export function placeIn(text: string, at: Place, moved: boolean): { from: number; to: number } | null {
  let from = 0;
  for (let i = 1; i < at.line && from >= 0; i++) from = text.indexOf('\n', from) + 1 || -1;
  const { hit, col = 0 } = at;
  if (!hit) {
    const end = text.indexOf('\n', from);
    return from < 0 ? null : { from, to: end < 0 ? text.length : end };
  }
  if (!moved) return from >= 0 && text.startsWith(hit, from + col) ? { from: from + col, to: from + col + hit.length } : null;
  const was = from < 0 ? text.length : from + col;
  let best = -1;
  let same = false;
  for (let i = text.indexOf(hit); i >= 0; i = text.indexOf(hit, i + hit.length)) {
    const s = sameLine(text, i, at);
    if (best < 0 || (s && !same) || (s === same && Math.abs(i - was) < Math.abs(best - was))) {
      best = i;
      same = s;
    }
  }
  return best < 0 ? null : { from: best, to: best + hit.length };
}
