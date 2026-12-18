// Turn checkpoints: snapshots of the project's files kept in a private git store (outside the project), so the user can
// put files back the way they were before a turn. Works for projects without git too, and never touches the user's own
// .git, index or refs. Files the project's .gitignore ignores are neither saved nor restored.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FileChange } from './types';

const MAX_NEW_FILES = 30_000;
const MAX_NEW_BYTES = 1024 * 1024 * 1024;
/** Bigger files are left out of snapshots (and so never restored), instead of copying them into the app data folder. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'AgentIDE',
  GIT_AUTHOR_EMAIL: 'agentide@localhost',
  GIT_COMMITTER_NAME: 'AgentIDE',
  GIT_COMMITTER_EMAIL: 'agentide@localhost',
};

export class Checkpoints {
  private chain: Promise<unknown> = Promise.resolve();
  private last?: { tree: string; commit: string };
  private ready = false;
  /** Why checkpoints are off for this project (set once, shown to the user once). */
  disabled?: string;

  constructor(
    private readonly workTree: string,
    private readonly store: string,
  ) {}

  /** Runs one operation at a time: snapshots and restores share the private index. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private run(args: string[], opts: { env?: Record<string, string>; input?: string; timeoutMs?: number; cwd?: string; raw?: boolean } = {}): Promise<GitResult> {
    const full = [
      ...(opts.raw ? [] : [`--git-dir=${this.store}`, `--work-tree=${this.workTree}`]),
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'gc.auto=0',
      ...args,
    ];
    return new Promise((resolve) => {
      const child = spawn('git', full, {
        cwd: opts.cwd ?? this.workTree,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...IDENTITY, ...(opts.env ?? {}) },
        windowsHide: true,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, opts.timeoutMs ?? 60000);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e: any) => {
        clearTimeout(timer);
        if (e?.code === 'ENOENT') this.disabled = 'git을 찾지 못했어. Git for Windows를 설치하면 켜져';
        resolve({ code: -1, stdout: '', stderr: e.message, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut });
      });
      if (opts.input !== undefined) child.stdin.end(opts.input);
      else child.stdin.end();
    });
  }

  private async init(): Promise<void> {
    if (this.ready) return;
    if (!existsSync(path.join(this.store, 'HEAD'))) {
      mkdirSync(this.store, { recursive: true });
      const r = await this.run(['init', '--bare', '-q', this.store], { cwd: this.store, raw: true });
      if (r.code !== 0) throw new Error(`되돌리기 저장소를 만들지 못했어: ${r.stderr.trim()}`);
    }
    mkdirSync(path.join(this.store, 'info'), { recursive: true });
    // Byte-exact copies: no line-ending conversion, no clean/smudge filters (Git LFS) from the project's .gitattributes.
    writeFileSync(path.join(this.store, 'info', 'attributes'), '* -text -filter -ident !eol !working-tree-encoding\n', 'utf8');
    const head = await this.run(['rev-parse', '-q', '--verify', 'refs/heads/main^{commit}']);
    if (head.code === 0) {
      const commit = head.stdout.trim();
      const tree = await this.run(['rev-parse', `${commit}^{tree}`]);
      if (tree.code === 0) this.last = { commit, tree: tree.stdout.trim() };
    }
    this.ready = true;
  }

  private indexFile(): string {
    return path.join(this.store, 'snap-index');
  }

  /** Leaves out huge files and stops for folders that would copy too much (e.g. node_modules without a .gitignore). */
  private async guardNewFiles(): Promise<boolean> {
    const r = await this.run(['ls-files', '--others', '--exclude-standard', '-z'], { env: { GIT_INDEX_FILE: this.indexFile() }, timeoutMs: 120000 });
    if (r.timedOut) {
      this.disabled = '프로젝트 파일이 너무 많아서 목록을 읽는 데 시간이 너무 걸려';
      return false;
    }
    if (r.code !== 0) return true;
    const entries = r.stdout.split('\0').filter(Boolean);
    // Nested repositories show up as "dir/": git can't snapshot them as files, and they have their own history.
    const nested = entries.filter((f) => f.endsWith('/'));
    const files = entries.filter((f) => !f.endsWith('/'));
    if (files.length > MAX_NEW_FILES) {
      this.disabled = `새 파일이 ${files.length}개라서 너무 많아 (.gitignore에 node_modules 같은 폴더를 넣어 줘)`;
      return false;
    }
    let total = 0;
    const big: string[] = [];
    for (const f of files) {
      try {
        const size = statSync(path.join(this.workTree, f)).size;
        if (size > MAX_FILE_BYTES) big.push(f);
        else total += size;
      } catch {
        /* vanished meanwhile */
      }
    }
    if (total > MAX_NEW_BYTES) {
      this.disabled = `새 파일이 ${Math.round(total / 1048576)}MB라서 너무 커 (.gitignore에 빌드 결과 폴더를 넣어 줘)`;
      return false;
    }
    if (big.length || nested.length) {
      const esc = (p: string) => '/' + p.replace(/([\\*?[\]!#])/g, '\\$1');
      const file = path.join(this.store, 'info', 'exclude');
      let have = '';
      try {
        have = readFileSync(file, 'utf8');
      } catch {
        /* none yet */
      }
      const known = new Set(have.split(/\r?\n/));
      const add = [...big, ...nested].map(esc).filter((l) => !known.has(l));
      if (add.length) appendFileSync(file, add.join('\n') + '\n', 'utf8');
    }
    return true;
  }

  private async snapshotInner(label: string): Promise<string | null> {
    if (this.disabled) return null;
    await this.init();
    const env = { GIT_INDEX_FILE: this.indexFile() };
    if (!(await this.guardNewFiles())) return null;
    const first = !existsSync(env.GIT_INDEX_FILE);
    const add = await this.run(['add', '-A', '--', '.'], { env, timeoutMs: first ? 180000 : 90000 });
    if (add.code !== 0) {
      try {
        unlinkSync(env.GIT_INDEX_FILE + '.lock');
      } catch {
        /* no stale lock */
      }
      if (add.timedOut) this.disabled = '파일을 저장하는 데 시간이 너무 걸려';
      return null;
    }
    const wt = await this.run(['write-tree'], { env });
    if (wt.code !== 0) return null;
    const tree = wt.stdout.trim();
    if (this.last?.tree === tree) return this.last.commit;
    const args = ['commit-tree', tree, '-m', label];
    if (this.last) args.push('-p', this.last.commit);
    const ct = await this.run(args);
    if (ct.code !== 0) return null;
    const commit = ct.stdout.trim();
    await this.run(['update-ref', 'refs/heads/main', commit]);
    this.last = { tree, commit };
    return commit;
  }

  /** Saves the project's files. Returns the checkpoint id (unchanged files give the previous id), or null when off or failed. */
  snapshot(label: string): Promise<string | null> {
    return this.lock(() => this.snapshotInner(label).catch(() => null));
  }

  private async changesInner(from: string, to: string): Promise<FileChange[]> {
    const r = await this.run(['diff-tree', '-r', '--no-renames', '-z', from, to]);
    if (r.code !== 0) throw new Error(`변경 목록을 읽지 못했어: ${r.stderr.trim()}`);
    // Raw format: ":<mode> <mode> <sha> <sha> <status>\0<path>\0" per entry.
    const parts = r.stdout.split('\0');
    const out: FileChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i].trim();
      const file = parts[i + 1];
      const m = /^:(\d+) (\d+) \S+ \S+ ([A-Z])/.exec(meta);
      if (!m || !file) continue;
      // Nested repositories (gitlinks) and symlinks are not files we can put back.
      if ([m[1], m[2]].some((mode) => mode === '160000' || mode === '120000')) continue;
      out.push({ path: file, status: m[3] === 'T' ? 'M' : m[3] });
    }
    return out;
  }

  private async valid(id: string): Promise<boolean> {
    if (!SHA_RE.test(id)) return false;
    await this.init();
    return (await this.run(['cat-file', '-e', `${id}^{commit}`])).code === 0;
  }

  /** Files that differ between two checkpoints. */
  changes(from: string, to: string): Promise<FileChange[]> {
    return this.lock(async () => {
      if (!(await this.valid(from)) || !(await this.valid(to))) throw new Error('없는 체크포인트야');
      return this.changesInner(from, to);
    });
  }

  /** Unified diff between two checkpoints, cut at maxChars. */
  diff(from: string, to: string, maxChars = 400_000): Promise<{ diff: string; truncated: boolean }> {
    return this.lock(async () => {
      if (!(await this.valid(from)) || !(await this.valid(to))) throw new Error('없는 체크포인트야');
      const r = await this.run(['diff', '--no-color', '--no-ext-diff', from, to]);
      if (r.code !== 0) throw new Error(`diff를 만들지 못했어: ${r.stderr.trim()}`);
      return r.stdout.length > maxChars ? { diff: r.stdout.slice(0, maxChars), truncated: true } : { diff: r.stdout, truncated: false };
    });
  }

  /** What restoring would change: the current files against the checkpoint. */
  preview(target: string): Promise<FileChange[]> {
    return this.lock(async () => {
      if (!(await this.valid(target))) throw new Error('없는 체크포인트야. 오래돼서 지워졌을 수 있어.');
      const now = await this.snapshotInner('미리 보기');
      if (!now) throw new Error(this.disabled ? `되돌리기가 꺼져 있어: ${this.disabled}` : '지금 파일 상태를 저장하지 못했어');
      return this.changesInner(now, target);
    });
  }

  /**
   * Puts the project's files back to a checkpoint. The current state is saved first (backup), so the restore itself can be
   * undone by restoring the backup.
   */
  restore(target: string): Promise<{ backup: string; changes: FileChange[]; errors: string[] }> {
    return this.lock(async () => {
      if (!(await this.valid(target))) throw new Error('없는 체크포인트야. 오래돼서 지워졌을 수 있어.');
      const backup = await this.snapshotInner('되돌리기 전');
      if (!backup) throw new Error(this.disabled ? `되돌리기가 꺼져 있어: ${this.disabled}` : '지금 파일 상태를 저장하지 못했어');
      const changes = await this.changesInner(backup, target);
      const errors: string[] = [];
      // Deletions first, so a folder that becomes a file (or the reverse) has room.
      for (const c of changes.filter((x) => x.status === 'D')) {
        const abs = path.join(this.workTree, c.path);
        try {
          await fsp.unlink(abs);
          this.removeEmptyParents(path.dirname(abs));
        } catch (e: any) {
          if (e?.code !== 'ENOENT') errors.push(`${c.path}: ${e?.message ?? e}`);
        }
      }
      const write = changes.filter((x) => x.status !== 'D').map((x) => x.path);
      if (write.length) {
        const env = { GIT_INDEX_FILE: path.join(this.store, 'restore-index') };
        try {
          const rt = await this.run(['read-tree', target], { env });
          if (rt.code !== 0) throw new Error(rt.stderr.trim());
          const co = await this.run(['checkout-index', '-f', '-z', '--stdin'], { env, input: write.join('\0') + '\0', timeoutMs: 180000 });
          if (co.code !== 0) errors.push(co.stderr.trim().slice(0, 1000));
        } finally {
          try {
            unlinkSync(env.GIT_INDEX_FILE);
          } catch {
            /* not written */
          }
        }
      }
      // The next turn's "before" should be the restored state.
      await this.snapshotInner('되돌린 뒤');
      return { backup, changes, errors };
    });
  }

  private removeEmptyParents(dir: string): void {
    const root = path.resolve(this.workTree);
    let d = path.resolve(dir);
    while (d.length > root.length && d.toLowerCase().startsWith(root.toLowerCase())) {
      try {
        if (readdirSync(d).length) return;
        rmdirSync(d);
      } catch {
        return;
      }
      d = path.dirname(d);
    }
  }
}
