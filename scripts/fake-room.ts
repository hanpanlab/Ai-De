// A room with scripted fake agents (no AI calls), for room-test.ts and job-test.ts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Checkpoints } from '../src/core/checkpoints';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { Room } from '../src/core/room';
import { NotSentError, type AgentDriver, type AgentProfile, type ChatMessage, type DriverEvents, type Role, type RoomEvent, type RoomSettings, type TaskInfo } from '../src/core/types';

/** ctx.stop resolves when the room cancels the prompt; a script may ignore it, like an agent that keeps going. */
export type Script = (prompt: string, role: Role, turn: number, ctx: { stop: Promise<void>; cwd: string; ev: DriverEvents }) => Promise<string> | string;

export class FakeDriver implements AgentDriver {
  private busy = false;
  private role: Role = 'advisor';
  private turn = 0;
  private onCancel?: () => void;
  prompts: string[] = [];
  roles: Role[] = [];
  disposed = false;
  /** Bump to act as if the agent's session started over (crash, kill). */
  key = 1;
  /** start() waits for this (a slow cold start). */
  startGate?: Promise<void>;
  /** The next prompt is refused before it reaches the agent (e.g. the advisor mode could not be set). */
  refuseNext?: string;
  missingModel?: string;
  constructor(
    readonly profile: AgentProfile,
    readonly cwd: string,
    private script: Script,
  ) {}
  async start() {
    await this.startGate;
  }
  async setRole(r: Role) {
    this.role = r;
  }
  sessionKey() {
    return String(this.key);
  }
  async prompt(text: string, ev: DriverEvents) {
    if (this.busy) throw new Error('two prompts at once on one session');
    if (this.refuseNext) {
      const why = this.refuseNext;
      this.refuseNext = undefined;
      throw new NotSentError(why);
    }
    this.busy = true;
    this.prompts.push(text);
    this.roles.push(this.role);
    const stop = new Promise<void>((r) => (this.onCancel = r));
    try {
      ev.onText(await this.script(text, this.role, ++this.turn, { stop, cwd: this.cwd, ev }));
      return { stopReason: 'end_turn' };
    } finally {
      this.busy = false;
      this.onCancel = undefined;
    }
  }
  async cancel() {
    this.onCancel?.();
  }
  async dispose() {
    this.disposed = true;
  }
  isBusy() {
    return this.busy;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(cond: () => boolean, what: string, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
/** The task's own text in a worker prompt. The prompt also lists other tasks' titles ([같은 프로젝트의 다른 작업]), so a
 * script that matches the whole prompt can hit another task's title. */
export const own = (p: string): string => /\[작업 #\w+\] \(요청: .*\)\n(.+)/.exec(p)?.[1] ?? p;
export function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

let failures = 0;
export const failed = (): number => failures;
export function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// "2/3" on the command line runs every third block from the second, so parts can run at once in processes of their own.
const [part, parts] = (process.argv[2] ?? '1/1').split('/').map(Number);
if (!(part >= 1 && part <= parts)) throw new Error('usage: <script> [part/parts]');
let block = 0;
export const mine = (): boolean => block++ % parts === part - 1;

export const base = path.join(os.tmpdir(), `ai-de-${path.basename(process.argv[1], '.ts')}${parts > 1 ? `-${part}` : ''}`);
rmSync(base, { recursive: true, force: true });

export const profiles: AgentProfile[] = [
  { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'a', name: 'A', enabled: true },
  { ...DEFAULT_PROFILES.find((p) => p.id === 'gemini')!, id: 'b', name: 'B', enabled: true },
];

export interface RoomExtras {
  git?: boolean;
  onDriver?: (d: FakeDriver) => void;
  persist?: () => void;
  onEvent?: (ev: RoomEvent) => void;
  release?: (dir: string) => Promise<void>;
  now?: () => number;
  profiles?: AgentProfile[];
  risky?: (files: string[]) => string[];
  /** Opens the same project again, as after a restart. */
  from?: { messages: ChatMessage[]; tasks: TaskInfo[] };
  /** Its session's id and name, and another open session of the same project (the same `name`). */
  session?: string;
  beside?: Room;
  open?: () => boolean;
}

export const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: 'pipe' });

export async function makeRoom(name: string, settings: Partial<RoomSettings>, scripts: Record<string, Script>, extras: RoomExtras = {}) {
  const dir = path.join(base, name, 'proj');
  mkdirSync(dir, { recursive: true });
  if (!extras.from && !extras.beside) writeFileSync(path.join(dir, 'main.ts'), 'export const x = 1;\r\n');
  if (extras.git && !extras.from) {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
  }
  const drivers: Record<string, FakeDriver> = {};
  const all: FakeDriver[] = [];
  let idle!: () => void;
  let wait = new Promise<void>((r) => (idle = r));
  let sawTurn = false;
  const room = new Room({
    projectDir: dir,
    profiles: extras.profiles ?? profiles,
    settings,
    ...extras.from,
    sessionId: extras.session,
    title: () => extras.session ?? '',
    folder: extras.beside?.folder,
    open: extras.open,
    risky: extras.risky,
    worktreeRoot: path.join(base, name, 'wt'),
    checkpoints: extras.beside ? (extras.beside as any).opts.checkpoints : new Checkpoints(dir, path.join(base, name, 'cp.git')),
    canAsk: () => true,
    createDriver: (profile, cwd) => {
      const d = new FakeDriver(profile, cwd, scripts[profile.id] ?? (() => '(없음)'));
      all.push(d);
      if (cwd === dir) drivers[profile.id] = d;
      extras.onDriver?.(d);
      return d;
    },
    persist: extras.persist,
    releaseFolder: extras.release,
    now: extras.now,
    onEvent: (ev) => {
      extras.onEvent?.(ev);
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
  const systemMsgs = () => room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  /** Waits until no turn runs or waits (for tests that drive the room by hand). */
  const settled = async () => {
    const quiet = () => {
      const s = room.snapshot();
      return !s.activeAgentId && !s.queue.length && !s.asking;
    };
    for (let ok = 0; ok < 3; ok = quiet() ? ok + 1 : 0) await sleep(30);
  };
  return { room, dir, drivers, all, post, agentMsgs, systemMsgs, settled };
}

export const fmt = (ms: ChatMessage[]) => ms.map((m) => `${m.author}${m.review ? '(review)' : ''}${m.askedBy ? `(ask:${m.askedBy})` : ''}`).join(' → ');
