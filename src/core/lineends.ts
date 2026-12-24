// Gives files their line endings back when all of them were turned over beside another change: a script an agent wrote does
// that on Windows (Python's open() writes CRLF), and every line of the file would count as changed. A file with nothing else
// changed was meant to be so, and with the project's rules for it (.gitattributes, .editorconfig) so may all of them.
import { promises as fsp } from 'node:fs';

/** Whether the project's own rules for line endings are among these files. */
export const setsLineEnds = (files: string[]): boolean => files.some((f) => /(^|\/)\.(gitattributes|editorconfig)$/.test(f));

/** Whether a request speaks of line endings: then what became of them was asked for. */
export const asksLineEnds = (text: string): boolean => /줄\s?바꿈|개행|줄\s?끝|\b(cr)?lf\b|\beol\b|line[ -]?(ending|break)|newline/i.test(text);

const KIND = String.raw`(?:\b(?:cr)?lf\b|(?:줄\s?바꿈|개행)\s?(?:문자|형식|방식|코드))`;
const DID = String.raw`(?:바꿨|바꾸었|바꾼|바꿈|바꿉|바꿀게|바꿔서|바꿔\s?[놨놓뒀둔썼]|맞췄|맞춘|맞춰서|맞춰\s?[놨놓뒀둔]|고쳤|(?:변환|통일|전환|저장)(?:했|한|함|합|할게|해서|해\s?[놨놓뒀둔]|(?=\s*(?:[.,)]|$))))(?!을|다면|으면|는지)`;
/** An agent's own doing: "바꿨어" or "converted to LF", not "바뀌었어" or "was converted". */
const MEANT = [new RegExp(`${KIND}.{0,30}?${DID}`, 'i'), /(?<!\b(?:is|are|was|were|been|be|got|gets)\s(?:\w+\s)?)\b(?:convert|chang|normali[sz]|switch)(?:ed|ing)\b.{0,60}\b(?:(?:cr)?lf|line[ -]?endings?|eol)\b/i];
const NOT_MEANT = /돌려|되돌|원래대로|실수|모르게|저절로|자동으로|\b(?:may|might|could|would|if|not|never|accident\w*|restor\w*|revert\w*)\b|n't\b/i;
/**
 * Whether an agent says that it changed them on purpose. One that only speaks of them, or warns that they may have changed,
 * did not mean to, and it speaks of them a lot once it was told that the app gave them back.
 */
export const saysLineEnds = (text: string): boolean => text.split(/(?<=[.!?])\s+|\n/).some((s) => MEANT.some((m) => m.test(s)) && !NOT_MEANT.test(s));

/** Changed files with more changed than their line endings, and those too. `numstat`: git's `--numstat -z` of the change, with these options more; '' when it failed. */
export async function turnedOver(numstat: (...more: string[]) => Promise<string>): Promise<string[]> {
  const counts = async (...more: string[]) =>
    new Map(
      (await numstat(...more)).split('\0').flatMap((l) => {
        const m = /^(\d+)\t(\d+)\t([^]+)$/.exec(l);
        return m ? [[m[3], Number(m[1]) + Number(m[2])] as const] : [];
      }),
    );
  const [all, real] = await Promise.all([counts(), counts('--ignore-cr-at-eol')]);
  return [...all].filter(([p, n]) => (real.get(p) ?? 0) > 0 && real.get(p)! < n).map(([p]) => p);
}

/** Writes a file with the line endings it had as `was`, if all of them are of the other kind now. True when it did. */
export async function giveBack(file: string, was: string): Promise<boolean> {
  const from = lineEnds(was);
  const seen = from && (await fsp.lstat(file).catch(() => undefined));
  if (!seen || !seen.isFile()) return false;
  // Byte for byte, whatever the encoding.
  const text = (await fsp.readFile(file).catch(() => undefined))?.toString('latin1');
  const now = text && lineEnds(text);
  if (!now || now === from) return false;
  const out = Buffer.from(from === 'lf' ? text.replace(/\r\n/g, '\n') : text.replace(/\n/g, '\r\n'), 'latin1');
  // Written by another program meanwhile: that is newer.
  const st = await fsp.lstat(file).catch(() => undefined);
  if (st?.mtimeMs !== seen.mtimeMs || st.size !== seen.size) return false;
  return fsp.writeFile(file, out).then(
    () => true,
    () => false,
  );
}

/** The one way all lines of a text end; undefined when they differ, or there are none. */
function lineEnds(text: string): 'lf' | 'crlf' | undefined {
  const lf = text.split('\n').length - 1;
  const crlf = text.split('\r\n').length - 1;
  return !lf ? undefined : !crlf ? 'lf' : crlf === lf ? 'crlf' : undefined;
}
