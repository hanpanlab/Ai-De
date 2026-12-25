// What the project could be checked with, for one that has no check command yet: its own tests, as its last commit has
// them, with what a fresh folder needs before they can run. Only ever offered; the user says yes to it.
import { git } from './git';
import { which } from './proc';
import type { CheckOffer } from './types';

/** Waits for changes or for a person instead of ending. */
const NEVER_ENDS = /--watch(All)?(=true)?(?![\w=-])|\bvitest\s+(watch|dev)\b|\breact-scripts\s+test\b|\bng\s+test\b|\bcypress\s+open\b|--ui\b|\bnodemon\b/;

/** From the names next to the project's files (`names`) and package.json's text; `has`: whether a program is on this PC. */
export function checkFrom(names: Set<string>, pkg: string | undefined, has: (program: string) => boolean): CheckOffer | undefined {
  if (pkg !== undefined) {
    let p: any;
    try {
      p = JSON.parse(pkg.replace(/^\ufeff/, ''));
    } catch {
      return undefined;
    }
    const test = p?.scripts?.test;
    if (typeof test !== 'string' || !test.trim() || test.includes('no test specified') || NEVER_ENDS.test(test)) return undefined;
    const said = /^(npm|pnpm|yarn|bun)@(\d+)/.exec(typeof p.packageManager === 'string' ? p.packageManager : '');
    const bun = names.has('bun.lock') || names.has('bun.lockb');
    const npm = names.has('package-lock.json') || names.has('npm-shrinkwrap.json');
    const by = said?.[1] ?? (names.has('pnpm-lock.yaml') ? 'pnpm' : names.has('yarn.lock') ? 'yarn' : bun ? 'bun' : 'npm');
    if (!has(by)) return undefined;
    const needs = [p.dependencies, p.devDependencies, p.optionalDependencies, p.workspaces].some((d) => d && Object.keys(d).length > 0);
    const install = {
      npm: npm ? 'npm ci' : 'npm install',
      pnpm: names.has('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : 'pnpm install',
      yarn: !names.has('yarn.lock') ? 'yarn install' : names.has('.yarnrc.yml') || Number(said?.[2] ?? 1) > 1 ? 'yarn install --immutable' : 'yarn install --frozen-lockfile',
      bun: bun ? 'bun install --frozen-lockfile' : 'bun install',
    }[by]!;
    // `bun test` is bun's own test runner, not the project's script.
    return { setup: needs ? install : '', check: by === 'bun' ? 'bun run test' : `${by} test` };
  }
  if (names.has('Cargo.toml') && has('cargo')) return { setup: '', check: 'cargo test' };
  if (names.has('go.mod') && has('go')) return { setup: '', check: 'go test ./...' };
  return undefined;
}

export async function offerCheck(dir: string): Promise<CheckOffer | undefined> {
  // Task folders start from the last commit: a file that is in none is not there. Names are those of `dir`, which may lie
  // inside the repository; a workspace keeps its lock file at the top.
  const list = async (...more: string[]) => (await git(dir, ['ls-tree', '-z', '--name-only', ...more, 'HEAD'])).stdout.split('\0').filter(Boolean);
  const own = new Set(await list());
  if (!own.size) return undefined;
  const pkg = own.has('package.json') ? await git(dir, ['show', 'HEAD:./package.json']) : undefined;
  if (pkg && pkg.code !== 0) return undefined;
  const top = (await list('--full-tree')).filter((n) => /lock|shrinkwrap|^\.yarnrc\.yml$/.test(n));
  return checkFrom(new Set([...own, ...top]), pkg?.stdout, (p) => !!which(p));
}
