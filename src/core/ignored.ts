// What a task's folder holds at places .gitignore covers. git says nothing of it by itself, and the folder goes after a
// merge: something the user put there (a local .env, notes) would go without a word. Most of what is there is made by
// tools, though, and asking about that each time would teach the user to click past the question. So the app keeps a list of
// what came up while its own work ran in the folder (setup, an agent, a check); what is there beyond that is the user's.
import { promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { ignoredEntries, worktreeGitDir } from './git';

/** In a task folder's private git folder, so a restart keeps it and git removes it with the folder. */
const FILE = 'ai-de-made.json';
/** A folder with more files than this counts as one thing: looking at each would take longer than it is worth. */
const MAX_FILES = 1000;
const MAX_SAME = 20 * 1024 * 1024;

/** Folders whose content a tool makes, and makes again: nobody keeps work of their own there. */
const BY_TOOLS = new Set(
  ('node_modules bower_components .pnpm-store .yarn dist build out bin obj target coverage .nyc_output .next .nuxt .output .svelte-kit .astro .angular .turbo .vite ' +
    '.parcel-cache .cache .gradle .kotlin .venv venv __pycache__ .pytest_cache .mypy_cache .ruff_cache .tox .idea .vs').split(' '),
);
const FILE_BY_TOOLS = /\.(tsbuildinfo|py[co])$|^(\.(eslint|stylelint|prettier)cache|\.ds_store|thumbs\.db)$/i;
const byTools = (p: string): boolean => p.split('/').some((s) => BY_TOOLS.has(s.toLowerCase())) || FILE_BY_TOOLS.test(p.slice(p.lastIndexOf('/') + 1));

export interface IgnoredFile {
  path: string;
  /** Its size and time: tells whether it changed since. */
  print: string;
  /** The ignored folder it lies in ("local/"), when that is what .gitignore names. */
  folder?: string;
}

/** `made`: what the app's own work left, as it left it. `before`: what was there when the work that runs now began. */
interface Book {
  made: Record<string, string>;
  before?: Record<string, string>;
}

async function list(wt: string): Promise<IgnoredFile[]> {
  const out: IgnoredFile[] = [];
  const add = async (p: string, folder?: string) => {
    const st = await fsp.lstat(path.join(wt, p)).catch(() => undefined);
    if (st) out.push({ path: p, print: st.isSymbolicLink() ? 'link' : `${st.size}:${st.mtimeMs}`, folder });
  };
  for (const e of await ignoredEntries(wt)) {
    if (byTools(e.replace(/\/$/, ''))) continue;
    const files = e.endsWith('/') ? await filesIn(wt, e) : undefined;
    if (!e.endsWith('/')) await add(e);
    else if (!files) out.push({ path: e, print: 'many' });
    else for (const f of files) await add(f, e);
  }
  return out;
}

/** The files in a folder, those that tools make left out; undefined when there are too many. A link is not followed. */
async function filesIn(wt: string, folder: string): Promise<string[] | undefined> {
  const out: string[] = [];
  const todo = [folder];
  for (let at = todo.pop(); at !== undefined; at = todo.pop()) {
    for (const d of await fsp.readdir(path.join(wt, at), { withFileTypes: true }).catch(() => [])) {
      const p = at + d.name;
      if (byTools(p)) continue;
      if (d.isDirectory()) todo.push(`${p}/`);
      else out.push(p);
      if (out.length + todo.length > MAX_FILES) return undefined;
    }
  }
  return out;
}

const prints = (files: IgnoredFile[]): Record<string, string> => Object.fromEntries(files.map((x) => [x.path, x.print]));

function read(wt: string): Book | undefined {
  const dir = worktreeGitDir(wt);
  if (!dir) return undefined;
  try {
    return JSON.parse(readFileSync(path.join(dir, FILE), 'utf8')) as Book;
  } catch {
    return undefined;
  }
}

async function write(wt: string, book: Book): Promise<void> {
  const dir = worktreeGitDir(wt);
  // Not written: the next look asks about more than it has to, which loses nothing.
  if (dir) await fsp.writeFile(path.join(dir, FILE), JSON.stringify(book)).catch(() => undefined);
}

/**
 * What the app's work has made, with the work that `before` tells of taken in: over, or cut short with the app. A task
 * from an earlier version has no book: nobody can say whose its files are, so what is there then counts as made.
 */
function madeBy(book: Book | undefined, now: IgnoredFile[]): Record<string, string> {
  if (!book) return prints(now);
  const { made, before } = book;
  if (!before) return made;
  const out: Record<string, string> = {};
  for (const x of now) {
    const was = before[x.path];
    // New, or the work's own from an earlier time, written again. What the user had put there stays theirs.
    if (was === undefined || was === made[x.path]) out[x.path] = x.print;
    else if (made[x.path] !== undefined) out[x.path] = made[x.path];
  }
  return out;
}

/** For a folder just made: all that comes up in it from here to `workEnds` is the app's work. */
export const newFolder = (wt: string): Promise<void> => write(wt, { made: {}, before: {} });

/** The app's own work begins in a task's folder: an agent, a check. */
export async function workBegins(wt: string): Promise<void> {
  const now = await list(wt);
  await write(wt, { made: madeBy(read(wt), now), before: prints(now) });
}

export async function workEnds(wt: string): Promise<void> {
  const book = read(wt);
  if (book?.before) await write(wt, { made: madeBy(book, await list(wt)) });
}

/**
 * The ignored files of a task's folder that its work didn't make, or that changed since. `own`: the project's folder; a
 * file it has the same copy of is no loss.
 */
export async function notMade(wt: string, own: string): Promise<IgnoredFile[]> {
  const now = await list(wt);
  const book = read(wt);
  const made = madeBy(book, now);
  if (!book || book.before) await write(wt, { made });
  const out: IgnoredFile[] = [];
  for (const x of now) {
    if (made[x.path] === x.print || (x.folder && made[x.folder])) continue;
    if (!(await sameFile(path.join(wt, x.path), path.join(own, x.path)))) out.push(x);
  }
  return out;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([fsp.lstat(a), fsp.lstat(b)]);
    if (!x.isFile() || !y.isFile() || x.size !== y.size || x.size > MAX_SAME) return false;
    const [p, q] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
    return p.equals(q);
  } catch {
    return false;
  }
}
