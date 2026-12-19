// Thin git wrapper for worktree-based parallel tasks and diff views.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { run } from './proc';

export async function git(cwd: string, args: string[], timeoutMs = 60000) {
  return run('git', args, cwd, timeoutMs);
}

export async function isGitRepo(dir: string): Promise<boolean> {
  const r = await git(dir, ['rev-parse', '--is-inside-work-tree']);
  return r.code === 0 && r.stdout.trim() === 'true';
}

export async function headCommit(dir: string): Promise<string | undefined> {
  const r = await git(dir, ['rev-parse', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

async function identityArgs(dir: string, agentName: string): Promise<string[]> {
  const email = await git(dir, ['config', 'user.email']);
  const name = await git(dir, ['config', 'user.name']);
  const args: string[] = [];
  if (!email.stdout.trim()) args.push('-c', 'user.email=agentide@localhost');
  if (!name.stdout.trim()) args.push('-c', `user.name=Agent 아이-데 (${agentName})`);
  return args;
}

/** The branch checked out in a folder, or undefined (a commit rather than a branch). */
export async function currentBranch(dir: string): Promise<string | undefined> {
  const r = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

export async function createWorktree(repo: string, wtPath: string, branch: string, base: string): Promise<void> {
  const r = await git(repo, ['worktree', 'add', '-b', branch, wtPath, base]);
  if (r.code !== 0) throw new Error(`worktree 생성 실패: ${r.stderr.trim() || r.stdout.trim()}`);
}

/**
 * Stage and commit everything in a worktree. Returns false when there was nothing to commit.
 * `keep`: files the task's setup made or copied (see fingerprints); those still as setup left them stay out of the commit.
 */
export async function commitAll(wt: string, message: string, agentName: string, keep?: Map<string, string>): Promise<{ committed: boolean; held: number }> {
  // A failed add (a nested repository without a commit, a file held open) would commit nothing, as if the agent changed
  // nothing: the task fails instead, its folder kept.
  const add = await git(wt, ['add', '-A']);
  if (add.code !== 0) throw new Error(`커밋 실패 (git add): ${(add.stderr || add.stdout).trim().slice(0, 800)}`);
  let held = 0;
  if (keep?.size) {
    const now = await fingerprints(wt, [...keep.keys()]);
    const same = [...keep].filter(([p, h]) => now.get(p) === h).map(([p]) => p);
    // "sub/" (a folder, or a nested repository git keeps as one entry) is reset as "sub".
    for (const batch of batches(same.map((p) => p.replace(/\/$/, '')))) {
      const r = await git(wt, ['--literal-pathspecs', 'reset', '-q', '--', ...batch]);
      // Committing now would take in the files setup made (a copied .env): stop instead.
      if (r.code !== 0) throw new Error(`준비로 생긴 파일을 커밋에서 빼지 못해서 커밋하지 않았어요: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    }
    held = same.length;
  }
  const staged = await git(wt, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) return { committed: false, held };
  const r = await git(wt, [...(await identityArgs(wt, agentName)), 'commit', '-m', message, '--no-verify']);
  if (r.code !== 0) throw new Error(`커밋 실패: ${r.stderr.trim() || r.stdout.trim()}`);
  return { committed: true, held };
}

/** Paths in groups short enough for one command line. */
function batches(paths: string[], max = 12000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const p of paths) {
    if (cur.length && len + p.length + 3 > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(p);
    len += p.length + 3;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Paths git would commit in a working tree now: new, changed or deleted, relative with forward slashes. */
export async function changedPaths(dir: string): Promise<string[]> {
  const r = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  if (r.code !== 0) return [];
  return r.stdout
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => e.slice(3));
}

/**
 * What each path holds now, to tell later whether it changed: a hash of a file's bytes, "-" for one that isn't there,
 * "link:<target>" and "dir" for a link and a folder (a nested repository shows up as one). Only compared with itself, so
 * it need not match git's ids; every path gets its own answer, so one odd path can't spoil the others.
 */
export async function fingerprints(dir: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const p of paths) out.set(p, await fingerprint(path.join(dir, p.replace(/\/$/, ''))));
  return out;
}

async function fingerprint(file: string): Promise<string> {
  let st;
  try {
    st = await fsp.lstat(file);
  } catch {
    return '-';
  }
  if (st.isSymbolicLink()) return `link:${await fsp.readlink(file).catch(() => '?')}`;
  if (st.isDirectory()) return 'dir';
  try {
    const h = createHash('sha1');
    for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
    return h.digest('hex');
  } catch {
    // Held open by another program: its size and time still tell a change apart.
    return `?${st.size}:${st.mtimeMs}`;
  }
}

/** True when the working tree has edits or untracked files that are not committed. */
export async function hasChanges(dir: string): Promise<boolean> {
  const r = await git(dir, ['status', '--porcelain']);
  return r.code === 0 && r.stdout.trim() !== '';
}

export async function diffStat(repo: string, base: string, ref: string): Promise<string> {
  const r = await git(repo, ['diff', '--stat', `${base}..${ref}`]);
  return r.stdout.trim();
}

export async function diffRange(repo: string, base: string, ref: string): Promise<string> {
  const r = await git(repo, ['diff', `${base}..${ref}`]);
  return r.stdout;
}

/** Uncommitted changes of a working tree, including untracked files listed as new. */
export async function workingDiff(dir: string): Promise<{ diff: string; status: string }> {
  const hasHead = (await headCommit(dir)) !== undefined;
  const d = hasHead ? await git(dir, ['diff', 'HEAD']) : await git(dir, ['diff', '--cached']);
  const s = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return { diff: d.stdout, status: s.stdout };
}

/** A merge, rebase, cherry-pick or revert the user has under way in the repository, or undefined. */
export async function operationInProgress(repo: string): Promise<string | undefined> {
  for (const [ref, name] of [
    ['MERGE_HEAD', '병합(merge)'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ]) {
    if ((await git(repo, ['rev-parse', '-q', '--verify', ref])).code === 0) return name;
  }
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const p = await git(repo, ['rev-parse', '--git-path', dir]);
    if (p.code === 0 && existsSync(path.resolve(repo, p.stdout.trim()))) return 'rebase';
  }
  return undefined;
}

/**
 * Merges a task branch. A merge that stops on conflicts is aborted, so the project is left as it was; a merge the user
 * already had under way is never touched (aborting it would throw away their conflict resolution).
 * `aborted` says whether a merge was started and then taken back.
 */
export async function mergeBranch(repo: string, branch: string, message: string): Promise<{ ok: boolean; output: string; aborted: boolean }> {
  const busy = await operationInProgress(repo);
  if (busy) return { ok: false, aborted: false, output: `프로젝트에서 진행 중인 git 작업(${busy})이 있어요. 그걸 끝내거나 취소한 뒤에 병합해 주세요.` };
  const r = await git(repo, [...(await identityArgs(repo, 'merge')), 'merge', '--no-ff', '--no-edit', '-m', message, branch]);
  if (r.code === 0) return { ok: true, aborted: false, output: r.stdout.trim() };
  const out = (r.stdout + '\n' + r.stderr).trim();
  // MERGE_HEAD was not there before (checked above), so one now is this merge's own.
  const mh = await git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mh.code !== 0) return { ok: false, aborted: false, output: out };
  await git(repo, ['merge', '--abort']);
  return { ok: false, aborted: true, output: out };
}

/**
 * Removes a task's worktree folder and branch. Returns the folder when it is still there (another program holds files in
 * it), so the caller can say so instead of leaving it behind silently.
 */
export async function removeWorktree(repo: string, wtPath: string, branch?: string): Promise<string | undefined> {
  await git(repo, ['worktree', 'remove', '--force', wtPath]);
  // An editor or terminal may hold the folder for a moment; links inside are removed, never followed.
  for (let i = 0; i < 4 && existsSync(wtPath); i++) {
    await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    await fsp.rm(wtPath, { recursive: true, force: true }).catch(() => undefined);
  }
  await git(repo, ['worktree', 'prune']);
  if (branch) await git(repo, ['branch', '-D', branch]);
  return existsSync(wtPath) ? wtPath : undefined;
}
