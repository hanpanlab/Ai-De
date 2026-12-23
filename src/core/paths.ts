import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** True when a `path.relative` result leaves its base: "..", "../x", or another drive (an absolute result). "..notes.txt" stays. */
export function leaves(rel: string): boolean {
  return rel === '..' || /^\.\.[\\/]/.test(rel) || path.isAbsolute(rel);
}

/** True when `child` is `parent` itself or somewhere under it. */
export function within(parent: string, child: string): boolean {
  return !leaves(path.relative(parent, child));
}

/** A name Windows opens as .git: any case, trailing dots/spaces dropped, an NTFS stream suffix (".git::$INDEX_ALLOCATION"). */
export function isGitName(seg: string): boolean {
  return seg.split(':')[0].replace(/[. ]+$/, '').toLowerCase() === '.git';
}

export function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Where `abs` (inside `root` by its letters) really is on disk: the path itself when it exists, else the nearest folder
 * above it that does, with the rest added. Throws when a link or junction on the way leads outside `root`, or points
 * nowhere (writing through it would create its target, wherever that is). Real names also undo 8.3 short names.
 */
export function realInside(root: string, abs: string, outside = '프로젝트 밖을 가리키는 링크예요'): string {
  const realRoot = realOrSelf(root);
  let base = abs;
  const rest: string[] = [];
  for (;;) {
    let exists = true;
    try {
      lstatSync(base);
    } catch {
      exists = false;
    }
    if (exists) break;
    const up = path.dirname(base);
    if (up === base) return abs;
    rest.unshift(path.basename(base));
    base = up;
  }
  let real: string;
  try {
    real = realpathSync.native(base);
  } catch {
    throw new Error('없는 곳을 가리키는 링크예요');
  }
  const out = path.join(real, ...rest);
  if (leaves(path.relative(realRoot, out))) throw new Error(outside);
  return out;
}
