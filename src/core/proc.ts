// Process helpers: command resolution on Windows, clean env, tree kill.
import { spawn, execFile, type SpawnOptions } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { AGY_COMMAND } from './presets';

let appRoot: string | undefined;
export function setAppRoot(dir: string): void {
  appRoot = dir;
}

export function getAppRoot(): string | undefined {
  return appRoot;
}

/** The installed app's runtime\ folder (beside app\): node.exe, npm and npx, and MinGit in git\. */
export function runtimeDir(): string | undefined {
  if (!appRoot) return undefined;
  const rt = path.join(path.dirname(path.resolve(appRoot)), 'runtime');
  return existsSync(path.join(rt, 'node.exe')) ? rt : undefined;
}

/**
 * Puts the installed app's own git and Node (with npm and npx) at the end of PATH, so they work without a separate
 * install, and a git or Node the user installed still comes first with its own settings. Agents, terminals and task
 * commands all inherit PATH from the server. Returns the folders added.
 */
export function addBundledTools(): string[] {
  const rt = runtimeDir();
  if (!rt) return [];
  const want = [path.join(rt, 'git', 'cmd'), rt].filter((d) => existsSync(d));
  const parts = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const add = want.filter((d) => !parts.some((p) => same(p, d)));
  if (add.length) process.env.PATH = [...parts, ...add].join(path.delimiter);
  return add;
}

/** The file is the installed app's own copy (under runtime\). */
export function isBundled(file: string | undefined): boolean {
  const rt = runtimeDir();
  return !!rt && !!file && path.resolve(file).toLowerCase().startsWith(path.resolve(rt).toLowerCase() + path.sep);
}

/** Env for child agents: drop variables that make a nested Claude Code refuse to start or misbehave. */
export function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT' || k === 'CLAUDE_CODE_SSE_PORT' || k === 'ELECTRON_RUN_AS_NODE') delete env[k];
  }
  if (extra) for (const [k, v] of Object.entries(extra)) env[k] = expandVars(v);
  return env;
}

export function expandVars(s: string): string {
  return s.replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] ?? m);
}

/** Where to get Antigravity CLI (agy): the CLI tab of its quick start. AGY_COMMAND is where its Windows installers
 * (install.ps1, install.cmd) put it. */
export const AGY_INSTALL_URL = 'https://antigravity.google/docs/getting-started/?tab=cli';

const isAgy = (file: string) => path.basename(file).toLowerCase() === 'agy.exe';

/** Whether Antigravity CLI is installed: where its installer puts it, or anywhere on PATH. */
export function agyInstalled(): boolean {
  return existsSync(expandVars(AGY_COMMAND)) || !!which('agy');
}

/**
 * A plain message when an agent's program is a full path that is not on this PC, before spawning it would only say
 * ENOENT; undefined when it is there, or when the command is a bare name found on PATH or not at all.
 */
export function missingProgram(name: string, rc: ResolvedCommand): string | undefined {
  const file = rc.plain?.file ?? rc.file;
  if (!path.isAbsolute(file) || existsSync(file)) return undefined;
  if (isAgy(file)) {
    return `${name}: Antigravity CLI(agy)가 이 PC에 설치돼 있지 않아요. ${AGY_INSTALL_URL} 에서 설치한 뒤 다시 확인해 주세요.`;
  }
  return `${name}: 실행 파일을 찾지 못했어요 (${file}). 에이전트 설정의 실행 명령을 확인해 주세요.`;
}

export function nodeRuntime(): { file: string; env: Record<string, string> } {
  // Inside Electron, run the Electron binary as plain Node so no separate Node install is needed.
  if (process.versions.electron) return { file: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  return { file: process.execPath, env: {} };
}

export function findPackageFile(pkg: string, rel: string): string | undefined {
  const bases = [appRoot, process.cwd(), path.dirname(process.argv[1] ?? '')].filter(Boolean) as string[];
  for (const base of bases) {
    let dir = path.resolve(base);
    for (let i = 0; i < 6; i++) {
      const cand = path.join(dir, 'node_modules', pkg, rel);
      if (existsSync(cand)) return cand;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  try {
    const req = createRequire(path.join(appRoot ?? process.cwd(), 'noop.js'));
    const main = req.resolve(pkg);
    let dir = path.dirname(main);
    for (let i = 0; i < 4; i++) {
      const cand = path.join(dir, rel);
      if (existsSync(cand)) return cand;
      dir = path.dirname(dir);
    }
  } catch {
    /* not resolvable */
  }
  return undefined;
}

/** Search PATH (with PATHEXT on Windows) for an executable. */
export function which(cmd: string): string | undefined {
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) return existsSync(cmd) ? cmd : undefined;
  // On Windows try PATHEXT first: npm bin folders hold an extensionless sh script next to foo.cmd.
  const exts = process.platform === 'win32' ? [...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase()), ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, cmd + ext);
      try {
        if (existsSync(cand) && statSync(cand).isFile()) return cand;
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

export interface ResolvedCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  shell: boolean;
  /** For shell: true, file and args before they were quoted for cmd.exe (for a caller that quotes for another shell). */
  plain?: { file: string; args: string[] };
}

export function resolveCommand(command: string, args: string[] = [], extraEnv?: Record<string, string>): ResolvedCommand {
  const expandedArgs = args.map(expandVars);
  if (command === '$node') {
    const rt = nodeRuntime();
    return { file: rt.file, args: expandedArgs, env: cleanEnv({ ...rt.env, ...extraEnv }), shell: false };
  }
  if (command === '$claude-acp') {
    const entry = findPackageFile('@agentclientprotocol/claude-agent-acp', 'dist/index.js');
    if (!entry) throw new Error('Claude ACP 어댑터(@agentclientprotocol/claude-agent-acp)를 찾지 못했어요. npm install을 확인해 주세요.');
    const rt = nodeRuntime();
    return { file: rt.file, args: [entry, ...expandedArgs], env: cleanEnv({ ...rt.env, ...extraEnv }), shell: false };
  }
  if (command === '$gemini-cli') {
    const entry = findPackageFile('@google/gemini-cli', 'bundle/gemini.js');
    if (!entry) throw new Error('Gemini CLI(@google/gemini-cli)를 찾지 못했어요. npm install을 확인해 주세요.');
    const rt = nodeRuntime();
    return { file: rt.file, args: [entry, ...expandedArgs], env: cleanEnv({ ...rt.env, ...extraEnv }), shell: false };
  }
  const expanded = expandVars(command);
  // agy's installer puts it in %LOCALAPPDATA%\agy\bin; one installed some other way is found on PATH.
  const found = which(expanded) ?? (isAgy(expanded) ? which('agy') : undefined) ?? expanded;
  const lower = found.toLowerCase();
  const needsShell = process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'));
  if (needsShell) {
    // Node refuses to spawn .cmd without a shell; quote everything for cmd.exe.
    const q = (s: string) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    return { file: q(found), args: expandedArgs.map(q), env: cleanEnv(extraEnv), shell: true, plain: { file: found, args: expandedArgs } };
  }
  return { file: found, args: expandedArgs, env: cleanEnv(extraEnv), shell: false };
}

export function spawnResolved(rc: ResolvedCommand, cwd: string) {
  const opts: SpawnOptions = { cwd, env: rc.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: rc.shell };
  return spawn(rc.file, rc.args, opts);
}

export function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
      }
      resolve();
    }
  });
}

/** `killed`: stopped at the time limit (its exit code then says nothing). */
export function run(file: string, args: string[], cwd: string, timeoutMs = 60000): Promise<{ code: number; stdout: string; stderr: string; killed?: boolean }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err: any, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? (err?.message ?? '')),
        ...(err?.killed ? { killed: true } : {}),
      });
    });
  });
}
