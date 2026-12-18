// Thin git wrapper for worktree-based parallel tasks and diff views.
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
  if (!name.stdout.trim()) args.push('-c', `user.name=AgentIDE (${agentName})`);
  return args;
}

export async function createWorktree(repo: string, wtPath: string, branch: string, base: string): Promise<void> {
  const r = await git(repo, ['worktree', 'add', '-b', branch, wtPath, base]);
  if (r.code !== 0) throw new Error(`worktree 생성 실패: ${r.stderr.trim() || r.stdout.trim()}`);
}

/** Stage and commit everything in a worktree. Returns false when there was nothing to commit. */
export async function commitAll(wt: string, message: string, agentName: string): Promise<boolean> {
  await git(wt, ['add', '-A']);
  const st = await git(wt, ['status', '--porcelain']);
  if (!st.stdout.trim()) return false;
  const r = await git(wt, [...(await identityArgs(wt, agentName)), 'commit', '-m', message, '--no-verify']);
  if (r.code !== 0) throw new Error(`커밋 실패: ${r.stderr.trim() || r.stdout.trim()}`);
  return true;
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

export async function mergeBranch(repo: string, branch: string, message: string): Promise<{ ok: boolean; output: string }> {
  const r = await git(repo, [...(await identityArgs(repo, 'merge')), 'merge', '--no-ff', '--no-edit', '-m', message, branch]);
  if (r.code === 0) return { ok: true, output: r.stdout.trim() };
  const out = (r.stdout + '\n' + r.stderr).trim();
  const mh = await git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mh.code === 0) await git(repo, ['merge', '--abort']);
  return { ok: false, output: out };
}

export async function removeWorktree(repo: string, wtPath: string, branch?: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', wtPath]);
  await git(repo, ['worktree', 'prune']);
  if (branch) await git(repo, ['branch', '-D', branch]);
}
