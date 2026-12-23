// Finds a text in the project's files, for the user: the words as typed, capitals or not. The files are the ones the
// caller names (what git ignores is not among them). It runs in a worker, so a big project holds up nothing else.
import { Worker } from 'node:worker_threads';
import { cp949Codes, DECODE_SRC } from './textfile';

export interface FoundLine {
  /** Its number, from 1. */
  line: number;
  /** Where in the line the text begins. */
  col: number;
  /** The line around it, cut to what a narrow list has room for. */
  before: string;
  hit: string;
  after: string;
}
export interface FoundText {
  files: { rel: string; lines: FoundLine[]; /** Lines of this file that are not in `lines`. */ more: number }[];
  /** Lines found, those of `more` too. */
  count: number;
  /** Why there may be more elsewhere: enough was found, it took too long, or the project has more files than were looked at. */
  cut?: 'many' | 'slow' | 'files';
  /** Text files left out for their size. */
  big: number;
}

export const FIND_LIMITS = {
  /** Lines in all, and of one file. */
  lines: 500,
  perFile: 50,
  /** A larger file is data more often than text one reads. */
  bytes: 1_000_000,
  ms: 15_000,
};

/** Files that hold no text by their name: not even opened, which is what takes the time. */
const NO_TEXT = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tga|tiff?|psd|exr|hdr|mp3|wav|ogg|flac|aiff?|mp4|mov|avi|webm|mkv|zip|7z|rar|gz|xz|jar|exe|dll|pdb|lib|so|dylib|class|wasm|node|ttf|otf|woff2?|pdf|docx?|xlsx?|pptx?|fbx|blend|glb|unitypackage)$/i;

const SRC = `
const { parentPort, workerData: w } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
${DECODE_SRC}
const end = Date.now() + w.ms;
const re = new RegExp(w.query.replace(/[\\\\^$.*+?()[\\]{}|/-]/g, '\\\\$&'), 'gi');
const out = { files: [], count: 0, big: 0 };
let shown = 0;
// A link or junction may lead out of the project: what is in there is not the project's.
const root = fs.realpathSync.native(w.root).toLowerCase().replace(/\\\\?$/, '\\\\');
const dirs = new Map();
const inside = (dir) => {
  let ok = dirs.get(dir);
  if (ok === undefined) {
    try { ok = (fs.realpathSync.native(dir) + '\\\\').toLowerCase().startsWith(root); } catch { ok = false; }
    dirs.set(dir, ok);
  }
  return ok;
};
const cutStart = (s, n) => { const t = s.trimStart(); return t.length > n ? '…' + t.slice(-n) : t; };
const BIG = {};
/** A file's bytes, BIG for a text that is too long, undefined for what is no text of the project. */
async function load(rel) {
  const full = path.join(w.root, rel);
  try {
    const st = await fs.promises.lstat(full);
    if (!st.isFile() || !st.size || !inside(path.dirname(full))) return;
    const fh = await fs.promises.open(full, 'r');
    try {
      // As long as it is now: one that is being written to may grow on.
      const { size } = await fh.stat();
      const buf = Buffer.alloc(size > w.bytes ? 8000 : size);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      if (buf.subarray(0, Math.min(bytesRead, 8000)).includes(0)) return;
      return size > w.bytes ? BIG : buf.subarray(0, bytesRead);
    } finally { await fh.close(); }
  } catch {}
}
function look(rel, buf) {
  // Lines and places as the editor counts them, which knows one kind of line end.
  const text = textOf(buf).replace(/^\\ufeff/, '').replace(/\\r\\n?/g, '\\n');
  const lines = [];
  let more = 0, line = 1, counted = 0;
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)); ) {
    for (let i; (i = text.indexOf('\\n', counted)) >= 0 && i < m.index; counted = i + 1) line++;
    let stop = text.indexOf('\\n', m.index);
    if (stop < 0) stop = text.length;
    out.count++;
    if (lines.length < w.perFile) {
      const from = text.lastIndexOf('\\n', m.index - 1) + 1;
      lines.push({
        line,
        col: m.index - from,
        before: cutStart(text.slice(Math.max(from, m.index - 400), m.index), 24),
        hit: m[0],
        after: text.slice(m.index + m[0].length, Math.min(stop, m.index + m[0].length + 160)).trimEnd(),
      });
      shown++;
    } else more++;
    // One row for a line, however often it has the text.
    re.lastIndex = stop + 1;
    if (stop >= text.length || shown >= w.lines) break;
  }
  if (lines.length) out.files.push({ rel, lines, more });
}
(async () => {
  // Some at a time: opening a file takes far longer than looking through it, the more so with a virus scanner.
  for (let i = 0; i < w.files.length && !out.cut; i += 32) {
    const some = w.files.slice(i, i + 32);
    const bufs = await Promise.all(some.map(load));
    for (let k = 0; k < some.length && !out.cut; k++) {
      if (bufs[k] === BIG) out.big++;
      else if (bufs[k]) look(some[k], bufs[k]);
      if (shown >= w.lines) out.cut = 'many';
    }
    if (!out.cut && Date.now() > end && i + 32 < w.files.length) out.cut = 'slow';
  }
  parentPort.postMessage(out);
})();
`;

/** `files`: from the project's folder, in the order they are to come. Undefined when it was called off. */
export function findText(root: string, files: string[], query: string, signal?: AbortSignal, limits: Partial<typeof FIND_LIMITS> = {}): Promise<FoundText | undefined> {
  // A line at a time: a line end that was pasted along would find nothing.
  const wanted = query.replace(/[\r\n]+$/, '');
  if (!wanted.trim() || /[\r\n]/.test(wanted)) return Promise.resolve({ files: [], count: 0, big: 0 });
  if (signal?.aborted) return Promise.resolve(undefined);
  const lim = { ...FIND_LIMITS, ...limits };
  return new Promise((resolve, reject) => {
    const worker = new Worker(SRC, { eval: true, workerData: { root, files: files.filter((f) => !NO_TEXT.test(f)), query: wanted, cp949: cp949Codes(), ...lim } });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', off);
      worker.removeAllListeners();
      // What it still says while it ends is of no interest, but an error nobody listens for would end the server.
      worker.on('error', () => undefined);
      void worker.terminate();
      settle();
    };
    const off = () => finish(() => resolve(undefined));
    // It minds its time between files; one that does not come (a drive that is gone) is waited for no longer.
    const timer = setTimeout(() => finish(() => reject(new Error('파일을 읽는 데 너무 오래 걸려서 멈췄어요. 잠시 뒤에 다시 찾아 주세요.'))), lim.ms * 2);
    signal?.addEventListener('abort', off, { once: true });
    worker.once('message', (r: FoundText) => finish(() => resolve(r)));
    worker.once('error', (e) => finish(() => reject(e)));
    worker.once('exit', (code) => finish(() => reject(new Error(`찾다가 멈췄어요 (코드 ${code})`))));
  });
}
