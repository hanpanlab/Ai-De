// Room logic with scripted fake agents (no AI calls): turn checkpoints, restore, automatic review, ask_agent rules.
// Usage: npx tsx scripts/room-test.ts   (needs git on PATH)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Checkpoints } from '../src/core/checkpoints';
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

rmSync(base, { recursive: true, force: true });
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
