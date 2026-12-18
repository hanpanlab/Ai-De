// Tools for API-connected agents (they have no built-in tools). Paths are confined to the working folder.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { killTree } from './proc';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: 'read' | 'search' | 'edit' | 'execute';
}

export interface ToolCtx {
  cwd: string;
  canWrite: boolean;
  /** Ask the room for permission; resolves true when allowed. */
  ask(kind: 'edit' | 'execute', title: string, detail: string): Promise<boolean>;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

const obj = (props: Record<string, unknown>, required: string[]) => ({ type: 'object', properties: props, required, additionalProperties: false });

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'list_files',
    kind: 'read',
    description: 'List files and folders under a path in the working folder (folders end with /). Skips .git and node_modules.',
    parameters: obj({ path: { type: 'string', description: 'Relative path, default "."' }, depth: { type: 'integer', description: '1-4, default 2' } }, []),
  },
  {
    name: 'read_file',
    kind: 'read',
    description: 'Read a text file with line numbers.',
    parameters: obj(
      { path: { type: 'string' }, offset: { type: 'integer', description: 'First line (1-based)' }, limit: { type: 'integer', description: 'Max lines, default 400' } },
      ['path'],
    ),
  },
  {
    name: 'search_text',
    kind: 'search',
    description: 'Search file contents with a regular expression. Returns file:line: text matches.',
    parameters: obj({ pattern: { type: 'string' }, path: { type: 'string', description: 'Relative folder, default "."' } }, ['pattern']),
  },
  {
    name: 'write_file',
    kind: 'edit',
    description: 'Create or overwrite a text file. Needs edit permission.',
    parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  },
  {
    name: 'edit_file',
    kind: 'edit',
    description: 'Replace one exact occurrence of old_text with new_text in a file. Needs edit permission.',
    parameters: obj({ path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, ['path', 'old_text', 'new_text']),
  },
  {
    name: 'run_command',
    kind: 'execute',
    description: 'Run a PowerShell command in the working folder and return its output. Needs permission.',
    parameters: obj({ command: { type: 'string' }, timeout_sec: { type: 'integer', description: 'Default 120, max 600' } }, ['command']),
  },
];

const SKIP = new Set(['.git', 'node_modules']);

function safePath(cwd: string, p: unknown): string {
  const rel = typeof p === 'string' && p.trim() ? p.trim() : '.';
  const abs = path.resolve(cwd, rel);
  const r = path.relative(cwd, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`작업 폴더 밖 경로는 쓸 수 없어: ${rel}`);
  return abs;
}

/** A name Windows opens as .git: any case, trailing dots/spaces dropped, an NTFS stream suffix (".git::$INDEX_ALLOCATION"). */
function isGitName(seg: string): boolean {
  return seg.split(':')[0].replace(/[. ]+$/, '').toLowerCase() === '.git';
}

/**
 * Where a write really lands, for write_file/edit_file. Writes into .git (hooks, config) would run code on the next git
 * command, and edits are auto-approved, so they are refused. The nearest existing folder is resolved on disk, which also
 * catches 8.3 short names (GIT~1) and links that point outside the working folder.
 */
async function writablePath(cwd: string, p: unknown): Promise<string> {
  const abs = safePath(cwd, p);
  const rel = path.relative(cwd, abs);
  if (rel.split(/[\\/]+/).some(isGitName)) throw new Error('.git 폴더 안은 쓸 수 없어');
  let base = abs;
  const rest: string[] = [];
  while (!(await fs.stat(base).then(() => true, () => false))) {
    const up = path.dirname(base);
    if (up === base) break;
    rest.unshift(path.basename(base));
    base = up;
  }
  const realCwd = await fs.realpath(cwd).catch(() => cwd);
  const real = path.join(await fs.realpath(base).catch(() => base), ...rest);
  const r = path.relative(realCwd, real);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`작업 폴더 밖으로 이어진 경로라 쓸 수 없어: ${String(p)}`);
  if (r.split(/[\\/]+/).some(isGitName)) throw new Error('.git 폴더 안은 쓸 수 없어');
  return abs;
}

async function walk(dir: string, depth: number, out: string[], base: string, limit: number): Promise<void> {
  if (out.length >= limit) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) return;
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full).replace(/\\/g, '/');
    if (e.isDirectory()) {
      out.push(rel + '/');
      if (depth > 1) await walk(full, depth - 1, out, base, limit);
    } else out.push(rel);
  }
}

async function* files(dir: string): AsyncGenerator<string> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(full);
    else yield full;
  }
}

function runPowerShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], { cwd, windowsHide: true });
    let out = '';
    const add = (d: Buffer) => {
      out += d.toString('utf8');
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const stop = () => void killTree(child.pid);
    const timer = setTimeout(() => {
      out += `\n[${Math.round(timeoutMs / 1000)}초 시간 초과로 종료]`;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const text = out.length > 20_000 ? '…(앞부분 생략)\n' + out.slice(-20_000) : out;
      resolve({ ok: code === 0, output: `${text.trim()}\n[종료 코드 ${code}]` });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, output: `실행 실패: ${e.message}` });
    });
  });
}

export function describeCall(name: string, args: any): string {
  switch (name) {
    case 'list_files':
      return `목록 ${args?.path ?? '.'}`;
    case 'read_file':
      return `읽기 ${args?.path ?? ''}`;
    case 'search_text':
      return `검색 /${args?.pattern ?? ''}/`;
    case 'write_file':
      return `쓰기 ${args?.path ?? ''}`;
    case 'edit_file':
      return `수정 ${args?.path ?? ''}`;
    case 'run_command':
      return `실행 ${String(args?.command ?? '').slice(0, 80)}`;
    default:
      return name;
  }
}

export async function runTool(name: string, args: any, ctx: ToolCtx): Promise<ToolResult> {
  const def = TOOL_DEFS.find((d) => d.name === name);
  if (!def) return { ok: false, output: `알 수 없는 도구: ${name}` };
  try {
    if ((def.kind === 'edit' || def.kind === 'execute') && !ctx.canWrite) {
      return { ok: false, output: '거부됨: 지금 역할(자문)에서는 파일 수정과 명령 실행을 할 수 없어. 의견만 내 줘.' };
    }
    switch (name) {
      case 'list_files': {
        const dir = safePath(ctx.cwd, args?.path);
        const depth = Math.min(4, Math.max(1, Number(args?.depth) || 2));
        const out: string[] = [];
        await walk(dir, depth, out, dir, 400);
        return { ok: true, output: out.join('\n') + (out.length >= 400 ? '\n…(400개에서 자름)' : '') || '(비어 있음)' };
      }
      case 'read_file': {
        const file = safePath(ctx.cwd, args?.path);
        const text = await fs.readFile(file, 'utf8');
        const lines = text.split(/\r?\n/);
        const start = Math.max(1, Number(args?.offset) || 1);
        const limit = Math.min(2000, Math.max(1, Number(args?.limit) || 400));
        const slice = lines.slice(start - 1, start - 1 + limit).map((l, i) => `${start + i}\t${l}`);
        let out = slice.join('\n');
        if (out.length > 100_000) out = out.slice(0, 100_000) + '\n…(100KB에서 자름)';
        if (start - 1 + limit < lines.length) out += `\n…(전체 ${lines.length}줄 중 ${start}-${start - 1 + limit}줄)`;
        return { ok: true, output: out };
      }
      case 'search_text': {
        const dir = safePath(ctx.cwd, args?.path);
        const re = new RegExp(String(args?.pattern ?? ''), 'i');
        const hits: string[] = [];
        for await (const f of files(dir)) {
          if (hits.length >= 100) break;
          const st = await fs.stat(f).catch(() => undefined);
          if (!st || st.size > 1_000_000) continue;
          const buf = await fs.readFile(f).catch(() => undefined);
          if (!buf || buf.subarray(0, 8000).includes(0)) continue;
          const lines = buf.toString('utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < 100; i++) {
            if (re.test(lines[i])) hits.push(`${path.relative(ctx.cwd, f).replace(/\\/g, '/')}:${i + 1}: ${lines[i].slice(0, 300)}`);
          }
        }
        return { ok: true, output: hits.join('\n') || '(일치 없음)' };
      }
      case 'write_file': {
        const file = await writablePath(ctx.cwd, args?.path);
        const content = String(args?.content ?? '');
        if (!(await ctx.ask('edit', `쓰기 ${path.relative(ctx.cwd, file)}`, content.slice(0, 4000)))) return { ok: false, output: '사용자가 거부했어' };
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content, 'utf8');
        return { ok: true, output: `썼어: ${path.relative(ctx.cwd, file)} (${content.length}자)` };
      }
      case 'edit_file': {
        const file = await writablePath(ctx.cwd, args?.path);
        const oldText = String(args?.old_text ?? '');
        const newText = String(args?.new_text ?? '');
        const text = await fs.readFile(file, 'utf8');
        const count = oldText ? text.split(oldText).length - 1 : 0;
        if (count !== 1) return { ok: false, output: `old_text가 정확히 한 번 나와야 해 (지금 ${count}번)` };
        if (!(await ctx.ask('edit', `수정 ${path.relative(ctx.cwd, file)}`, `- ${oldText.slice(0, 1500)}\n+ ${newText.slice(0, 1500)}`))) return { ok: false, output: '사용자가 거부했어' };
        await fs.writeFile(file, text.replace(oldText, () => newText), 'utf8');
        return { ok: true, output: `수정했어: ${path.relative(ctx.cwd, file)}` };
      }
      case 'run_command': {
        const command = String(args?.command ?? '');
        if (!command.trim()) return { ok: false, output: '명령이 비어 있어' };
        if (!(await ctx.ask('execute', command.slice(0, 200), command))) return { ok: false, output: '사용자가 거부했어' };
        const timeout = Math.min(600, Math.max(5, Number(args?.timeout_sec) || 120)) * 1000;
        return await runPowerShell(command, ctx.cwd, timeout, ctx.signal);
      }
    }
    return { ok: false, output: '구현되지 않은 도구' };
  } catch (e: any) {
    return { ok: false, output: `오류: ${e?.message ?? e}` };
  }
}
