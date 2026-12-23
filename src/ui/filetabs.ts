// Which files are open in the right panel, a tab each. Nothing here touches the page: openfiles.ts keeps it.

/** More than this many and the one longest unused is closed, unless it holds edits. */
export const MOST = 8;

export interface OpenFiles {
  /** The tabs from left to right. */
  list: string[];
  /** The same files, the one looked at last first: that one shows. */
  recent: string[];
}
export const NONE: OpenFiles = { list: [], recent: [] };

/** Windows holds two names that differ only in case for one file, and an AI's link may be either. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** The entry itself, or something in it when it is a folder. */
export const isUnder = (rel: string, entry: string): boolean => same(rel, entry) || rel.toLowerCase().startsWith(`${entry.toLowerCase()}/`);

const only = (o: OpenFiles, keep: (rel: string) => boolean): OpenFiles => ({ list: o.list.filter(keep), recent: o.recent.filter(keep) });

/** Shows a file, in a new tab at the end when it has none. `holds`: has edits that are saved nowhere. */
export function opened(o: OpenFiles, rel: string, holds: (rel: string) => boolean): OpenFiles {
  const name = o.list.find((x) => same(x, rel)) ?? rel;
  let now: OpenFiles = { list: o.list.includes(name) ? o.list : [...o.list, name], recent: [name, ...o.recent.filter((x) => x !== name)] };
  while (now.list.length > MOST) {
    const out = now.recent.findLast((x) => x !== name && !holds(x));
    if (out === undefined) break;
    now = only(now, (x) => x !== out);
  }
  return now;
}

/** Without this file, or all of this folder; the one looked at before it shows next. */
export const closed = (o: OpenFiles, entry: string): OpenFiles => only(o, (x) => !isUnder(x, entry));

/** After a file or folder got another name. */
export function moved(o: OpenFiles, from: string, to: string): OpenFiles {
  const name = (x: string) => (isUnder(x, from) ? to + x.slice(from.length) : x);
  return { list: [...new Set(o.list.map(name))], recent: [...new Set(o.recent.map(name))] };
}

/** What was kept from the last time, whatever it is. */
export function restored(v: unknown): OpenFiles {
  const names = (x: unknown): string[] => (Array.isArray(x) ? [...new Set(x.filter((s): s is string => typeof s === 'string' && !!s))] : []);
  const was = v as Partial<OpenFiles> | null;
  const list = names(was?.list);
  const recent = names(was?.recent).filter((x) => list.includes(x));
  return { list, recent: [...recent, ...list.filter((x) => !recent.includes(x))] };
}

/** What stands on each tab: the file's name, with as much of its path as tells it from another of the same name. */
export function tabNames(list: string[]): string[] {
  const end = (rel: string, n: number) => rel.split('/').slice(-n).join('/');
  return list.map((rel) => {
    for (let n = 1; n < rel.split('/').length; n++) if (!list.some((x) => x !== rel && same(end(x, n), end(rel, n)))) return end(rel, n);
    return rel;
  });
}
