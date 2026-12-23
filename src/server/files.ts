// State files (config, projects, conversations, secrets): whole-or-nothing writes, and broken files kept aside.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Says no once another server has taken the data folder over: what this one still holds is older than what is there. */
let mine: () => boolean = () => true;
export const writeOnlyWhile = (fn: () => boolean): void => void (mine = fn);

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Writes the whole file or leaves the old one: the text goes to a temporary file first and replaces the real one in a
 * single rename, so a forced shutdown or power cut mid-save can't leave half a file behind.
 */
export function writeFileAtomic(file: string, text: string): void {
  if (!mine()) throw new Error('이 창의 Ai-De가 멈춰 있는 동안 새로 켠 Ai-De가 이 자료를 쓰고 있어서 저장하지 않았어요');
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      /* left; the next save writes it again */
    }
    throw e;
  }
  closeSync(fd);
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e: any) {
      // A virus scanner or indexer may hold the file for a moment.
      if (i < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) {
        pause(50 * (i + 1));
        continue;
      }
      try {
        // Still held: writing in place beats losing the save.
        writeFileSync(file, text, 'utf8');
      } catch (e2: any) {
        // The file may be half written now, and the whole of it is in the other one: that stays.
        throw Object.assign(new Error(`${path.basename(file)}에 쓰지 못했어요 (${e2?.code ?? e2?.message ?? e2}). 저장하려던 내용은 ${tmp} 에 있어요`), { code: e2?.code });
      }
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      return;
    }
  }
}

/** A file name part for "when": 2026-12-18T12-04-02-863Z. */
export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Reads a JSON state file. Missing: `{}` (a first run). Unreadable or the wrong shape: the file is renamed to
 * `<name>.bad-<time>` so the next save can't overwrite it, and `moved` says where it went.
 */
export function readJsonFile<T>(file: string, valid: (v: any) => boolean): { value?: T; moved?: string } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return {};
    throw e;
  }
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (valid(v)) return { value: v as T };
  } catch {
    /* broken: kept aside below */
  }
  const moved = `${file}.bad-${stamp()}`;
  renameSync(file, moved);
  return { moved };
}
