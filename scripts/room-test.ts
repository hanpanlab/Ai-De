// Room logic with scripted fake agents (no AI calls): turn checkpoints, restore, automatic review, ask_agent rules,
// plus restore's safety rules (.gitignore changes, junctions) and task merges.
// Usage: npx tsx scripts/room-test.ts   (needs git on PATH)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Checkpoints } from '../src/core/checkpoints';
import * as G from '../src/core/git';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { Room } from '../src/core/room';
import type { AgentDriver, AgentProfile, ChatMessage, DriverEvents, Role, RoomSettings } from '../src/core/types';

type Script = (prompt: string, role: Role, turn: number) => Promise<string> | string;

class FakeDriver implements AgentDriver {
  private busy = false;
  private role: Role = 'advisor';
  private turn = 0;
  prompts: string[] = [];
  constructor(
    readonly profile: AgentProfile,
    readonly cwd: string,
    private script: Script,
  ) {}
  async start() {}
  async setRole(r: Role) {
    this.role = r;
  }
  async prompt(text: string, ev: DriverEvents) {
    this.busy = true;
    this.prompts.push(text);
    try {
      ev.onText(await this.script(text, this.role, ++this.turn));
      return { stopReason: 'end_turn' };
    } finally {
      this.busy = false;
    }
  }
  async cancel() {}
  async dispose() {}
  isBusy() {
    return this.busy;
  }
}

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const base = path.join(os.tmpdir(), 'agentide-room-test');
rmSync(base, { recursive: true, force: true });

const profiles: AgentProfile[] = [
  { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'a', name: 'A', enabled: true },
  { ...DEFAULT_PROFILES.find((p) => p.id === 'gemini')!, id: 'b', name: 'B', enabled: true },
];

async function makeRoom(name: string, settings: Partial<RoomSettings>, scripts: Record<string, Script>) {
  const dir = path.join(base, name, 'proj');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.ts'), 'export const x = 1;\r\n');
  const drivers: Record<string, FakeDriver> = {};
  let idle!: () => void;
  let wait = new Promise<void>((r) => (idle = r));
  let sawTurn = false;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings,
    worktreeRoot: path.join(base, name, 'wt'),
    checkpoints: new Checkpoints(dir, path.join(base, name, 'cp.git')),
    canAsk: () => true,
    createDriver: (profile, cwd) => (drivers[profile.id] = new FakeDriver(profile, cwd, scripts[profile.id] ?? (() => '(없음)'))),
    onEvent: (ev) => {
      if (ev.type !== 'status') return;
      if (ev.activeAgentId) sawTurn = true;
      if (sawTurn && !ev.activeAgentId && !ev.queue.length && !ev.asking) {
        sawTurn = false;
        idle();
      }
    },
  });
  await room.init();
  const post = async (text: string) => {
    wait = new Promise<void>((r) => (idle = r));
    room.postUser(text);
    await wait;
  };
  const agentMsgs = () => room.snapshot().messages.filter((m) => m.author !== 'user' && m.author !== 'system');
  return { room, dir, drivers, post, agentMsgs };
}

const fmt = (ms: ChatMessage[]) => ms.map((m) => `${m.author}${m.review ? '(review)' : ''}${m.askedBy ? `(ask:${m.askedBy})` : ''}`).join(' → ');

// 1. A changes a file, B reviews and sends it back, A answers "@b" without changing files: no further exchange.
{
  const t = await makeRoom('review', { mode: 'lead', leaderId: 'a', autoReview: true, reviewerId: 'b', maxHops: 8 }, {
    a: (p, _r, n) => {
      if (n === 1) {
        writeFileSync(path.join(path.join(base, 'review', 'proj'), 'div.ts'), 'export const div = (a: number, b: number) => a / b;\n');
        return 'div.ts를 만들었어.';
      }
      return '@b 맞아. 근데 사용자 확인 없이 동작을 바꾸진 않을게.';
    },
    b: (p) => (p.includes('[자동 리뷰 요청]') && p.includes('div.ts') ? '@a 0으로 나누기 처리가 없어.' : '알겠어.'),
  });
  await t.post('div 함수 만들어 줘');
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(review) → a', 'review sent back once, reply to reviewer starts no exchange', fmt(ms));
  const user = t.room.snapshot().messages.find((m) => m.author === 'user')!;
  check(!!user.checkpoint, 'user message has a checkpoint');
  const first = ms[0];
  check(first.files?.changes.map((c) => `${c.status} ${c.path}`).join(',') === 'A div.ts', 'author turn lists its files', JSON.stringify(first.files?.changes));
  check(!ms[1].files && !ms[2].files, 'turns that changed nothing have no file list');
  check(t.drivers.b.prompts[0].includes('+export const div'), 'review prompt carries the diff');

  // Restore to before the message, then undo the restore.
  const r = await t.room.checkpointRestore(user.checkpoint!);
  check(r.total === 1 && !existsSync(path.join(t.dir, 'div.ts')), 'restore removes the file the turn added');
  check(readFileSync(path.join(t.dir, 'main.ts'), 'utf8') === 'export const x = 1;\r\n', 'untouched CRLF file stays byte-exact');
  const sys = t.room.snapshot().messages.at(-1)!;
  check(sys.author === 'system' && !!sys.share && !!sys.undo, 'restore notice is shared with agents and can be undone');
  await t.room.checkpointRestore(sys.undo!);
  check(existsSync(path.join(t.dir, 'div.ts')), 'undoing the restore brings the file back');
  await t.room.dispose();
}

// 2. A fix gets re-reviewed; reviews per user message are limited.
{
  let fixes = 0;
  const t = await makeRoom('loop', { mode: 'lead', leaderId: 'a', autoReview: true, reviewerId: 'b', maxHops: 12 }, {
    a: () => {
      writeFileSync(path.join(base, 'loop', 'proj', 'f.ts'), `export const v = ${++fixes};\n`);
      return fixes === 1 ? '만들었어.' : '@b 고쳤어.';
    },
    b: () => '@a 아직 문제가 있어.',
  });
  await t.post('f.ts 만들어');
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(review) → a → b(review) → a', 'each fix is re-reviewed, at most 2 reviews per message', fmt(ms));
  await t.room.dispose();
}

// 3. ask_agent: only the active agent asks; the answer is returned and shown; the caller doesn't see it again.
{
  let answer = '';
  let notActive = '';
  let self = '';
  const ctx: { room?: Room } = {};
  const t = await makeRoom('ask', { mode: 'lead', leaderId: 'a', maxHops: 8 }, {
    a: async (_p, _r, n) => {
      if (n === 1) {
        answer = await ctx.room!.askAgent('a', 'b', '2+3은?');
        self = await ctx.room!.askAgent('a', 'a', '나?').catch((e) => e.message);
        return `B가 ${answer}라고 했어.`;
      }
      return '다음 턴';
    },
    b: async (p, role) => {
      notActive = await ctx.room!.askAgent('b', 'a', '되묻기').catch((e) => e.message);
      return role === 'advisor' && p.includes('[질문]') && p.includes('2+3은?') ? '5' : `잘못된 프롬프트(${role})`;
    },
  });
  ctx.room = t.room;
  await t.post('B에게 물어봐');
  check(answer === '5', 'askAgent returns the answer', answer);
  check(/차례인 에이전트만/.test(notActive), 'the asked agent cannot ask back', notActive);
  check(/없거나 꺼져/.test(self), 'an agent cannot ask itself', self);
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(ask:a)', 'answer shows in the room as a reply to the question', fmt(ms));
  await t.post('@a 계속해');
  check(!t.drivers.a.prompts[1].includes('[@a의 질문'), "the caller doesn't get the answer again in its next turn");
  await t.post('@b 안녕');
  const last = t.drivers.b.prompts.at(-1)!;
  check(last.includes('[대화방 새 메시지]') && last.includes('B에게 물어봐'), "answering a question doesn't use up the asked agent's unread messages");
  await t.room.dispose();
}

const read = (f: string) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');

// 4. A turn drops lines from .gitignore: undo must not delete the files those lines hid (.env existed before the turn).
{
  const dir = path.join(base, 'ignore', 'proj');
  mkdirSync(path.join(dir, 'secrets'), { recursive: true });
  writeFileSync(path.join(dir, '.gitignore'), '.env\nsecrets/\n');
  writeFileSync(path.join(dir, '.env'), 'KEY=1\n');
  writeFileSync(path.join(dir, 'secrets', 'key.pem'), 'pem\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v1\n');
  const cp = new Checkpoints(dir, path.join(base, 'ignore', 'cp.git'));
  const before = (await cp.snapshot('before'))!;
  writeFileSync(path.join(dir, '.gitignore'), '# 정리함\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v2\n');
  writeFileSync(path.join(dir, 'new.ts'), 'new\n');
  const after = (await cp.snapshot('after'))!;
  const turn = await cp.changes(before, after);
  check(turn.some((c) => c.path === '.env' && c.status === 'A'), 'setup: the un-ignored .env shows up as added', JSON.stringify(turn));
  const p = await cp.preview(before);
  const kept = p.kept.map((k) => `${k.why} ${k.path}`).sort().join(',');
  check(kept === 'ignored .env,ignored secrets/key.pem', 'preview keeps files the restored .gitignore ignores', kept);
  check(!p.changes.some((c) => c.path === '.env'), 'preview does not list them as deleted');
  const r = await cp.restore(before);
  check(existsSync(path.join(dir, '.env')) && existsSync(path.join(dir, 'secrets', 'key.pem')), 'restore leaves .env and secrets/key.pem on disk');
  check(!existsSync(path.join(dir, 'new.ts')), 'restore still deletes a file the turn created');
  check(read(path.join(dir, 'main.ts')) === 'v1\n' && read(path.join(dir, '.gitignore')) === '.env\nsecrets/\n', 'restore puts edited files and .gitignore back');
  check(!r.errors.length, 'restore reports no errors', r.errors.join('; '));
}

// 5. A junction to a folder outside the project: its files are not saved, and a restore never writes through it.
{
  const root = path.join(base, 'junction');
  const dir = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  mkdirSync(dir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'precious.txt'), 'outside v1\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v1\n');
  symlinkSync(outside, path.join(dir, 'link'), 'junction');
  const cp = new Checkpoints(dir, path.join(root, 'cp.git'));
  const s1 = (await cp.snapshot('s1'))!;
  writeFileSync(path.join(outside, 'precious.txt'), 'outside v2\n');
  writeFileSync(path.join(outside, 'new-outside.txt'), 'n\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v2\n');
  const s2 = (await cp.snapshot('s2'))!;
  const ch = (await cp.changes(s1, s2)).map((c) => c.path).join(',');
  check(ch === 'main.ts', 'files under a junction are not saved', ch);
  await cp.restore(s1);
  check(read(path.join(outside, 'precious.txt')) === 'outside v2\n' && existsSync(path.join(outside, 'new-outside.txt')), 'restore leaves files outside the project alone');
  check(read(path.join(dir, 'main.ts')) === 'v1\n', 'restore still puts project files back');

  // A checkpoint saved while "link" was a real folder (or by an older version that followed junctions).
  const dir2 = path.join(root, 'proj2');
  mkdirSync(path.join(dir2, 'link'), { recursive: true });
  writeFileSync(path.join(dir2, 'link', 'precious.txt'), 'inside v1\n');
  const cp2 = new Checkpoints(dir2, path.join(root, 'cp2.git'));
  const old = (await cp2.snapshot('old'))!;
  rmSync(path.join(dir2, 'link'), { recursive: true });
  symlinkSync(outside, path.join(dir2, 'link'), 'junction');
  const p = await cp2.preview(old);
  check(p.kept.some((k) => k.why === 'link' && k.path === 'link/precious.txt') && !p.changes.length, 'preview of an old checkpoint keeps paths under the junction', JSON.stringify(p));
  await cp2.restore(old);
  check(read(path.join(outside, 'precious.txt')) === 'outside v2\n', 'restoring an old checkpoint does not write through the junction');
}

// 6. Task merge: a merge the user has under way is left alone; a task merge that conflicts is taken back.
{
  const repo = path.join(base, 'merge', 'repo');
  mkdirSync(repo, { recursive: true });
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: 'pipe' });
  const a = path.join(repo, 'a.txt');
  g('init', '-q', '-b', 'main');
  writeFileSync(a, 'base\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  writeFileSync(a, 'feature\n');
  g('commit', '-qam', 'feature');
  g('checkout', '-qb', 'task', 'main');
  writeFileSync(a, 'task\n');
  g('commit', '-qam', 'task');
  g('checkout', '-q', 'main');
  writeFileSync(a, 'main\n');
  g('commit', '-qam', 'main');
  try {
    g('merge', 'feature');
  } catch {
    /* conflict, as intended */
  }
  writeFileSync(a, 'HAND-RESOLVED\n');
  const mergeHead = path.join(repo, '.git', 'MERGE_HEAD');
  const r1 = await G.mergeBranch(repo, 'task', 'merge task');
  check(!r1.ok && !r1.aborted && existsSync(mergeHead) && read(a) === 'HAND-RESOLVED\n', "the user's merge in progress is left alone", r1.output);
  g('merge', '--abort');
  const r2 = await G.mergeBranch(repo, 'task', 'merge task');
  check(!r2.ok && r2.aborted && !existsSync(mergeHead) && read(a) === 'main\n', 'a conflicting task merge is aborted, leaving the project as it was', r2.output.slice(0, 200));
}

rmSync(base, { recursive: true, force: true });
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
