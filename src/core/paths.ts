import path from 'node:path';

/** True when a `path.relative` result leaves its base: "..", "../x", or another drive (an absolute result). "..notes.txt" stays. */
export function leaves(rel: string): boolean {
  return rel === '..' || /^\.\.[\\/]/.test(rel) || path.isAbsolute(rel);
}

/** True when `child` is `parent` itself or somewhere under it. */
export function within(parent: string, child: string): boolean {
  return !leaves(path.relative(parent, child));
}
