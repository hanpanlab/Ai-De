// Gives files their line endings back when all of them were turned over beside another change: a script an agent wrote does
// that on Windows (Python's open() writes CRLF), and every line of the file would count as changed. A file with nothing else
// changed was meant to be so, and with the project's rules for it (.gitattributes, .editorconfig) so may all of them.
import { promises as fsp } from 'node:fs';

/** Whether the project's own rules for line endings are among these files. */
export const setsLineEnds = (files: string[]): boolean => files.some((f) => /(^|\/)\.(gitattributes|editorconfig)$/.test(f));

/** Whether a request speaks of line endings: then what became of them was asked for. */
export const asksLineEnds = (text: string): boolean => /줄\s?바꿈|개행|줄\s?끝|\b(cr)?lf\b|\beol\b|line[ -]?(ending|break)|newline/i.test(text);

/** Whether an agent says that it changed them on purpose: more narrowly, for "줄바꿈" may as well be about a screen. */
export const saysLineEnds = (text: string): boolean => /\b(cr)?lf\b|\beol\b|line[ -]?ending|(줄\s?바꿈|개행)\s?(문자|형식|방식|코드)/i.test(text);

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
