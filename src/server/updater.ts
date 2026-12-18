// In-app updates. The app folder is a git clone of the AgentIDE repository, so an update is:
// fast-forward pull → `npm ci` when dependencies changed → build → restart (done by the server entry).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface UpdateInfo {
  supported: boolean;
  reason?: string;
  checking: boolean;
  applying: boolean;
  current?: string;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  checkedAt?: number;
  error?: string;
  log: string[];
}

interface RunResult {
  code: number;
  out: string;
}

/**
 * Env for git calls against the app's own repository. The user's fine-grained GITHUB_TOKEN can't read this private repo,
 * and the user chose to use the gh keyring login for updates only, so the token variables are dropped here and nowhere else.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return env;
}

function exec(file: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err: any, stdout, stderr) => {
      const out = `${stdout ?? ''}${stderr ?? ''}`.trim() || String(err?.message ?? '');
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out });
    });
  });
}

const firstLines = (s: string, n = 6) => s.split(/\r?\n/).filter(Boolean).slice(0, n).join('\n');

export class Updater {
  info: UpdateInfo = { supported: false, checking: false, applying: false, behind: 0, ahead: 0, dirty: false, commits: [], log: [] };

  constructor(
    private appRoot: string,
    private onChange: (info: UpdateInfo) => void,
  ) {
    if (!existsSync(path.join(appRoot, '.git'))) this.info.reason = '앱 폴더가 git 저장소가 아니라서 자동 업데이트를 못 해. GitHub에서 git clone으로 받은 폴더에서만 돼.';
  }

  private git(args: string[], timeoutMs = 30000) {
    return exec('git', args, this.appRoot, timeoutMs, gitEnv());
  }

  private set(patch: Partial<UpdateInfo>): void {
    this.info = { ...this.info, ...patch };
    this.onChange(this.info);
  }

  private say(line: string): void {
    this.set({ log: [...this.info.log, line].slice(-200) });
  }

  async check(): Promise<UpdateInfo> {
    if (this.info.reason && !existsSync(path.join(this.appRoot, '.git'))) return this.info;
    if (this.info.checking || this.info.applying) return this.info;
    this.set({ checking: true, error: undefined });
    try {
      const upstream = await this.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      if (upstream.code !== 0) {
        this.set({ supported: false, reason: '현재 브랜치에 연결된 원격 브랜치(upstream)가 없어서 업데이트를 확인할 수 없어.' });
        return this.info;
      }
      const fetched = await this.git(['fetch', '--quiet', '--prune'], 90000);
      if (fetched.code !== 0) throw new Error(`업데이트 확인 실패 (git fetch):\n${firstLines(fetched.out)}`);
      const [cur, behind, ahead, log, status] = await Promise.all([
        this.git(['rev-parse', '--short', 'HEAD']),
        this.git(['rev-list', '--count', 'HEAD..@{u}']),
        this.git(['rev-list', '--count', '@{u}..HEAD']),
        this.git(['log', '--format=%h %s', '-20', 'HEAD..@{u}']),
        this.git(['status', '--porcelain', '--untracked-files=no']),
      ]);
      this.set({
        supported: true,
        reason: undefined,
        current: cur.out,
        behind: Number(behind.out) || 0,
        ahead: Number(ahead.out) || 0,
        commits: log.out ? log.out.split(/\r?\n/) : [],
        dirty: status.out.length > 0,
        checkedAt: Date.now(),
      });
    } catch (e: any) {
      this.set({ error: String(e?.message ?? e), checkedAt: Date.now() });
    } finally {
      this.set({ checking: false });
    }
    return this.info;
  }

  /** Pulls and rebuilds. `beforeInstall` lets the caller stop agent processes that hold files in node_modules. Returns true when a restart is needed. */
  async apply(beforeInstall: () => Promise<void>): Promise<boolean> {
    if (this.info.applying) throw new Error('이미 업데이트 중이야');
    await this.check();
    const i = this.info;
    if (!i.supported) throw new Error(i.reason ?? '자동 업데이트를 쓸 수 없어');
    if (i.error) throw new Error(i.error);
    if (i.dirty) throw new Error('앱 폴더에 커밋하지 않은 수정이 있어서 자동 업데이트를 멈췄어. 수정을 커밋하거나 되돌린 뒤 다시 해 줘.');
    if (i.ahead > 0) throw new Error(`앱 폴더에 GitHub에 없는 커밋이 ${i.ahead}개 있어서 자동 업데이트를 멈췄어. 직접 git pull 해 줘.`);
    if (i.behind === 0) return false;

    this.set({ applying: true, error: undefined, log: [] });
    try {
      const before = (await this.git(['rev-parse', 'HEAD'])).out;
      this.say('새 버전을 받는 중… (git pull --ff-only)');
      const pull = await this.git(['pull', '--ff-only', '--quiet'], 120000);
      if (pull.code !== 0) throw new Error(`git pull 실패:\n${firstLines(pull.out)}`);
      const changed = (await this.git(['diff', '--name-only', before, 'HEAD'])).out.split(/\r?\n/);

      if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) {
        this.say('의존성이 바뀌어서 다시 설치하는 중… (npm ci, 1~2분)');
        await beforeInstall();
        const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
        const r = existsSync(npmCli)
          ? await exec(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund'], this.appRoot, 600000)
          : await exec('cmd.exe', ['/d', '/s', '/c', 'npm ci --no-audit --no-fund'], this.appRoot, 600000);
        if (r.code !== 0) throw new Error(`npm ci 실패:\n${firstLines(r.out, 12)}`);
      }

      this.say('빌드하는 중…');
      const b = await exec(process.execPath, ['scripts/build.mjs'], this.appRoot, 300000);
      if (b.code !== 0) throw new Error(`빌드 실패:\n${firstLines(b.out, 12)}`);
      this.say('다시 시작하는 중…');
      return true;
    } catch (e: any) {
      this.set({ error: String(e?.message ?? e) });
      throw e;
    } finally {
      this.set({ applying: false });
    }
  }
}
