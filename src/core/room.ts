// The Room: shared transcript, routing between agents, roles, permissions and worktree tasks.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises as fsp, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Checkpoints } from './checkpoints';
import { onlyReads, readCommand, type CommandReading } from './command';
import * as G from './git';
import { offerCheck } from './checkoffer';
import { cleanHooks, copyIntoTask, EMPTY_HOOKS, failText, runHook, type HookResult } from './hooks';
import { ProjectFolder, type FolderSession } from './folder';
import { asksLineEnds, saysLineEnds } from './lineends';
import { callAt, callsIn, type Call } from './mention';
import { againBrief, decides, jobLive, Jobs, leaderRules, liveNote, partText, planFromLines, readPlan, REDO_LIMITS, SAME_AI, wholeBrief, wholeText, workBrief, type JobHost, type Plan } from './jobs';
import { canRetry } from './now';
import { newFolder, notMade, workBegins, workEnds } from './ignored';
import { realInside, within } from './paths';
import { directives, emojiOf, MAX_GIVEN, MAX_REACTIONS, withAsk } from './reactions';
import { MAX_INPUT } from './tooldetail';
import { agentBy, alike, MAX_SAME, onlyReviews, twinId, withTwins, type Twin } from './twins';
import {
  castOf,
  DEFAULT_SETTINGS,
  listens,
  type AgentDriver,
  type AgentProfile,
  type Attachment,
  type ChatMessage,
  type CheckOffer,
  type DiffComment,
  type DriverEvents,
  type FileChange,
  type Job,
  type JobPart,
  type KeptFile,
  type PermissionAsk,
  type PermissionFact,
  type PermissionOption,
  type PermissionRequestInfo,
  type PromptImage,
  type ReplyTo,
  type Role,
  type RoomEvent,
  type RoomSettings,
  type RoomSnapshot,
  type TaskCheck,
  type TaskFollowUp,
  type PrStatus,
  type TaskInfo,
  type TaskSchedule,
  type TaskTodo,
  type TaskStage,
  type ToolDetail,
  type ToolEvent,
  type TurnStep,
  type ContextInfo,
  shortError,
  toldError,
} from './types';

/** Name of Ai-De's own MCP server (ask_agent, list_agents, plan_tasks) given to ACP agents. */
export const BRIDGE_SERVER = 'ai-de';

/** The app's own lasting yes (standing) among an agent's answers to a permission request. */
export const ALWAYS = 'ai-de:always';

/** Commands allowed until the agent's answer, or its task, ends; with a program's name after it, one the app doesn't know. */
const runKey = (agentId: string, taskId = ''): string => `${agentId}\0${taskId}\0run`;

/** The temporary folder, also by its long name (TEMP often has the short one, C:\Users\HONGGI~1). */
let temps: string[] | undefined;
function tempDirs(): string[] {
  if (temps) return temps;
  temps = [os.tmpdir()];
  try {
    temps.push(realpathSync.native(os.tmpdir()));
  } catch {
    /* the one name will do */
  }
  return temps;
}

/** What a request wants, after the agent's name. Commands say it more closely (readCommand). */
const WANTS: Record<string, string> = {
  edit: '파일을 고치려고 해요',
  delete: '파일을 지우려고 해요',
  move: '파일을 옮기려고 해요',
  read: '파일을 읽으려고 해요',
  search: '파일을 찾으려고 해요',
  fetch: '인터넷에 연결하려고 해요',
  switch_mode: '일하는 방식을 바꾸려고 해요',
};

/** A file in the folder, with no link leading out of it, and nothing on its way named with a dot (.git, .mcp.json …). */
function plainFile(root: string, file: string): boolean {
  // Also what a program may take for another place: ~/x, file:///x, C:x.
  if (file.length > 500 || /[\0-\x1f]|^~|^\w[\w+.-]+:|^\w:(?![\\/])/.test(file)) return false;
  const abs = path.resolve(root, file);
  try {
    // Neither the name asked for nor the file a link leads to.
    const rel = path.relative(realInside(root, root), realInside(root, abs));
    const asked = path.relative(root, abs);
    return within(root, abs) && !!rel && ![rel, asked.startsWith('..') ? '' : asked].some((r) => r.split(/[\\/]/).some((s) => s.startsWith('.')));
  } catch {
    return false;
  }
}

export interface RoomOptions {
  projectDir: string;
  profiles: AgentProfile[];
  settings?: Partial<RoomSettings>;
  messages?: ChatMessage[];
  tasks?: TaskInfo[];
  /** What it shares with the other open sessions of the same project; alone in it, it makes its own from `tasks`. */
  folder?: ProjectFolder;
  /** Its session's id, on the tasks that are its to run, and the session's name. */
  sessionId?: string;
  title?(): string;
  /** Whether it is the one the user has open: only that one follows the clock (schedules). Missing: yes. */
  open?(): boolean;
  worktreeRoot: string;
  createDriver(profile: AgentProfile, cwd: string, log: (line: string) => void, ctx?: { taskId?: string }): AgentDriver;
  onEvent(ev: RoomEvent): void;
  /** For the app's log: that something happened and how it went, never what was said. */
  note?(kind: string, text: string): void;
  persist?(data: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void;
  /** Lets go of a task folder about to be deleted (terminals the user opened in it). */
  releaseFolder?(dir: string): Promise<void>;
  /** The user's instructions for this agent (global, project, plugins, per-agent), already formatted. Empty when none. */
  instructions?(profile: AgentProfile): string;
  /** Snapshots of the project's files around each turn, for undo. */
  checkpoints?: Checkpoints;
  /** Whether this agent's sessions get the app's own tools (ask_agent, plan_tasks). */
  canAsk?(profile: AgentProfile): boolean;
  /** Those of these project files that may hold a secret (.env, a key): the app doesn't commit them by itself. */
  risky?(files: string[]): string[];
  /** The folders of these project files that lead somewhere else: a link or junction out of the project, a repository of its own. */
  leadsOut?(files: string[]): string[];
  /** Keeps the tool details of a finished message (they stay out of the message itself). */
  saveToolDetails?(msgId: string, details: Record<string, ToolDetail>): void;
  /** Keeps an image from a tool's result (base64) as a file; undefined when it isn't one to keep. */
  saveImage?(data: string): { id: string; mime: string } | undefined;
  /** Reads back details saved by saveToolDetails. */
  loadToolDetail?(msgId: string, toolId: string): ToolDetail | undefined;
  /** A driver's session is up (each turn): what it offers can be remembered. */
  onDriverStarted?(agentId: string, driver: AgentDriver): void;
  /** Where an attached image's file is. */
  attachmentPath?(id: string): string | undefined;
  /** The clock schedules go by (tests set it). */
  now?(): number;
}

/** Who asks for a task a schedule started: not a name an agent can have. */
const SCHEDULE_AUTHOR = '$schedule:';
/** A schedule whose time passed while the app was closed (or busy longer than this) waits for its next time. */
const SCHEDULE_GRACE_MS = 10 * 60000;

/** Today's start time of a schedule, when today is one of its days. */
function slotOf(s: TaskSchedule, now: number): number | undefined {
  const d = new Date(now);
  if (!s.days.includes(d.getDay())) return undefined;
  const [h, m] = s.time.split(':').map(Number);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
}

/**
 * Schedules as the window sent them, checked. One that is new, or whose time or days changed, waits for its next time
 * (made at 9:03 for 9:00, it doesn't start at once).
 */
function cleanSchedules(raw: unknown, old: TaskSchedule[], now: number): TaskSchedule[] {
  if (!Array.isArray(raw)) throw new Error('예약 목록이 아니에요');
  if (raw.length > 20) throw new Error('예약은 20개까지 만들 수 있어요');
  const out: TaskSchedule[] = [];
  for (const r of raw as any[]) {
    const description = typeof r?.description === 'string' ? r.description.trim().slice(0, 20000) : '';
    if (!description) throw new Error('예약할 작업 내용을 적어 주세요');
    const time = String(r?.time ?? '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`시각을 HH:MM으로 적어 주세요: ${time}`);
    const days = [...new Set((Array.isArray(r?.days) ? r.days : []).map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() as number[];
    if (!days.length) throw new Error('예약할 요일을 하나 이상 골라 주세요');
    const agentIds = [...new Set((Array.isArray(r?.agentIds) ? r.agentIds : []).map(String).filter(Boolean))].slice(0, 10) as string[];
    if (!agentIds.length) throw new Error('예약할 AI를 골라 주세요');
    const id = typeof r?.id === 'string' && /^[a-z0-9]{1,16}$/.test(r.id) && !out.some((x) => x.id === r.id) ? r.id : shortId();
    const before = old.find((x) => x.id === id);
    const same = before && before.time === time && before.days.join() === days.join();
    out.push({
      id,
      name: (typeof r?.name === 'string' ? r.name.trim() : '').slice(0, 60) || description.split(/\r?\n/)[0].slice(0, 60),
      time,
      days,
      agentIds,
      description,
      enabled: r?.enabled !== false,
      // Turned on again it waits for its next time, as a new one does.
      lastRun: same && (before.enabled || r?.enabled === false) ? before.lastRun : now,
    });
  }
  return out;
}

interface ReviewRequest {
  authorId: string;
  /** Main-room turn: checkpoints around the author's turn. */
  before?: string;
  after?: string;
  /** Finished parallel task: its branch diff. */
  taskId?: string;
}

interface QueueItem {
  agentId: string;
  /** The message that called it, the first of them when more came while it waited: that one is never left out as old. */
  about?: ChatMessage;
  /** What the user sent it while it waited: its turn answers that too. */
  more?: ChatMessage[];
  /** The user's message it all began with, when another agent or a review calls. */
  round?: ChatMessage;
  /** "user", an agent id, or "review" for automatic reviews (no advisor-return routing). */
  askedBy?: string;
  review?: ReviewRequest;
  /** The author's turn after a review sent it back: its @reviewer replies don't start a new exchange. */
  reviewedBy?: string;
  /** The user has decided that the leader does its plan alone: what it is told, and it can't split the work again. */
  note?: string;
  /** Its turn comes from a message to nobody in particular, not from its name. */
  open?: true;
}

const RECENT_CONTEXT = 20;
/** The most characters of new messages one prompt carries. What the user said last, and all after it, goes whole. */
const MAX_NEWS = 60_000;
/** Images one prompt carries at most (the newest), and their total size. */
const MAX_PROMPT_IMAGES = 8;
const MAX_PROMPT_IMAGE_BYTES = 20_000_000;
/** Tool details held in memory (the rest are on disk through saveToolDetails). */
const MAX_DETAILS = 3000;
const MAX_KEEP = 1000;
/** Characters of a message that a reply to it carries along. */
const MAX_QUOTE = 300;
/** Reactions kept for an agent until its next prompt. */
const MAX_REACT_NEWS = 20;
/** Files listed on a message; the count stays exact. */
const MAX_LISTED = 200;
/** Automatic reviews per user message (each fix gets re-reviewed, up to this many). */
const MAX_REVIEWS = 2;
/** Names that call every agent. */
const REVIEW_DIFF_MAX = 40_000;

/** The files a restore left alone, for the restore notice. */
function keptNote(kept: KeptFile[]): string {
  if (!kept.length) return '';
  const show = (why: KeptFile['why']) => {
    const list = kept.filter((k) => k.why === why).map((k) => k.path);
    return list.length ? list.slice(0, 6).join(', ') + (list.length > 6 ? ` 외 ${list.length - 6}개` : '') : '';
  };
  const ignored = show('ignored');
  const link = show('link');
  const locked = show('locked');
  const unsaved = show('unsaved');
  const unknown = show('unknown');
  return (
    `\n그대로 둔 파일 ${kept.length}개:` +
    (ignored ? ` ${ignored} (되돌린 .gitignore에 있어서)` : '') +
    (link ? ` ${link} (프로젝트 밖으로 이어진 링크 폴더라서)` : '') +
    (locked ? ` ${locked} (다른 프로그램이 쓰고 있어서 저장해 두지 못한 파일이라)` : '') +
    (unsaved ? ` ${unsaved} (20MB가 넘거나 .gitignore에 있어서 저장해 두지 못한 새 파일이라)` : '') +
    (unknown ? ` ${unknown} (한동안 저장하지 않은 파일이라 그때 있었는지 알 수 없어서)` : '')
  );
}

/** Programs that ask the app before each change in their default mode. Antigravity edits without a word in its, Codex in every one. */
const ASKING = new Set(['$claude', '$claude-app', '$grok', '$kimi', '$qwen']);
/** Whether an agent asks before it changes files when it leads: one that calls an API can't do otherwise. */
const asksFirst = (p: AgentProfile): boolean => p.driver === 'api' || (p.modes?.leader === 'default' && ASKING.has(p.command ?? ''));

/** One main-room turn. stop() marks it and wakes whatever the turn is waiting on. */
interface Turn {
  stopped: boolean;
  /** It began as the leader's: made an advisor meanwhile, the agent is one from then on. */
  leads?: boolean;
  /** The user wants it done without splitting. */
  alone?: boolean;
  /** What the leader handed in with plan_tasks; it counts once the turn has ended well. */
  plan?: Plan;
  /** The checkpoint from before its changes, and how many turns had changed files when it was made (ProjectFolder.edits). */
  before?: string | null;
  edits: number;
  /** The one from after them. */
  after?: string | null;
  /** The user's message it answers. */
  round?: ChatMessage;
  /** More of the user's messages that it answers, sent while it waited or began. */
  also?: ChatMessage[];
  /** The project's files are asked for, for this turn to change; false when it was stopped first. */
  files?: Promise<boolean>;
  /** It changed files while another session had them, and the user was told. */
  loose?: boolean;
  /** It has ended, and nothing it still waits for is to come. */
  over?: boolean;
  /** Resolves when the turn is stopped, or over; race slow steps against it. */
  wake: Promise<void>;
  stop(): void;
  end(): void;
}

/** An error's first part in one line: what follows may be a program's own output. */
const logLine = (e: any): string => String(e?.message ?? e).split(/\n\s*\n/)[0].replace(/\s+/g, ' ');

function newTurn(): Turn {
  let fire!: () => void;
  const wake = new Promise<void>((r) => (fire = r));
  const t: Turn = {
    stopped: false,
    edits: 0,
    wake,
    end: () => {
      t.over = true;
      fire();
    },
    stop: () => {
      t.stopped = true;
      fire();
    },
  };
  return t;
}

/** Waits for p, or less if the signal aborts first (p keeps running). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return Promise.race([p, new Promise<undefined>((r) => signal.addEventListener('abort', () => r(undefined), { once: true }))]);
}

/** Fields that change how an agent's process runs; editing others (note, color, instructions) keeps its session. */
function processKey(p: AgentProfile): string {
  return JSON.stringify({ ...p, note: undefined, color: undefined, instructions: undefined });
}

/** What takes another program, or another start of it: not the model. */
const programKey = (p: AgentProfile): string => processKey({ ...p, model: undefined, effort: undefined });

/** A check stopped before its command ran. */
const STOPPED: HookResult = { ok: false, code: null, output: '', timedOut: false, stopped: true, ms: 0 };
/** The code of an error: the project has another commit now than the one a merge was checked with. */
const MOVED = 'MOVED';
const STAGE_LABEL: Record<TaskStage, string> = { setup: '작업 준비', check: '병합 전 확인', merge: '병합', postMerge: '병합 후 명령', pr: 'PR 만들기', sync: '최신 반영' };

/** What stands above a plan's card when the leader said nothing itself. */
const PLAN_SAID = '이렇게 나눠서 할게요.';

const RESOLVE = '각 파일의 충돌 표시(<<<<<<<, =======, >>>>>>>)를 모두 없애고, 양쪽 변경이 다 살아 있게 고쳐. git merge --abort나 git commit은 하지 마. 커밋은 Ai-De가 해.';

/** The names of changes, at most eight; several in one ignored folder go by the folder's name. */
function namesOf(files: G.Uncommitted[]): string {
  const inside = new Map<string, number>();
  for (const x of files) if (x.folder) inside.set(x.folder, (inside.get(x.folder) ?? 0) + 1);
  const names = [...new Set(files.map((x) => (x.folder && inside.get(x.folder)! > 1 ? `${x.folder} (${inside.get(x.folder)}개)` : x.path)))];
  return names.slice(0, 8).join(', ') + (names.length > 8 ? ' …' : '');
}

/** A new file's name as it is the next time too: without the date, number or id in it. */
const nameAgain = (p: string): string => p.replace(/[0-9a-f]{8,}(-[0-9a-f]{4,})*|\d+/gi, '#');

function uncommittedText(t: TaskInfo, files: G.Uncommitted[], byCheck?: Set<string>): string {
  const edits = files.filter((x) => !x.ignored);
  const ignored = files.filter((x) => x.ignored);
  const move = '남기려면 작업 폴더 밖으로 옮겨 주세요.';
  if (!edits.length)
    return (
      `작업 #${t.id}의 작업 폴더에 .gitignore로 무시되는 파일이 ${ignored.length}개 있어요: ${namesOf(ignored)}\n` +
      `병합은 커밋된 내용만 가져가고 작업 폴더를 지우므로, 이 파일은 사라져요. ${move}`
    );
  return (
    `작업 #${t.id}의 작업 폴더에 커밋하지 않은 수정이 ${edits.length}개 있어요: ${namesOf(edits)}\n` +
    '병합은 커밋된 내용만 가져가고 작업 폴더를 지우므로, 이 수정은 사라져요. 남기려면 후속 지시로 마무리하게 하거나 작업 폴더에서 직접 커밋해 주세요.' +
    (edits.some((x) => byCheck?.has(x.path)) ? `\n확인 명령이 도는 동안 생긴 파일이에요: ${namesOf(edits.filter((x) => byCheck!.has(x.path)))}. 확인 명령이 만든 파일이면 그대로 병합해도 돼요. 다음부터는 묻지 않을게요.` : '') +
    (ignored.length ? `\n.gitignore로 무시되는 파일도 ${ignored.length}개 사라져요: ${namesOf(ignored)}. 이건 커밋되지 않으니, ${move}` : '')
  );
}

/** Whether the user has agreed to lose this one, as it is. An ignored one by its name alone: a server may write to its log all the time. */
const agreedTo = (known: G.Uncommitted[], x: G.Uncommitted): boolean => known.some((y) => y.path === x.path && (x.ignored || y.print === x.print));

/** Where a task's agent, commands and terminals work: the project's own folder in the task's copy of the repository. */
export const taskDir = (t: TaskInfo): string => (t.sub ? path.join(t.worktree, t.sub) : t.worktree);

/** Why an answer to another agent's question stopped early, or undefined. */
function answerCut(reason: string): string | undefined {
  switch (reason) {
    case 'max_tokens':
    case 'length':
      return '출력 한도에 닿았어';
    case 'max_steps':
    case 'max_turn_requests':
      return '한 번에 할 수 있는 단계를 다 썼어';
    case 'refusal':
    case 'content_filter':
      return '모델이 거절했어';
    case 'cancelled':
      return '중간에 멈췄어';
  }
  return undefined;
}

/** Why an agent's run ended before its work did, or undefined when it ended by itself. */
function cutShort(reason: string, so = '작업을 끝내지 못했어요.'): string | undefined {
  switch (reason) {
    case 'max_tokens':
    case 'length':
      return `답이 출력 한도에 닿아 잘려서 ${so}`;
    case 'max_steps':
    case 'max_turn_requests':
      return `한 번에 할 수 있는 단계를 다 써서 ${so}`;
    case 'refusal':
    case 'content_filter':
      return `모델이 요청을 거절해서 ${so}`;
    case 'cancelled':
      return `AI가 중간에 멈춰서 ${so}`;
  }
  return undefined;
}

/** The window asks the user about this one, and merges again with dropUncommitted when they agree. */
function uncommittedError(text: string): Error {
  return Object.assign(new Error(text), { code: 'UNCOMMITTED' });
}

/** In a task folder's private git folder: the files its setup made, as setup left them (see Room.keepOf). */
const KEEP_FILE = 'ai-de-keep.json';

/** The start of the names of the folders a commit alone is checked in, among the tasks' own (see Room.checkCommit). */
const CHECK_DIR = 'check-';

/** Comments on a diff as the window sent them, checked and cut to size. */
function cleanComments(raw: unknown): DiffComment[] {
  if (!Array.isArray(raw)) return [];
  const out: DiffComment[] = [];
  for (const c of raw.slice(0, 50)) {
    if (!c || typeof c !== 'object' || typeof c.path !== 'string' || typeof c.text !== 'string' || !c.text.trim()) continue;
    out.push({
      path: c.path.slice(0, 500),
      line: Number.isInteger(c.line) && c.line > 0 ? c.line : undefined,
      side: c.side === 'old' ? 'old' : 'new',
      code: typeof c.code === 'string' ? c.code.slice(0, 300) : undefined,
      text: c.text.trim().slice(0, 2000),
    });
  }
  return out;
}

/**
 * Adds a run to what a task took. Each run is a session of its own, so the cost an agent reports at its end (a session's
 * running total) is that run's; tokens are the turn's.
 */
function addSpent(t: TaskInfo, msg: ChatMessage): void {
  const s = (t.spent ??= { ms: 0 });
  s.ms += Math.max(0, (msg.doneTs ?? Date.now()) - msg.ts);
  const u = msg.usage;
  if (u?.cost && Number.isFinite(u.cost.amount)) {
    if (!s.cost || s.cost.currency === u.cost.currency) s.cost = { amount: (s.cost?.amount ?? 0) + u.cost.amount, currency: u.cost.currency };
    else s.otherCost = (s.otherCost ?? 0) + 1;
  }
  if (u?.input) s.input = (s.input ?? 0) + u.input;
  if (u?.output) s.output = (s.output ?? 0) + u.output;
}

/** The file names in `git diff --stat` output. */
function statFiles(stat?: string): string[] {
  return (stat ?? '')
    .split(/\r?\n/)
    .filter((l) => l.includes('|'))
    .map((l) => l.split('|')[0].trim())
    .filter(Boolean);
}

function firstLine(text: string, max = 80): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().slice(0, max);
}

function secs(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}초` : `${Math.round(ms / 60_000)}분`;
}

function taskEnded(t: TaskInfo): boolean {
  return t.status === 'cancelled' || t.status === 'discarded';
}

function shortId(): string {
  return randomUUID().slice(0, 8);
}

/** A code block on lines of its own, closed with the fence that opened it. */
const FENCED = /^[ \t]*(`{3,}|~{3,})[^`\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*$/gm;

/** The lines of a message that hand out tasks, as written, and the message without them. In a code block they are examples. */
function splitTaskLines(text: string): { lines: string[]; rest: string } {
  const plain = text.replace(/\r\n/g, '\n');
  // The same lines with the code blocks blanked: only for telling which ones count.
  const bare = plain.replace(FENCED, (block) => block.replace(/[^\n]/g, ' ')).split('\n');
  const lines: string[] = [];
  const rest: string[] = [];
  plain.split('\n').forEach((l, i) => (/^\s*\/task\s+@/i.test(bare[i]) ? lines : rest).push(l));
  return { lines, rest: rest.join('\n') };
}

/** An error at the end of an answer. */
function sayError(msg: ChatMessage, e: any): void {
  const told = toldError(e);
  msg.text = (msg.text ? msg.text + '\n\n' : '') + `오류: ${told.text}`;
  msg.detail = told.detail;
}

/** What a tool did: its command or its file. The title may be no more than the tool's name, and `command` is there only when `brief` cuts it. */
const didWhat = (t: ToolEvent, d?: ToolDetail): string => d?.command?.trim() || t.brief || t.title;

/** Claude Code's plan mode writes its plan to a file of its own (~/.claude/plans/name.md): nothing of the project changes. */
function isPlanFile(t: ToolEvent, cwd: string): boolean {
  const files = t.edits?.length ? t.edits.map((e) => e.path) : t.brief ? [t.brief] : [];
  return !!files.length && files.every((f) => /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i.test(f) && path.isAbsolute(f) && !within(cwd, f));
}

/** What a notice keeps folded, at most: it is saved with the conversation. */
const clip = (s: string): string => (s.length > 4000 ? `${s.slice(0, 4000)}…` : s);

/** Parts of a job that run at once. Each is a program of its own, and a review of one that is done runs beside them. */
const PARTS_AT_ONCE = 4;

function stripCode(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(FENCED, ' ').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export class Room implements FolderSession {
  readonly projectDir: string;
  readonly folder: ProjectFolder;
  /** The connected AIs, and this session's own: one more of some of them. */
  private profiles: AgentProfile[];
  /** The connected AIs. */
  private own: AgentProfile[];
  private settings: RoomSettings;
  private messages: ChatMessage[];
  /** The number of the newest message. */
  private lastN = 0;
  /** Reactions each agent hasn't heard of yet: the ones to its own messages, and the user's to anybody's. */
  /** Files an agent's last turn left with their line endings given back, which it doesn't know yet. */
  private endsNews = new Map<string, string[]>();
  private reactNews = new Map<string, { m: ChatMessage; by: string; emoji: string }[]>();
  // The project's, whichever of its sessions they came from (see ProjectFolder).
  private readonly tasks: ProjectFolder['tasks'];
  private readonly taskDrivers: ProjectFolder['taskDrivers'];
  private readonly taskHooks: ProjectFolder['taskHooks'];
  private readonly setupKeep: ProjectFolder['setupKeep'];
  private readonly taskRuns: ProjectFolder['taskRuns'];
  private readonly toldLost: ProjectFolder['toldLost'];
  private readonly cameInCheck: ProjectFolder['cameInCheck'];
  private readonly discarding: ProjectFolder['discarding'];
  private readonly mergeWaits: ProjectFolder['mergeWaits'];
  private readonly merging: ProjectFolder['merging'];
  private readonly drivers = new Map<string, AgentDriver>();
  /**
   * What this session is at that shows on none of its tasks yet, or no more: one asked for that is not in the list (git
   * is being asked, or an earlier run is still ending), a discard, a step in the order of merges.
   */
  private accepting = 0;
  /** Schedules whose tasks are being made. */
  private schedulesStarting = new Map<string, Promise<TaskInfo[]>>();
  private cursor = new Map<string, number>();
  private introduced = new Set<string>();
  /** How full each agent's context is in the session it has here; gone when that ends. */
  private context = new Map<string, ContextInfo>();
  /** Instructions each agent's session last received, to re-send them after an edit. */
  private insSeen = new Map<string, string>();
  /** Likewise what it was told of its role, which changes with the way of working and who takes part. */
  private roleSeen = new Map<string, string>();
  /** What the leader has split among agents. */
  readonly jobs: Jobs;
  /** Per agent: messages before this index were already answered before its current session started. */
  private historyEnd = new Map<string, number>();
  /** Per agent: the driver and session its introduction went to; a different one means the agent starts over. */
  private sessionMark = new Map<string, { driver: AgentDriver; key: string }>();
  private queue: QueueItem[] = [];
  private hopsLeft = 0;
  private pumping = false;
  /** The main-room turn under way; stop() marks it, so a later message can't revive what it would do next. */
  private turn?: Turn;
  private active?: string;
  private activeDriver?: AgentDriver;
  private permissions = new Map<string, { info: PermissionRequestInfo; resolve: (v: string | null) => void; keys?: string[] }>();
  private emitTimers = new Map<string, NodeJS.Timeout>();
  /** What windows already have of each streaming message, so the next update sends only what was added. */
  private sent = new Map<string, { text: number; thought: number; tools: string }>();
  private persistTimer?: NodeJS.Timeout;
  private gitRepo = false;
  /** Of an advisor's answer: the tools that did more than read, and the notice, one for all of them. */
  private warned = new WeakMap<ChatMessage, { tools: Set<string>; notice?: ChatMessage }>();
  private refused?: { notice: ChatMessage; by: string; times: number };
  /** What the user allowed for the rest of the conversation, task or answer (standing). */
  private allowed = new Set<string>();
  /** The user message that started the current round; gets the checkpoint taken before the first turn. */
  private roundUser?: ChatMessage;
  private reviewsLeft = 0;
  private asking?: { from: string; to: string };
  private askDriver?: AgentDriver;
  private askAbort?: AbortController;
  private askSettled?: Promise<void>;
  /** Tool input/output by message id, then tool id; pending ones are saved when the message ends. */
  private details = new Map<string, Map<string, ToolDetail>>();
  private unsavedDetails = new Set<string>();
  private cpNoted = false;
  private snapFailed = false;
  private lockedNoted = '';
  private disposed = false;
  /** An agent took part at some time since this room opened. */
  private hadAgents: boolean;
  private scheduleTimer?: NodeJS.Timeout;
  private schedulesRunning = false;
  /** The look at which files open tasks share: waiting to run, running, and whether to run again after it. */
  private overlapTimer?: NodeJS.Timeout;
  private overlapRun?: Promise<void>;
  private overlapAgain = false;
  /** The project commit the last look at overlaps saw: a commit made elsewhere (the 변경 tab, a terminal) means look again. */
  private overlapHead?: string;

  constructor(private opts: RoomOptions) {
    this.projectDir = opts.projectDir;
    this.settings = { ...DEFAULT_SETTINGS, ...(opts.settings ?? {}) };
    this.own = opts.profiles;
    this.profiles = withTwins(this.own, this.settings.twins);
    // A project opened for the first time: in group chat nobody edits until chosen, so a first request to change
    // something would get opinions only. The first agent edits. Without members named, every connected agent takes part.
    if (!opts.settings?.memberIds) this.settings.memberIds = opts.profiles.filter((p) => p.enabled).map((p) => p.id);
    this.hadAgents = this.members().length > 0;
    this.settings.executorIds ??= [];
    if (!opts.settings) this.settings.executorIds = this.members().slice(0, 1).map((p) => p.id);
    // Conversations from before messages had numbers get them here.
    this.messages = (opts.messages ?? []).map((m) => ({ ...m, streaming: false, n: (this.lastN = Math.max(this.lastN + 1, m.n ?? 0)) }));
    this.folder = opts.folder ?? new ProjectFolder(opts.tasks);
    this.folder.sessions.add(this);
    ({
      tasks: this.tasks,
      taskDrivers: this.taskDrivers,
      taskHooks: this.taskHooks,
      setupKeep: this.setupKeep,
      taskRuns: this.taskRuns,
      toldLost: this.toldLost,
      cameInCheck: this.cameInCheck,
      discarding: this.discarding,
      mergeWaits: this.mergeWaits,
      merging: this.merging,
    } = this.folder);
    this.jobs = new Jobs(this.jobHost());
    for (const m of this.messages) if (m.job) Jobs.wake(m.job, this.tasks);
    // Fresh agent sessions after a restart get the recent context once, marked as already answered.
    for (const p of this.profiles) this.resetSession(p.id, this.messages.length);
  }

  async init(): Promise<void> {
    this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
    if (!this.scheduleTimer && !this.disposed) {
      this.scheduleTimer = setInterval(() => {
        void this.runDueSchedules().catch(() => undefined);
        void this.watchProjectHead().catch(() => undefined);
      }, 30000);
      this.scheduleTimer.unref?.();
    }
    for (const id of this.folder.unfinishedSyncs.splice(0)) {
      const t = this.tasks.find((x) => x.id === id);
      const left = t && (await this.takeBackMerge(t));
      if (left) t.note = `앱이 다시 시작돼서 최신 반영이 중단됐어요.${left}`;
    }
    // The app ended in the middle of a check (see checkCommit). Not waited for: what a setup installed takes a while to go.
    // Only at first: later on, a check of another session may be running in one.
    const untidy = this.folder.untidy;
    this.folder.untidy = false;
    const checks = untidy ? (await fsp.readdir(this.opts.worktreeRoot).catch(() => [] as string[])).filter((n) => n.startsWith(CHECK_DIR)) : [];
    for (const n of checks) void G.removeWorktree(this.projectDir, path.join(this.opts.worktreeRoot, n)).catch(() => undefined);
    // Nor for this, for the same reason.
    void this.jobs.tidy().catch(() => undefined);
    this.scheduleOverlaps();
  }

  /** Every 30 seconds while tasks are open: a new project commit (made outside the tasks) means overlaps change. */
  private async watchProjectHead(): Promise<void> {
    if (!this.gitRepo || this.disposed || this.overlapTimer || this.overlapRun || this.opts.open?.() === false) return;
    if (!this.tasks.some((t) => t.status === 'running' || t.status === 'done' || t.status === 'failed' || t.status === 'cancelled')) return;
    const done = this.tasks.filter((t) => t.status === 'done' && !t.stage);
    const tips = done.length ? await G.branchTips(this.projectDir, done.map((t) => t.branch)) : undefined;
    for (const t of done) if (this.tipSeen.get(t.id) !== tips!.get(t.branch)) await this.seeCommits(t);
    const head = await G.headCommit(this.projectDir);
    if (head && head !== this.overlapHead) this.scheduleOverlaps(0);
  }

  private tipSeen = new Map<string, string | undefined>();

  /** What a finished task has changed, once more: the user may have committed in its folder by hand. */
  private async seeCommits(t: TaskInfo): Promise<void> {
    const tip = (await G.branchTips(this.projectDir, [t.branch])).get(t.branch);
    const stat = tip && (await G.diffStat(this.projectDir, t.baseCommit, tip).catch(() => undefined));
    if (stat === undefined || t.status !== 'done' || t.stage) return;
    this.tipSeen.set(t.id, tip);
    if (stat === (t.diffStat ?? '')) return;
    t.diffStat = stat;
    t.check = undefined;
    this.emitTasks();
    this.scheduleOverlaps(0);
  }

  // ---------------------------------------------------------------- snapshot / events

  snapshot(): RoomSnapshot {
    return {
      projectDir: this.projectDir,
      sessionId: this.opts.sessionId,
      settings: this.settings,
      messages: this.messages,
      tasks: this.tasks,
      permissions: [...this.permissions.values()].map((p) => p.info),
      activeAgentId: this.active,
      step: this.step,
      waitsFor: this.waitsFor,
      queue: this.queue.map((q) => q.agentId),
      isGitRepo: this.gitRepo,
      asking: this.asking,
      context: this.contexts(),
      checkpointsOff: this.opts.checkpoints ? this.opts.checkpoints.disabled : '이 방에는 되돌리기 저장소가 없어요',
    };
  }

  private emit(ev: RoomEvent): void {
    // A disposed room's late events (a stopped turn ending) belong to no window and no file any more.
    if (this.disposed) return;
    try {
      this.opts.onEvent(ev);
    } catch {
      /* listeners must not break the room */
    }
  }

  private emitMessage(m: ChatMessage, force = false): void {
    // A turn stopped by "clear" ends after its message is gone: don't bring it back in the window.
    if (!this.messages.includes(m)) return;
    if (force) {
      const t = this.emitTimers.get(m.id);
      if (t) clearTimeout(t);
      this.emitTimers.delete(m.id);
      this.sendMessage(m, true);
      this.schedulePersist();
      if (!m.streaming) this.saveDetails(m.id);
      return;
    }
    if (this.emitTimers.has(m.id)) return;
    this.emitTimers.set(
      m.id,
      setTimeout(() => {
        this.emitTimers.delete(m.id);
        if (this.messages.includes(m)) this.sendMessage(m, false);
      }, 80),
    );
  }

  /**
   * Sends a message to the windows. While it streams, only the added text goes out: resending a long answer whole every
   * 80 ms pushed over a hundred times its size. Starts, ends and anything that isn't an append go out whole.
   */
  private sendMessage(m: ChatMessage, whole: boolean): void {
    const thought = m.thought ?? '';
    const tools = m.tools?.length ? JSON.stringify(m.tools) : '';
    const prev = this.sent.get(m.id);
    if (!whole && prev && m.streaming && m.text.length >= prev.text && thought.length >= prev.thought) {
      const ev: Extract<RoomEvent, { type: 'message-delta' }> = { type: 'message-delta', id: m.id, at: prev.text, text: m.text.slice(prev.text) };
      if (thought.length > prev.thought) {
        ev.thoughtAt = prev.thought;
        ev.thought = thought.slice(prev.thought);
      }
      if (tools !== prev.tools) ev.tools = m.tools ? [...m.tools] : [];
      this.emit(ev);
    } else {
      this.emit({ type: 'message', message: { ...m, tools: m.tools ? [...m.tools] : undefined } });
    }
    if (m.streaming) this.sent.set(m.id, { text: m.text.length, thought: thought.length, tools });
    else this.sent.delete(m.id);
  }

  private step?: TurnStep;

  private setStep(step?: TurnStep): void {
    if (this.step === step) return;
    this.step = step;
    this.emitStatus();
  }

  /** The session whose turn changes files, while a turn here waits for that. */
  private get waitsFor(): string | undefined {
    return this.step === 'files' ? this.folder.editing?.title() : undefined;
  }

  private contexts(): Record<string, ContextInfo> {
    return Object.fromEntries([...this.context].map(([id, c]) => [id, { ...c, can: !c.short && !!this.drivers.get(id)?.canCompact?.() }]));
  }

  private emitContext(): void {
    this.emit({ type: 'context', context: this.contexts() });
  }

  private emitStatus(): void {
    this.emit({ type: 'status', activeAgentId: this.active, step: this.step, waitsFor: this.waitsFor, queue: this.queue.map((q) => q.agentId), asking: this.asking });
  }

  private noteTasks(): void {
    const seen = this.folder.taskSeen;
    for (const t of this.tasks) {
      const now = t.status + (t.stage ? `/${t.stage}` : '');
      if (seen.get(t.id) === now) continue;
      this.opts.note?.('작업', `#${t.id} @${t.agentId} ${seen.get(t.id) ?? '새 작업'} → ${now}${t.status === 'failed' && t.error ? `: ${logLine([t.error, t.errorDetail].filter(Boolean).join(' '))}` : ''}`);
      seen.set(t.id, now);
    }
  }

  private emitTasks(): void {
    if (this.opts.note) this.noteTasks();
    for (const s of this.folder.sessions) s.tellTasks();
    this.schedulePersist();
  }

  tellTasks(): void {
    this.emit({ type: 'tasks', tasks: this.tasks.map((t) => ({ ...t })) });
  }

  get id(): string {
    return this.opts.sessionId ?? '';
  }

  title(): string {
    return this.opts.title?.() ?? '';
  }

  hear(text: string): void {
    this.system(text, true);
  }

  /** Its run, its command or its merge is this session's: another one of the same folder leaves it alone. */
  private mine(t: TaskInfo): boolean {
    return t.session === this.opts.sessionId;
  }

  /** Something is done with a task, from this session: nothing else is, meanwhile. */
  private lock(t: TaskInfo, stage: TaskStage): void {
    t.session = this.opts.sessionId;
    t.stage = stage;
  }

  private emitPermissions(): void {
    this.emit({ type: 'permissions', permissions: [...this.permissions.values()].map((p) => p.info) });
  }

  private schedulePersist(): void {
    if (!this.opts.persist || this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flush();
    }, 1000);
  }

  flush(): void {
    if (!this.opts.persist || this.disposed) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    const last = this.messages.slice(-MAX_KEEP);
    const card = this.messages.find((m) => m.job && jobLive(m.job));
    this.opts.persist({ settings: this.settings, messages: card && !last.includes(card) ? [card, ...last] : last, tasks: this.tasks });
  }

  /**
   * Takes what an agent says into its message. Many say a word before they start and more at the end, with their steps in
   * between, and send no line break of their own: what follows a step is a paragraph of its own.
   */
  private textInto(msg: ChatMessage): (c: string) => void {
    const steps = () => msg.tools?.filter((t) => !t.parentId).length ?? 0;
    let seen = steps();
    return (c) => {
      const n = steps();
      if (n > seen && c.trim()) {
        seen = n;
        if (msg.text.trim() && !/\n\s*\n\s*$/.test(msg.text)) msg.text += '\n\n';
      }
      msg.text += c;
      this.emitMessage(msg);
    };
  }

  /** A tool call started or changed: update the message's tool list and keep its detail apart. */
  private trackTool(msg: ChatMessage, t: ToolEvent, d?: ToolDetail): void {
    const tools = (msg.tools ??= []);
    const i = tools.findIndex((x) => x.id === t.id);
    if (i >= 0) tools[i] = t;
    else tools.push(t);
    if (!d) return;
    let byTool = this.details.get(msg.id);
    if (!byTool) {
      byTool = new Map();
      this.details.set(msg.id, byTool);
      // Oldest messages' details leave memory first; finished ones are on disk.
      while (this.details.size > 1 && [...this.details.values()].reduce((n, x) => n + x.size, 0) > MAX_DETAILS) {
        const oldest = this.details.keys().next().value!;
        if (oldest === msg.id) break;
        this.saveDetails(oldest);
        this.details.delete(oldest);
      }
    }
    byTool.set(t.id, d);
    this.unsavedDetails.add(msg.id);
  }

  private saveDetails(msgId: string): void {
    if (!this.unsavedDetails.delete(msgId)) return;
    const byTool = this.details.get(msgId);
    if (!byTool?.size || !this.opts.saveToolDetails) return;
    try {
      this.opts.saveToolDetails(msgId, Object.fromEntries(byTool));
    } catch {
      /* details are a convenience; the turn goes on */
    }
  }

  /** A tool call's input and output, for the window's tool list. */
  toolDetail(msgId: string, toolId: string): ToolDetail | null {
    const d = this.details.get(msgId)?.get(toolId);
    if (d) return d;
    try {
      return this.opts.loadToolDetail?.(msgId, toolId) ?? null;
    } catch {
      return null;
    }
  }

  private addMessage(partial: Omit<ChatMessage, 'id' | 'ts'>): ChatMessage {
    const m: ChatMessage = { id: randomUUID(), ts: Date.now(), n: ++this.lastN, ...partial };
    this.messages.push(m);
    if (this.messages.length > MAX_KEEP + 200) {
      let drop = this.messages.length - MAX_KEEP;
      // The card of a job the user still has to decide about stays, however old it is: its tasks hang on it.
      const card = this.messages.splice(0, drop).find((x) => x.job && jobLive(x.job));
      if (card) this.messages.unshift(card), drop--;
      for (const [k, v] of this.cursor) this.cursor.set(k, Math.max(0, v - drop));
      for (const [k, v] of this.historyEnd) this.historyEnd.set(k, Math.max(0, v - drop));
      this.emit({ type: 'messages-reset', messages: this.messages });
    }
    this.emitMessage(m, true);
    return m;
  }

  /** `detail`: a command or a program's output, which the window shows only when it is asked for. */
  private system(text: string, share = false, taskId?: string, detail?: string): ChatMessage {
    return this.addMessage({ author: 'system', kind: 'system', text, share, taskId, detail: detail?.trim() || undefined });
  }

  // ---------------------------------------------------------------- reactions & replies

  /** The user's click on an emoji: puts it on the message, or takes it back. */
  reactAsUser(msgId: string, emoji: string): void {
    const m = this.messages.find((x) => x.id === msgId);
    const e = emojiOf(emoji);
    if (!m || m.kind === 'system') throw new Error('리액션을 남길 메시지를 찾지 못했어요');
    if (!e) throw new Error('이모지 하나만 남길 수 있어요');
    const on = !m.reactions?.some((r) => r.emoji === e && r.by.includes('user'));
    if (!this.setReaction(m, 'user', e, on)) throw new Error('이 메시지에는 이모지를 더 붙일 수 없어요');
  }

  /** Reactions start nobody's turn: agents hear of them with their next prompt. */
  private setReaction(m: ChatMessage, by: string, emoji: string, on: boolean): boolean {
    const list = m.reactions ?? [];
    const old = list.find((r) => r.emoji === emoji);
    if (!!old?.by.includes(by) === on) return false;
    if (on && !old && list.length >= MAX_REACTIONS) return false;
    const next = old ? list.map((r) => (r === old ? { emoji, by: on ? [...r.by, by] : r.by.filter((x) => x !== by) } : r)) : [...list, { emoji, by: [by] }];
    m.reactions = next.some((r) => r.by.length) ? next.filter((r) => r.by.length) : undefined;
    for (const p of this.profiles) {
      if (p.id === by || (by !== 'user' && m.author !== p.id)) continue;
      const news = (this.reactNews.get(p.id) ?? []).filter((x) => !(x.m === m && x.by === by && x.emoji === emoji));
      if (on) news.push({ m, by, emoji });
      this.reactNews.set(p.id, news.slice(-MAX_REACT_NEWS));
    }
    this.emitMessage(m, true);
    return true;
  }

  private replyTo(m: ChatMessage): ReplyTo {
    return { id: m.id, n: m.n, author: m.author, text: m.text.length > MAX_QUOTE ? m.text.slice(0, MAX_QUOTE) + '…' : m.text, ...(m.detail ? { detail: m.detail.slice(0, 1500) } : {}) };
  }

  /**
   * Does what the "/react", "/reply" and "/next" lines of a finished answer say, and takes them out of it. `answered` is
   * the message it answers, for a reaction that names none. Numbers of messages that aren't there are passed over.
   * `proposes`: the user is next, so what it proposes is for them.
   */
  private applyDirectives(msg: ChatMessage, answered?: ChatMessage, proposes = false): void {
    const d = directives(msg.text);
    msg.text = d.next?.ask ? withAsk(d.text, d.next.ask) : d.text;
    if (proposes && d.next?.say.length) msg.next = d.next;
    if (!d.reacts.length && d.reply === undefined) return;
    const find = (n?: number) => {
      const m = n === undefined ? answered : this.messages.find((x) => x.n === n);
      return m && m !== msg && m.kind !== 'system' ? m : undefined;
    };
    const target = d.reply === undefined ? undefined : find(d.reply);
    if (target) msg.reply = this.replyTo(target);
    const given = d.reacts.slice(0, MAX_GIVEN);
    for (const r of given) {
      const m = find(r.to);
      if (m && m.author !== msg.author) this.setReaction(m, msg.author, r.emoji, true);
    }
    if (!msg.text.trim() && given.length) msg.reacted = [...new Set(given.map((r) => r.emoji))];
  }

  // ---------------------------------------------------------------- profiles & settings

  /** The agents that take part in this conversation. Parallel tasks and schedules are the project's: any connected agent. */
  members(): AgentProfile[] {
    return this.profiles.filter((p) => this.isMember(p.id));
  }

  /** The agents parallel tasks and schedules may use, whoever takes part in the open conversation. */
  private connected(): string[] {
    return this.profiles.filter((p) => p.enabled).map((p) => p.id);
  }

  private isMember(id: string): boolean {
    return this.settings.memberIds.includes(id) && !!this.profile(id)?.enabled;
  }

  /**
   * Who takes part from now on. One that leaves loses its session here: when it comes back it gets the recent conversation
   * again, as history: what was said while it was away was not for it. One more of an AI leaves with it.
   */
  async setMembers(ids: string[]): Promise<void> {
    const next = this.profiles.filter((p) => ids.includes(p.id) && (!p.of || ids.includes(p.of))).map((p) => p.id);
    const gone = this.settings.memberIds.filter((id) => !next.includes(id));
    const came = next.filter((id) => !this.settings.memberIds.includes(id));
    const busy = gone.find((id) => this.active === id || this.asking?.to === id || this.asking?.from === id);
    if (busy) throw new Error(`${this.profile(busy)?.name ?? busy}이(가) 답하는 중이에요. 끝나거나 중단한 뒤에 내보내 주세요.`);
    this.queue = this.queue.filter((q) => !gone.includes(q.agentId));
    this.updateSettings(this.castWith(next));
    this.hadAgents ||= this.members().length > 0;
    this.emitStatus();
    for (const id of came) this.joins(id);
    for (const id of gone) {
      // Here only: its parallel tasks go on, with what was allowed for them.
      this.forgetAllowed(id, '');
      await this.dropDriver(id);
    }
    this.keepTwins(this.settings.twins?.filter((t) => this.settings.memberIds.includes(t.id)));
  }

  isTwin(id: string): boolean {
    return !!this.settings.twins?.some((t) => t.id === id);
  }

  private keepTwins(twins: Twin[] | undefined): void {
    if ((twins?.length ?? 0) !== (this.settings.twins?.length ?? 0)) this.updateSettings({ twins });
    this.profiles = withTwins(this.own, twins);
  }

  /** One more of an AI that takes part. In group chat it speaks when it is called, so that not every message is answered twice. */
  addTwin(of: string, pick: Omit<Twin, 'id'>): string {
    const base = this.members().find((p) => p.id === of && !p.of);
    if (!base) throw new Error('이 세션에 참가하는 AI만 하나 더 넣을 수 있어요');
    const id = twinId(this.own, this.settings.twins, of);
    if (!id) throw new Error(`같은 AI는 한 세션에 ${MAX_SAME}명까지 넣을 수 있어요`);
    const { memberIds, executorIds, listenerIds = [] } = this.settings;
    const but = (ids: string[]) => ids.filter((x) => x !== id);
    this.keepTwins([...(this.settings.twins ?? []), { id, ...pick }]);
    this.updateSettings({ ...this.castWith([...but(memberIds), id]), executorIds: but(executorIds), listenerIds: [...but(listenerIds), id] });
    this.joins(id);
    this.emitStatus();
    return id;
  }

  /** The model of one more of an AI, and how hard it thinks (left out: as it was). */
  async setTwin(id: string, model: string, effort?: string): Promise<void> {
    const twins = this.settings.twins?.map((t) => (t.id === id ? { ...t, model: model.trim() || undefined, effort: effort === undefined ? t.effort : effort || undefined } : t));
    this.checkProfiles(this.own, twins);
    this.updateSettings({ twins });
    await this.updateProfiles(this.own);
  }

  /** These members, with whoever leads now still leading: a leader nobody picked is the first member, which may change. */
  private castWith(memberIds: string[]): Partial<RoomSettings> {
    const leader = this.leaderId();
    return leader && memberIds.includes(leader) ? { memberIds, leaderId: leader } : { memberIds };
  }

  /** Ends an agent's process here. A new one remembers nothing: its first turn gets the recent conversation again. */
  private async dropDriver(id: string): Promise<void> {
    const d = this.drivers.get(id);
    this.drivers.delete(id);
    this.resetSession(id);
    await d?.dispose();
  }

  /** An AI that can be asked here: a connected one, or one more of it in this session. */
  private profile(id: string): AgentProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /** Who works on a task: also one more of an AI that has left the session since, as it was. */
  private worker(t: TaskInfo): AgentProfile | undefined {
    return t.twin ? agentBy(this.profiles, t.agentId, t.twin) : this.profile(t.agentId);
  }

  /** An AI by the name a job knows it by. */
  private forJob(id: string): AgentProfile | undefined {
    const left = this.tasks.findLast((t) => t.agentId === id && t.twin && this.mine(t));
    const p = this.profile(id) ?? (left && this.worker(left));
    return p?.enabled ? p : undefined;
  }

  /** What one more of an AI has of its own, for its task. */
  private ownOf(id: string): Pick<TaskInfo, 'twin'> {
    const t = this.settings.twins?.find((x) => x.id === id);
    return t ? { twin: { model: t.model, effort: t.effort } } : {};
  }

  /**
   * Agents whose running session these profiles would end, and those whose only change is the model or how hard it thinks
   * (switched on the running session when the driver can).
   */
  private changedAgents(profiles: AgentProfile[]): { restart: string[]; model: string[] } {
    const out = { restart: [] as string[], model: [] as string[] };
    for (const [id, d] of this.drivers) {
      const now = profiles.find((p) => p.id === id);
      const old = this.profile(id);
      if (!now || !now.enabled || !old) out.restart.push(id);
      else if (processKey(now) === processKey(old)) continue;
      else if (d.setModel && programKey(now) === programKey(old)) out.model.push(id);
      else out.restart.push(id);
    }
    return out;
  }

  /** Throws when saving these profiles would change the session of an agent that is answering right now. */
  checkProfiles(own: AgentProfile[], twins = this.settings.twins): void {
    const c = this.changedAgents(withTwins(own, twins));
    const busy = [...c.restart, ...c.model].find((id) => this.active === id || this.asking?.to === id || this.asking?.from === id);
    if (busy) throw new Error(`${this.profile(busy)?.name ?? busy}이(가) 답하는 중이라 실행 설정을 바꿀 수 없어요. 끝나거나 중단한 뒤에 저장해 주세요.`);
  }

  async updateProfiles(own: AgentProfile[]): Promise<void> {
    this.checkProfiles(own);
    const profiles = withTwins(own, this.settings.twins);
    const { restart, model } = this.changedAgents(profiles);
    // What was allowed was for the program that asked.
    for (const old of this.profiles) {
      const now = profiles.find((p) => p.id === old.id);
      if (!now?.enabled || programKey(now) !== programKey(old)) this.forgetAllowed(old.id);
    }
    const came = profiles.filter((p) => p.enabled && !this.profile(p.id)?.enabled).map((p) => p.id);
    this.own = own;
    this.profiles = profiles;
    const changed = [...restart];
    for (const id of model) {
      const d = this.drivers.get(id)!;
      const now = profiles.find((p) => p.id === id)!;
      const ok = await d.setModel!(now.model, now.effort).catch(() => false);
      if (ok) this.opts.onDriverStarted?.(id, d);
      else changed.push(id);
    }
    for (const id of changed) await this.dropDriver(id);
    for (const p of profiles) if (!this.cursor.has(p.id)) this.joins(p.id);
    // One connected just now joins the conversation that is open: that is where the user connected it.
    const joined = this.opts.open?.() === false ? [] : came.filter((id) => !this.settings.memberIds.includes(id));
    for (const id of joined) this.joins(id);
    if (joined.length) this.updateSettings(this.castWith([...this.settings.memberIds, ...joined]));
    // The first AI connected with the project already open edits, as the first one on does in a new project.
    const first = this.members()[0];
    if (!this.hadAgents && first && !this.settings.executorIds.length) this.updateSettings({ executorIds: [first.id] });
    this.hadAgents ||= !!first;
    // Tasks still waiting for an agent that is gone now end here.
    this.startQueuedTasks();
  }

  updateSettings(patch: Partial<RoomSettings>): RoomSettings {
    if (patch.hooks !== undefined) patch = { ...patch, hooks: cleanHooks(patch.hooks) };
    if (patch.redoLimit !== undefined) patch = { ...patch, redoLimit: REDO_LIMITS.includes(patch.redoLimit) ? patch.redoLimit : 2 };
    if (patch.schedules !== undefined) patch = { ...patch, schedules: cleanSchedules(patch.schedules, this.settings.schedules ?? [], this.now()) };
    this.applySettings({ ...this.settings, ...patch });
    this.schedulePersist();
    for (const s of this.folder.sessions) if (s !== this) s.follow(this.settings);
    return this.settings;
  }

  /** The settings of the project are the same in all its sessions; who takes part in one, and as what, is its own. */
  follow(settings: RoomSettings): void {
    this.applySettings({ ...settings, ...castOf(this.settings) } as RoomSettings);
  }

  private applySettings(settings: RoomSettings): void {
    const leading = this.turn?.leads && this.active && this.roleOf(this.active);
    this.settings = settings;
    // One that only listens from now on loses the turn it was waiting for, unless it was called by name.
    const waiting = this.queue.filter((q) => !(q.open && listens(this.settings, q.agentId)));
    if (waiting.length < this.queue.length) {
      this.queue = waiting;
      this.emitStatus();
    }
    // Made an advisor while it answers: what it asked is refused now, and it goes on in the mode of its new role.
    if (leading && this.roleOf(this.active!) !== leading) {
      const id = this.active!;
      if (leading === 'leader') this.dropPermissions((p) => p.agentId === id && !p.taskId, true), this.endRunning(id);
      void this.activeDriver?.setRole(this.roleOf(id)).catch(() => undefined);
    }
    this.emit({ type: 'settings', settings: this.settings });
  }

  leaderId(): string | undefined {
    const members = this.members().filter((p) => !onlyReviews(this.settings, p.id));
    if (this.settings.leaderId && members.some((p) => p.id === this.settings.leaderId)) return this.settings.leaderId;
    return members[0]?.id;
  }

  roleOf(agentId: string): Role {
    if (onlyReviews(this.settings, agentId)) return 'advisor';
    if (this.settings.mode === 'chat') return this.settings.executorIds.includes(agentId) && !listens(this.settings, agentId) ? 'leader' : 'advisor';
    return agentId === this.leaderId() ? 'leader' : 'advisor';
  }

  // ---------------------------------------------------------------- user input

  /** What a text calls with "@", by call name or shown name, outside code. `all`: @all counts too. */
  private calls(text: string, all: boolean): Call[] {
    return callsIn(stripCode(text), this.members(), this.profiles.filter((p) => !this.isMember(p.id)), all);
  }

  /** Those of the conversation a text calls. A name that two of them share calls neither. */
  parseMentions(text: string, all: boolean): string[] {
    return [...new Set(this.calls(text, all).flatMap((c) => (c.here && (c.all || c.ids.length === 1) ? c.ids : [])))];
  }

  /** The user is asked which one is meant, where a name is that of several. */
  private oneOf(name: string, call: Call): void {
    if (!call.all && call.ids.length > 1) throw new Error(`「${name.slice(1)}」이라는 이름을 쓰는 AI가 여럿이에요. 이렇게 불러 주세요: ${call.ids.map((id) => `@${id}`).join(', ')}`);
  }

  /**
   * Lines like "/task @agent description" create parallel tasks. Several names ("/task @a @b ...", or @all / @모두 / @전원) give
   * the same work to each of them; only leading names of agents count, so a description may start with a mention. The user may
   * name any connected agent; an agent, and "@all", only those that take part.
   */
  private parseTasks(lines: string[], byUser: boolean): { agentIds: string[]; description: string }[] {
    const out: { agentIds: string[]; description: string }[] = [];
    const members = this.members();
    const on = (byUser ? this.connected() : members.map((p) => p.id)).filter((id) => !onlyReviews(this.settings, id));
    const may = this.profiles.filter((p) => on.includes(p.id));
    const others = this.profiles.filter((p) => !on.includes(p.id));
    for (const line of lines) {
      const m = /^\s*\/task\s+(@.+)$/i.exec(line);
      if (!m) continue;
      let rest = m[1];
      const agentIds: string[] = [];
      for (let c = callAt(rest, 0, may, others, true); c && /\s/.test(rest[c.end] ?? ''); c = callAt(rest, 0, may, others, true)) {
        if (byUser) this.oneOf(rest.slice(0, c.end), c);
        const add = c.all ? members.map((p) => p.id).filter((id) => on.includes(id)) : c.here && c.ids.length === 1 ? c.ids : [];
        if (!add.length) break;
        for (const id of add) if (!agentIds.includes(id)) agentIds.push(id);
        rest = rest.slice(c.end).trimStart();
      }
      if (agentIds.length && rest.trim()) out.push({ agentIds, description: rest.trim() });
    }
    return out;
  }

  postUser(text: string, attachments?: Attachment[], replyTo?: string): void {
    let trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    if (!trimmed) trimmed = '(이미지)';
    const target = replyTo ? this.messages.find((m) => m.id === replyTo && m.kind !== 'system') : undefined;
    if (replyTo && !target) throw new Error('답장할 메시지가 대화에 없어요. 답장을 취소하고 보내 주세요.');
    const { lines, rest: withoutTasks } = splitTaskLines(trimmed);
    const called = this.parseMentions(withoutTasks, true);
    const calls = this.calls(withoutTasks, true).map((c) => ({ ...c, name: stripCode(withoutTasks).slice(c.at, c.end) }));
    for (const c of calls) if (c.here) this.oneOf(c.name, c);
    // Called by name, but not here: without a word the others would get what was meant for it.
    const absent = [...new Set(calls.filter((c) => !c.here).map((c) => c.name))].join(', ');
    const tasks = this.parseTasks(lines, true);
    if (absent && !called.length) throw new Error(`이 대화에 참가하지 않는 AI예요: ${absent}. 입력창 아래의 참가자 목록에서 참가시키거나, @를 빼고 보내 주세요.`);
    this.roundUser = this.addMessage({
      author: 'user',
      kind: 'text',
      text: trimmed,
      attachments: attachments?.length ? attachments : undefined,
      reply: target && this.replyTo(target),
    });
    this.reviewsLeft = MAX_REVIEWS;

    for (const t of tasks) void this.createTasks(t.agentIds, t.description, 'user');
    // These lines go to nobody below, so one that made no task must not just vanish.
    const missed = lines.length - tasks.length;
    if (missed > 0) this.system(`시작하지 못한 /task 줄이 ${missed}개 있어요. 연결된 AI의 @이름과 할 일을 함께 적어 주세요.`);

    if (!withoutTasks.trim()) return;

    const members = this.members();
    if (!members.length) {
      this.system(
        this.profiles.some((p) => p.enabled)
          ? '이 대화에 참가하는 AI가 없어요. 입력창 아래의 「참가자 고르기」에서 골라 주세요.'
          : '연결된 AI가 없어요. 입력창 아래의 「AI 추가하기」에서 쓸 AI를 추가해 주세요.',
      );
      return;
    }
    if (absent) this.system(`${absent}에게는 보내지 않았어요. 이 대화에 참가하지 않는 AI예요.`);
    let recipients = called;
    // A reply to an agent's message is for that agent, whatever the mode.
    if (!recipients.length && target && members.some((p) => p.id === target.author)) recipients = [target.author];
    const open = !recipients.length;
    if (open) {
      if (this.settings.mode === 'chat') recipients = members.map((p) => p.id).filter((id) => !listens(this.settings, id));
      else recipients = [this.leaderId()!];
      if (!recipients.length) return this.allListen();
      if (target && target.author !== 'user')
        this.system(`@${target.author}에게 한 답장이지만, 지금은 이 대화에 참가하지 않아서 ${recipients.map((id) => `@${id}`).join(', ')}에게 보냈어요.`);
    }
    this.hopsLeft = this.settings.maxHops;
    for (const id of recipients) this.enqueue({ agentId: id, askedBy: 'user', about: this.roundUser, ...(open ? { open } : {}) });
    void this.pump();
  }

  /** An answer that ended in an error is asked for again. */
  retry(id: string): void {
    const at = this.messages.findIndex((m) => m.id === id);
    const m = this.messages[at];
    if (!m || !canRetry(this.messages, m)) throw new Error('이 답은 다시 시도할 수 없어요. 할 일을 다시 적어 보내 주세요.');
    if (!this.isMember(m.author)) throw new Error(`이 대화에 참가하지 않는 AI예요: @${m.author}. 입력창 아래의 참가자 목록에서 참가시킨 뒤에 다시 시도해 주세요.`);
    // Asked for already: a second press changes nothing.
    if (this.active === m.author || this.queued(m.author)) return;
    // It may have got the message before it failed, or lost it with its session: it gets it once more, and what came after.
    const asked = this.messages.findLastIndex((x, i) => i < at && x.author === 'user');
    if (asked >= 0) {
      this.cursor.set(m.author, Math.min(this.cursor.get(m.author) ?? 0, asked));
      this.historyEnd.set(m.author, Math.min(this.historyEnd.get(m.author) ?? 0, asked));
    }
    this.reviewsLeft = MAX_REVIEWS;
    this.hopsLeft = this.settings.maxHops;
    this.enqueue({ agentId: m.author, askedBy: 'user', about: this.messages[asked] });
    void this.pump();
  }

  /** A message to nobody in particular where all only listen: said once, not after each of the user's notes. */
  private allListen(): void {
    const text = '참가하는 AI가 모두 듣기 중이라 답하지 않아요. 답을 들으려면 @이름으로 불러 주세요.';
    const said = this.messages.findLastIndex((m) => m.kind === 'system' && m.text === text);
    if (said < 0 || this.messages.slice(said + 1).some((m) => m.author !== 'user')) this.system(text);
  }

  /** A turn of this agent is waiting; reviews are separate turns and counted apart. */
  private queued(agentId: string, review = false): boolean {
    return this.queue.some((q) => q.agentId === agentId && !!q.review === review);
  }

  private enqueue(item: QueueItem): boolean {
    const waiting = this.queue.find((q) => q.agentId === item.agentId && !!q.review === !!item.review);
    if (waiting) {
      if (!item.open) waiting.open = undefined;
      if (item.about?.author === 'user' && item.about !== waiting.about) (waiting.more ??= []).push(item.about);
      return false;
    }
    this.queue.push(item);
    this.emitStatus();
    return true;
  }

  stop(): void {
    this.turn?.stop();
    const dropped = this.queue.length;
    this.queue = [];
    void this.activeDriver?.cancel();
    this.askAbort?.abort();
    void this.askDriver?.cancel();
    // A parallel task's card stays: the task goes on, and without an answer it would do its work without that command.
    this.dropPermissions((p) => !p.taskId);
    this.emitStatus();
    if (this.active || dropped) this.system('중단했어요.');
  }

  /**
   * One question to an agent outside the conversation (a commit message draft, a summary): read-only, its answer comes
   * back here instead of the room, and the agent's place in the room's messages doesn't move. Only when the room is idle;
   * messages posted meanwhile wait and go out after it. ■ 중단 stops it.
   */
  async oneOff(agentId: string, text: string): Promise<string> {
    const profile = this.profile(agentId);
    if (!profile || !this.isMember(agentId)) throw new Error('이 대화에 참가하는 AI를 골라 주세요');
    this.idle();
    const driver = this.mainDriver(profile);
    return this.apart(async (turn) => {
      this.at(profile.id, driver, 'starting');
      let out = '';
      await Promise.race([driver.start(), turn.wake]);
      if (turn.stopped) throw new Error('중단했어요');
      await Promise.race([driver.setRole('advisor'), turn.wake]);
      if (turn.stopped) throw new Error('중단했어요');
      this.syncSession(profile.id, driver);
      this.setStep();
      const r = await driver.prompt(
        `[Ai-De의 따로 묻는 요청] 대화방과 상관없는 일회성 요청이야. 파일을 고치거나 명령을 실행하지 말고, 요청한 결과만 답해. 이 답은 대화방에 올라가지 않아.\n\n${text}`,
        {
          onText: (c) => (out += c),
          onTool: () => undefined,
          onForgot: () => this.toldForgot(profile.name),
          onPermission: (ask) => this.decidePermission(profile, 'advisor', ask),
        },
      );
      if (turn.stopped || r.stopReason === 'cancelled') throw new Error('중단했어요');
      const cut = cutShort(r.stopReason, '끝까지 답하지 못했어요.');
      if (cut) throw new Error(`${profile.name}: ${cut}`);
      return directives(out).text.trim();
    });
  }

  /**
   * These agents shorten what they remember of this conversation, one after the other; the conversation itself stays as
   * it is. Only when the room is idle, like oneOff.
   */
  async compact(agentIds: string[]): Promise<void> {
    this.idle();
    const who = agentIds.map((id) => {
      const [profile, driver] = [this.profile(id), this.drivers.get(id)];
      if (!profile || !this.isMember(id)) throw new Error('이 대화에 참가하는 AI를 골라 주세요');
      if (!driver?.canCompact?.()) throw new Error(`${profile.name}은(는) 여기서 줄일 수 없어요. 요약해서 새 세션으로 이어가 주세요.`);
      return { profile, driver };
    });
    if (!who.length) throw new Error('줄일 AI를 골라 주세요');
    await this.apart(async (turn) => {
      for (const { profile, driver } of who) {
        if (turn.stopped) return;
        this.at(profile.id, driver, 'shortening');
        const done = await driver.compact!(() => this.toldForgot(profile.name)).catch((e) => {
          throw new Error(`${profile.name}의 컨텍스트를 줄이지 못했어요. ${String(e?.message ?? e).slice(0, 300)}`);
        });
        if (!done) return;
        // The app's own words to it went with the rest: they come again with its next turn, the conversation doesn't.
        this.introduced.delete(profile.id);
        this.insSeen.delete(profile.id);
        this.roleSeen.delete(profile.id);
        const was = this.context.get(profile.id);
        this.context.set(profile.id, { size: was?.size, cost: was?.cost, short: true });
        this.emitContext();
        this.system(`${profile.name}의 컨텍스트를 줄였어요. 앞의 대화는 요약해서 기억하고 있어요.`);
      }
    });
  }

  /** Throws while a turn runs or waits. */
  private idle(): void {
    if (this.turnRunning() || this.pumping) throw new Error('AI가 답하는 중이에요. 끝나거나 ■ 중단한 뒤에 해 주세요.');
  }

  private at(id: string, driver: AgentDriver, step: TurnStep): void {
    this.active = id;
    this.activeDriver = driver;
    this.step = step;
    this.emitStatus();
  }

  /** Something the agents do that is no turn of the conversation: messages posted meanwhile wait, and ■ 중단 stops it. */
  private async apart<T>(work: (turn: Turn) => Promise<T>): Promise<T> {
    const turn = newTurn();
    this.turn = turn;
    this.pumping = true;
    try {
      return await work(turn);
    } finally {
      this.active = undefined;
      this.activeDriver = undefined;
      this.step = undefined;
      this.pumping = false;
      this.emitStatus();
      if (this.queue.length) void this.pump();
    }
  }

  /** The conversation as agents read it (unshared notices left out), its newest part within maxChars. */
  transcript(maxChars: number): string {
    let out = '';
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.streaming || m.reacted || m.side || (m.kind === 'system' && !m.share)) continue;
      // Its number means nothing outside this conversation.
      const l = this.line(m).replace(/^\[m\d+\] /, '');
      if (out.length + l.length > maxChars) {
        // The newest one alone is longer: its start and its end.
        const half = Math.floor(maxChars / 2);
        if (!out) out = `${l.slice(0, half)}\n…(가운데는 길이 때문에 뺐어)…\n${l.slice(-half)}`;
        else out = `(앞부분 ${i + 1}개 메시지는 길이 때문에 뺐어)\n\n${out}`;
        break;
      }
      out = l + out;
    }
    return out;
  }

  /** Ends every agent session so the next turn starts a fresh one (e.g. after MCP servers change). Idle only. */
  async restartAgents(): Promise<boolean> {
    if (this.isBusy()) return false;
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    for (const p of this.profiles) this.resetSession(p.id);
    this.allowed.clear();
    return true;
  }

  /**
   * The agent's next session starts over: what it had already seen comes back once as history (the last few messages). A
   * second reset before its next turn keeps that border: the cursor stands before it by then, and what the agent has long
   * answered would come as new.
   */
  private resetSession(id: string, seen = Math.max(this.cursor.get(id) ?? this.messages.length, this.historyEnd.get(id) ?? 0)): void {
    this.introduced.delete(id);
    this.insSeen.delete(id);
    this.roleSeen.delete(id);
    this.sessionMark.delete(id);
    if (this.context.delete(id)) this.emitContext();
    this.historyEnd.set(id, seen);
    this.cursor.set(id, Math.max(0, seen - RECENT_CONTEXT));
  }

  /**
   * An agent that takes part from now on: what has been said is history to it, but not the answer being written. That may
   * yet end with a question to it, which it would take for one long answered.
   */
  private joins(id: string): void {
    const writing = this.messages.findIndex((m) => m.streaming && !m.taskId);
    this.resetSession(id, writing < 0 ? this.messages.length : writing);
  }

  /** Call after the driver started and took its role: a new session (crash, kill after a stop, new process) gets introduced again. */
  private syncSession(id: string, driver: AgentDriver): void {
    this.opts.onDriverStarted?.(id, driver);
    const key = driver.sessionKey?.() ?? '';
    const mark = this.sessionMark.get(id);
    if (mark && (mark.driver !== driver || mark.key !== key)) this.resetSession(id);
    this.sessionMark.set(id, { driver, key });
    if (!driver.missingModel) return;
    const text = `${driver.profile.name}에 「${driver.missingModel}」 모델이 없어서 기본 모델로 답해요. AI 설정에서 모델을 바꿀 수 있어요.`;
    if (!this.messages.some((m) => m.kind === 'system' && m.text === text)) this.system(text);
  }

  private toldForgot(name: string): void {
    this.system(`${name}이(가) 받을 수 있는 길이를 대화가 넘어서, 오래된 앞부분을 빼고 이어서 해요. 앞의 내용이 필요하면 다시 알려 주세요.`);
  }

  /** Plan and usage reports of a streaming agent message. */
  private progressEvents(msg: ChatMessage): Pick<DriverEvents, 'onPlan' | 'onUsage' | 'onImage' | 'onForgot'> {
    let forgot = false;
    return {
      onForgot: () => {
        if (!forgot) this.toldForgot(this.profile(msg.author)?.name ?? msg.author);
        forgot = true;
      },
      onImage: (data) => {
        try {
          return this.opts.saveImage?.(data);
        } catch {
          return undefined;
        }
      },
      onPlan: (entries) => {
        msg.plan = entries.length ? entries : undefined;
        this.emitMessage(msg);
      },
      onUsage: (u) => {
        msg.usage = { ...msg.usage, ...u };
        this.emitMessage(msg);
        // A task and what a job asks beside the conversation have sessions of their own.
        if (msg.taskId || msg.side || !(msg.usage.used || msg.usage.cost)) return;
        const { used, size, cost } = { ...this.context.get(msg.author), ...msg.usage };
        this.context.set(msg.author, { used, size, cost });
        this.emitContext();
      },
    };
  }

  /** True while a turn runs, turns are queued or a task of this session is running. */
  isBusy(): boolean {
    // taskRuns: a task that is done is still being put away, and the job it is part of goes on after that.
    return this.turnRunning() || this.accepting > 0 || this.jobs.busy() || this.tasks.some((t) => this.mine(t) && (t.status === 'running' || t.status === 'queued' || !!t.stage || this.taskRuns.has(t.id)));
  }

  /** Counts as busy until it is done: with the project or the conversation closed meanwhile, what was asked for would be gone. */
  private async accept<T>(fn: () => Promise<T>): Promise<T> {
    this.accepting++;
    try {
      return await fn();
    } finally {
      this.accepting--;
    }
  }

  /** A main-room turn runs or waits (parallel tasks work in their own folders and don't count). */
  turnRunning(): boolean {
    return !!this.active || this.queue.length > 0 || !!this.asking;
  }

  async clear(): Promise<void> {
    this.stop();
    await this.jobs.leave();
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    this.messages = [];
    this.reactNews.clear();
    this.endsNews.clear();
    this.sent.clear();
    for (const p of this.profiles) {
      this.forgetAllowed(p.id, '');
      this.resetSession(p.id, 0);
    }
    this.emit({ type: 'messages-reset', messages: [] });
    this.schedulePersist();
  }

  /** Takes back cards nobody has to answer any more: refused, or left without an answer. */
  private dropPermissions(which: (p: PermissionRequestInfo) => boolean, refuse = false): void {
    const gone = [...this.permissions].filter(([, p]) => which(p.info));
    if (!gone.length) return;
    for (const [id, p] of gone) {
      this.permissions.delete(id);
      p.resolve((refuse && p.info.options.find((o) => o.kind === 'reject_once')?.optionId) || null);
    }
    this.emitPermissions();
  }

  /** "Always allow" ends for an agent, or for its one task ('': for the conversation). */
  private forgetAllowed(agentId: string, taskId?: string): void {
    const who = taskId === undefined ? `${agentId}\0` : `${agentId}\0${taskId}\0`;
    for (const k of this.allowed) if (k.startsWith(who)) this.allowed.delete(k);
  }

  /** "Until this answer ends" ends. */
  private endRunning(agentId: string): void {
    const run = runKey(agentId);
    for (const k of this.allowed) if (k.startsWith(run)) this.allowed.delete(k);
  }

  answerPermission(id: string, optionId: string | null): void {
    const p = this.permissions.get(id);
    if (!p || (optionId !== null && !p.info.options.some((o) => o.optionId === optionId))) return;
    this.permissions.delete(id);
    p.resolve(optionId);
    this.emitPermissions();
  }

  // ---------------------------------------------------------------- turns

  private mainDriver(profile: AgentProfile): AgentDriver {
    let d = this.drivers.get(profile.id);
    if (!d) {
      d = this.opts.createDriver(profile, this.projectDir, (line) => this.emit({ type: 'agent-log', agentId: profile.id, line }));
      this.drivers.set(profile.id, d);
      const made = d;
      // How full its context was, and the button to shorten it, went with its session.
      made.onGone = () => {
        if (this.drivers.get(profile.id) === made && this.context.delete(profile.id)) this.emitContext();
      };
    }
    return d;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift()!;
        const from = Date.now();
        this.opts.note?.('차례', `@${item.agentId} 시작${item.review ? ' (자동 리뷰)' : ''}`);
        this.turnEnd = '';
        this.turn = undefined;
        try {
          await this.runTurn(item);
        } finally {
          this.letFilesGo();
        }
        this.opts.note?.('차례', `@${item.agentId} 끝 ${((Date.now() - from) / 1000).toFixed(1)}초 ${this.turnEnd || ((this.turn as Turn | undefined)?.stopped ? '중단됨' : '')}`.trimEnd());
      }
    } finally {
      this.pumping = false;
      this.active = undefined;
      this.activeDriver = undefined;
      this.step = undefined;
      this.emitStatus();
    }
  }

  /** What the agent hasn't seen: history (answered before its session started) and fresh messages. */
  private collectDelta(agentId: string): { history: ChatMessage[]; fresh: ChatMessage[] } {
    const from = this.cursor.get(agentId) ?? 0;
    const end = this.historyEnd.get(agentId) ?? 0;
    const history: ChatMessage[] = [];
    const fresh: ChatMessage[] = [];
    for (let i = from; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m.streaming || m.kind === 'error' || m.reacted) continue;
      if (m.kind === 'system' && !m.share) continue;
      if (m.taskId && m.author !== 'user') continue; // task progress lives in its own worktree session
      if (i < end) history.push(m);
      // An answer to its own question came back as the tool result; what the app said in its name it hasn't seen.
      else if ((m.author !== agentId || m.told) && m.askedBy !== agentId) fresh.push(m);
    }
    return { history, fresh };
  }

  private label(author: string): string {
    if (author === 'user') return '@user (사용자)';
    if (author.startsWith(SCHEDULE_AUTHOR)) {
      const s = this.settings.schedules?.find((x) => x.id === author.slice(SCHEDULE_AUTHOR.length));
      return `[예약 실행${s ? `: ${s.name}` : ''}]`;
    }
    if (author === 'system') return '[Ai-De]';
    const p = agentBy(this.profiles, author);
    return p ? `@${p.id} (${p.name})` : `@${author}`;
  }

  /** One transcript line for a prompt, with its number and what kind of message it is. */
  private line(m: ChatMessage, self?: string): string {
    const who = `[m${m.n}] ${m.author === self ? `@${self} (너)` : this.label(m.author)}`;
    const q = m.question ? (m.question.length > 200 ? m.question.slice(0, 200) + '…' : m.question) : '';
    const tag = m.askedBy
      ? ` [@${m.askedBy}의 질문 "${q}"에 대한 답]`
      : m.review
        ? ` [자동 리뷰. @${m.review.authorId}는 필요하면 고치기만 하고, 리뷰어에게 @로 따로 답하지 않아도 돼]`
        : m.told
          ? ' [나눠 맡긴 일의 진행. Ai-De가 리더 이름으로 올렸어]'
          : '';
    const to = m.reply ? ` [${this.quoted(m.reply, self)}에 답장]` : '';
    const emoji = m.reactions?.length ? `\n(리액션: ${m.reactions.map((r) => `${r.emoji} ${r.by.map((x) => '@' + x).join(', ')}`).join(' · ')})` : '';
    const files = (m.attachments ?? []).map((a) => `\n[첨부 이미지 ${a.name}: ${this.opts.attachmentPath?.(a.id) ?? a.id}]`).join('');
    return `${who}${tag}${to}: ${m.text}${m.detail ? `\n${m.detail}` : ''}${m.reply?.detail ? `\n(답장한 메시지의 자세한 내용: ${m.reply.detail})` : ''}${files}${emoji}\n\n`;
  }

  /** A message named within another one: its number, whose it is and how it begins. */
  private quoted(m: { n?: number; author: string; text: string }, self?: string, max = MAX_QUOTE): string {
    const t = m.text.replace(/\s+/g, ' ').trim();
    return `m${m.n} ${m.author === self ? '네' : `@${m.author}의`} 메시지 "${t.length > max ? t.slice(0, max) + '…' : t}"`;
  }

  /** Reactions the agent hasn't heard of, to messages that aren't in this prompt (those show them themselves). */
  private reactionNews(agentId: string, shown: ChatMessage[]): string {
    const news = (this.reactNews.get(agentId) ?? []).filter((x) => !shown.includes(x.m) && x.m.reactions?.some((r) => r.emoji === x.emoji && r.by.includes(x.by)));
    if (!news.length) return '';
    const lines = new Map<string, string[]>();
    for (const x of news) {
      const at = `- ${this.label(x.by)}: ${this.quoted(x.m, agentId, 80)}에`;
      lines.set(at, [...(lines.get(at) ?? []), x.emoji]);
    }
    return `[새 리액션] 참고만 해. 여기에 따로 답하지 않아도 돼.\n${[...lines].map(([at, e]) => `${at} ${e.join(' ')}\n`).join('')}`;
  }

  /** The images of the messages a prompt carries as new, newest last, within the limits. */
  private imagesOf(messages: ChatMessage[]): PromptImage[] {
    const out: PromptImage[] = [];
    let bytes = 0;
    const all = messages.flatMap((m) => m.attachments ?? []).slice(-MAX_PROMPT_IMAGES);
    // From the newest: where they don't all fit, the oldest stay out.
    for (const a of all.reverse()) {
      const file = this.opts.attachmentPath?.(a.id);
      if (!file) continue;
      try {
        const buf = readFileSync(file);
        if (bytes + buf.length > MAX_PROMPT_IMAGE_BYTES) break;
        bytes += buf.length;
        out.unshift({ name: a.name, mime: a.mime, data: buf.toString('base64'), path: file });
      } catch {
        /* deleted: the text still names it */
      }
    }
    return out;
  }

  private roleText(role: Role, profile: AgentProfile): string {
    const others = this.members().filter((p) => p.id !== profile.id);
    const advisors = others.map((p) => '@' + p.id).join(', ') || '(없음)';
    if (role === 'advisor') {
      // Codex has no other way to read a file than a command. An API agent has tools for it, and no commands as an advisor.
      return profile.driver === 'api'
        ? '역할: 자문. 파일을 수정하거나 명령을 실행하지 마. 코드를 읽고 의견, 리뷰, 대안을 내.'
        : '역할: 자문. 파일을 수정하지 말고, 무언가를 바꾸는 명령도 실행하지 마. 파일을 읽거나 찾기만 하는 명령은 써도 돼(거부되면 그 명령 없이 이어서 해). 코드를 직접 읽고 의견, 리뷰, 대안을 내.';
    }
    if (role === 'worker') {
      return '역할: 작업자. 지정된 작업 폴더(별도 git worktree)에서만 파일을 수정하고 명령을 실행해.';
    }
    const t = `역할: 리더(실행 담당). 작업 폴더의 파일을 수정하고 명령을 실행할 수 있어. 다른 에이전트(${advisors})에게 의견이 필요하면 @이름 으로 물어. 그 답은 다음 차례에 전달돼.`;
    // Without git there are no folders to work in side by side: the leader does it all.
    return this.settings.mode === 'parallel' && this.gitRepo ? `${t}\n${leaderRules(!!this.opts.canAsk?.(profile), this.settings.redoLimit ?? 2)}` : t;
  }

  private instructionsFor(profile: AgentProfile): string {
    try {
      return this.opts.instructions?.(profile)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private preamble(profile: AgentProfile, role: Role, cwd: string, instructions = ''): string {
    const people = ['@user (사용자)', ...this.members().map((p) => `@${p.id} (${p.name}${p.id === profile.id ? ', 너' : ''})`)].join(', ');
    return [
      '[Ai-De 안내]',
      `너는 Ai-De 대화방의 참가자 "${profile.name}"(호출 이름 @${profile.id})야. 이 방에는 사용자와 여러 AI 에이전트가 함께 있어.`,
      `참가자: ${people}`,
      ...(profile.of ? [`너는 @${profile.of}와(과) 같은 AI지만 따로 대화하는 다른 참가자야. 그쪽 말을 네 말로 여기지 마.`] : []),
      `작업 폴더: ${cwd}`,
      '규칙:',
      '- 대화방의 새 메시지는 [대화방 새 메시지] 블록으로 전달되고, 네 답은 그대로 방에 올라가.',
      '- 특정 에이전트에게 말을 걸거나 의견을 물을 때만 @이름 을 써(예: @gemini). 그냥 언급할 때는 @ 없이 위 괄호 안의 이름으로 써(예: Gemini). @를 쓰면 그 에이전트 차례가 돼.',
      '- 답은 짧고 핵심만, 사용자가 쓰는 언어로 해.',
      '- 명령을 실행할 때 설명(description)을 적을 수 있으면, 무엇을 하려는 명령인지 사용자가 쓰는 언어로 짧고 쉽게 적어. 사용자는 그 글을 보고 허락할지 정해.',
      ...(cwd === this.projectDir && this.opts.canAsk?.(profile) && this.members().length > 1
        ? ['- 작업하다가 다른 에이전트의 의견이 바로 필요하면 ai-de MCP 서버의 ask_agent 도구로 물어봐. 답이 도구 결과로 바로 와서 턴을 끝내지 않고 이어 갈 수 있어. 짧은 확인용이고, 긴 논의는 @이름 으로 해.']
        : []),
      ...(cwd === this.projectDir
        ? [
            '- 메시지 앞의 [m12] 같은 표시는 메시지 번호야. 답에 `/react m12 👍` 한 줄을 따로 쓰면 그 메시지에 이모지로 반응하고, `/reply m12` 한 줄을 쓰면 네 답이 그 메시지에 대한 답장으로 보여. 이 줄은 방에 글로 나오지 않아. 메시지 번호는 사용자에게 안 보이니 글에는 쓰지 마.',
            '- 리액션은 공감, 동의, 확인처럼 글로 쓸 것까지는 없을 때 가끔 써. 덧붙일 말이 없으면 리액션만 남겨도 돼. 질문이나 할 일에는 꼭 글로 답해. 리액션은 누구의 차례도 시작하지 않아.',
            '- 사용자가 이어서 할 말이 뚜렷하면 답의 맨 끝에 `/next` 한 줄을 따로 써. 방에 글로 나오지 않고, 사용자가 눌러서 보낼 수 있게 보여. 뚜렷하지 않거나 다른 에이전트를 부르는 답이면 쓰지 마.',
            '  - 사용자가 정해야 할 것이 있으면 `/next 질문 | 답 | 답`으로 써: `/next 지금 커밋할까요? | 커밋해 줘 | 화면부터 볼래`. 맨 앞은 네가 사용자에게 묻는 질문이라 빼면 안 되고, 그 뒤는 사용자가 고를 답 2~3개야. 답은 추천하는 것부터, 사용자가 너에게 하는 말로 짧게 써. 누르면 그 글이 그대로 사용자의 메시지가 돼. 이 질문은 답의 글에 또 쓰지 마.',
            '  - 정할 것이 여럿이면 글에 추천과 함께 적고 한 번에 물어: `/next 모두 추천대로 할까요? | 추천대로 해 줘 | 몇 개는 바꿀래`.',
            '  - 정할 것은 없고 이어서 시킬 만한 일이 있으면 사용자가 할 말만 써: `/next 이제 마감일 순으로 정렬해 줘`. 입력창에 흐린 글로 보여. 파일을 고치고 나서 커밋이나 확인이 남았으면 그것을 써: `/next 커밋해 줘`.',
          ]
        : []),
      this.roleText(role, profile),
      '[안내 끝]',
      ...(instructions ? [instructions] : []),
      '',
    ].join('\n');
  }

  private buildPrompt(
    profile: AgentProfile,
    role: Role,
    { history, fresh: delta }: { history: ChatMessage[]; fresh: ChatMessage[] },
    extra = '',
    reference = false,
    about?: ChatMessage,
  ): string {
    let out = '';
    const ins = this.instructionsFor(profile);
    const part = this.roleText(role, profile);
    const known = this.introduced.has(profile.id);
    if (!known) {
      out += this.preamble(profile, role, this.projectDir, ins);
      this.introduced.add(profile.id);
      this.roleSeen.set(profile.id, part);
    } else if (!reference && this.roleSeen.get(profile.id) !== part) {
      out += `[역할 안내가 바뀌었어. 이제부터 아래를 따라]\n${part}\n`;
      this.roleSeen.set(profile.id, part);
    }
    if (known && (this.insSeen.get(profile.id) ?? '') !== ins) {
      out += ins ? `[지침이 바뀌었어. 이제부터 아래 지침을 따라]\n${ins}\n` : '[사용자가 지침을 모두 지웠어. 이전 지침은 더 이상 따르지 않아도 돼]\n';
    }
    this.insSeen.set(profile.id, ins);
    if (history.length) {
      out += '[이전 대화 기록] 네 세션이 새로 시작돼서 참고로 주는 거야. 이미 답이 끝난 내용이니 여기에 다시 답하지 마.\n';
      for (const m of history) out += this.line(m, profile.id);
      out += '[기록 끝]\n';
    }
    if (reference) {
      if (delta.length) {
        out += '[참고: 대화방 최근 메시지] 맥락용이야. 여기에 답하지 마. 네 차례가 오면 다시 전달될 수 있어.\n';
        for (const m of delta) out += this.line(m, profile.id);
        out += '[참고 끝]\n';
      }
    } else {
      out += '[대화방 새 메시지]\n';
      if (!delta.length) out += '(새 메시지 없음)\n';
      // One that has not been called for long has missed much: it gets the newest, as much as fits beside its work.
      const lines = delta.map((m) => this.line(m, profile.id));
      const own = delta.findLastIndex((m) => m.author === 'user');
      let from = own < 0 ? Math.max(0, lines.length - 1) : own;
      const asked = about ? delta.indexOf(about) : -1;
      if (asked >= 0) from = Math.min(from, asked);
      let size = lines.slice(from).reduce((n, l) => n + l.length, 0);
      while (from > 0 && (size += lines[from - 1].length) <= MAX_NEWS) from--;
      if (from) out += `(그 앞의 메시지 ${from}개는 길어서 뺐어)\n\n`;
      out += lines.slice(from).join('');
      out += '[끝]\n';
      if (!extra && listens(this.settings, profile.id))
        out += '(너는 듣기 중이라 부를 때만 차례가 돼. 위 대화에서 너를 부른 말에만 답하고, 이미 답이 끝난 내용에는 다시 답하지 마.)\n';
      out += this.reactionNews(profile.id, [...history, ...delta]);
      const ends = this.endsNews.get(profile.id);
      if (ends)
        out += `[줄바꿈] 네가 지난 차례에 고친 파일의 줄바꿈이 통째로 바뀌어 있어서 Ai-De가 원래대로 돌려놨어: ${ends.slice(0, 10).join(', ')}${ends.length > 10 ? ` 외 ${ends.length - 10}개` : ''}. 일부러 바꾸는 거면 답에 "줄바꿈을 LF로 바꿨어"처럼 적어. 그러면 그대로 둬.\n`;
    }
    if (extra) out += extra;
    out += `(지금 네 역할: ${role === 'leader' ? '리더/실행 담당' : role === 'advisor' ? '자문 - 수정 금지' : '작업자'})`;
    return out;
  }

  /** How the last turn went, for the log. */
  private turnEnd = '';

  private async runTurn(item: QueueItem): Promise<void> {
    const profile = this.profile(item.agentId);
    if (!profile || !this.isMember(profile.id)) return;
    // A reviewer only reads, whatever its usual role.
    const role: Role = item.review ? 'advisor' : this.roleOf(profile.id);
    const driver = this.mainDriver(profile);
    const turn = newTurn();
    turn.leads = role === 'leader';
    turn.alone = !!item.note;
    // An advisor's turn stays one; a leader's may become an advisor's (updateSettings).
    const roleNow = (): Role => (turn.leads ? this.roleOf(profile.id) : role);
    this.turn = turn;
    this.active = profile.id;
    this.activeDriver = driver;
    this.step = 'saving';
    this.emitStatus();
    // The user's message this turn is about, which need not be the last one: others may be waiting their turn.
    const round = item.about?.author === 'user' ? item.about : (item.round ?? this.roundUser);
    if (role === 'leader' && !asksFirst(profile) && !(await this.takeFiles(turn))) return;
    turn.edits = this.folder.edits;
    turn.before = await this.snap(`@${profile.id} 차례 전`);
    turn.round = round;
    if (turn.before && round && (!round.checkpoint || (this.fresh?.m === round && this.fresh.edits !== turn.edits))) {
      this.fresh = { m: round, edits: turn.edits };
      round.checkpoint = turn.before;
      this.emitMessage(round, true);
    }
    this.alsoAnswers(turn, item.more);
    if (turn.stopped) return;
    // Start the session before writing the prompt: a new one (after a crash, a kill or a settings change) needs the
    // introduction and recent history again. A stop during a slow start ends the turn before anything is sent.
    let startError: unknown;
    this.setStep('starting');
    try {
      await Promise.race([driver.start(), turn.wake]);
      if (!turn.stopped) await Promise.race([driver.setRole(roleNow()), turn.wake]);
      if (!turn.stopped) this.syncSession(profile.id, driver);
    } catch (e) {
      startError = e;
    }
    if (turn.stopped) return;
    this.setStep();
    const job = this.jobs.live();
    const extra = item.review
      ? await this.reviewBlock(item.review, profile).catch((e) => `[자동 리뷰 요청] 변경 내용을 읽지 못했어 (${e?.message ?? e}). 리뷰는 건너뛰어도 돼.\n`)
      : (item.note ?? (job && roleNow() === 'leader' ? liveNote(job) : ''));
    if (turn.stopped) return;
    const delta = this.collectDelta(profile.id);
    // Called again by what is in this prompt already, sent while the program started or the files were waited for: that
    // needs no turn of its own.
    const within = item.review ? [] : this.queue.filter((q) => q.agentId === profile.id && !q.review && !q.note && !!q.about && delta.fresh.includes(q.about));
    if (within.length) {
      this.queue = this.queue.filter((q) => !within.includes(q));
      this.emitStatus();
      this.alsoAnswers(turn, within.flatMap((q) => [q.about!, ...(q.more ?? [])]));
    }
    const intro = { was: this.introduced.has(profile.id), ins: this.insSeen.get(profile.id), role: this.roleSeen.get(profile.id) };
    // A review is an extra turn: the room's new messages are context only and stay unread for the reviewer's own turn.
    const prompt = item.review
      ? this.buildPrompt(profile, role, { history: [], fresh: delta.fresh.slice(-8) }, extra, true)
      : this.buildPrompt(profile, roleNow(), delta, extra, false, item.about);
    const told = item.review ? [] : (this.reactNews.get(profile.id) ?? []);
    const endsTold = item.review ? undefined : this.endsNews.get(profile.id);
    // Images go with the messages they came in; history and reference-only messages carry just the file path.
    const images = item.review ? [] : this.imagesOf(delta.fresh);
    const msg = this.addMessage({
      author: profile.id,
      kind: 'text',
      text: '',
      streaming: true,
      review: item.review ? { authorId: item.review.authorId, taskId: item.review.taskId } : undefined,
    });
    let failed = false;
    let notSent = !!startError;
    let ended = '';
    try {
      if (startError) throw startError;
      const r = await driver.prompt(prompt, {
        onText: this.textInto(msg),
        onThought: (c) => {
          msg.thought = (msg.thought ?? '') + c;
          this.emitMessage(msg);
        },
        onTool: (t, d) => {
          this.trackTool(msg, t, d);
          this.checkAdvisorTool(profile, roleNow(), msg, t, d);
          if (roleNow() === 'leader') this.sawTool(profile, turn, t, d);
          this.emitMessage(msg);
        },
        ...this.progressEvents(msg),
        onPermission: (ask) => this.decidePermission(profile, roleNow(), ask),
      }, images.length ? { images } : undefined);
      notSent = !!r.notSent;
      ended = r.stopReason;
    } catch (e: any) {
      failed = true;
      this.turnEnd = `실패: ${logLine(e)}`;
      // Refused before it went out (mode not set, busy): the agent still has to get these messages.
      if (e?.notSent) notSent = true;
      msg.kind = 'error';
      sayError(msg, e);
    } finally {
      msg.streaming = false;
      msg.doneTs = Date.now();
      if (!failed) this.turnEnd = `${turn.stopped ? '중단됨' : ended} · 도구 ${msg.tools?.length ?? 0}개 · 답 ${msg.text.length}자`;
      // Cut off by a stop, a proposal may be half of one.
      if (!failed) this.applyDirectives(msg, item.review ? undefined : (delta.fresh.findLast((m) => m.author === item.askedBy) ?? delta.fresh.at(-1)), !item.review && !turn.stopped);
      // Cancelled without a stop: some agents end their turn when a request is refused.
      if (!msg.text.trim() && turn.plan && !failed && !turn.stopped) msg.text = PLAN_SAID;
      if (!msg.text.trim() && !msg.reacted) msg.text = turn.stopped ? '(중단됨)' : ended === 'cancelled' ? '(요청이 거부돼서 여기서 멈췄어요. 대신 어떻게 할지 알려 주세요.)' : '(빈 응답)';
      this.emitMessage(msg, true);
      if (notSent) {
        // The agent never got this prompt: its next one must still carry the introduction and these messages.
        if (!intro.was) this.introduced.delete(profile.id);
        if (intro.ins === undefined) this.insSeen.delete(profile.id);
        else this.insSeen.set(profile.id, intro.ins);
        if (intro.role === undefined) this.roleSeen.delete(profile.id);
        else this.roleSeen.set(profile.id, intro.role);
        if (!turn.stopped) this.queue.unshift(...within);
      } else if (!item.review) {
        if (this.endsNews.get(profile.id) === endsTold) this.endsNews.delete(profile.id);
        // Where the message is now: the transcript may have been trimmed or cleared during the turn.
        const at = this.messages.indexOf(msg);
        if (at >= 0) this.cursor.set(profile.id, at + 1);
        this.reactNews.set(profile.id, (this.reactNews.get(profile.id) ?? []).filter((x) => !told.includes(x)));
      }
    }
    // Nothing it asked outlives the turn: a card would have nobody to answer, a question would hold the other agent's session.
    this.dropPermissions((p) => p.agentId === profile.id && !p.taskId);
    this.endRunning(profile.id);
    await this.endAsk(profile.id);
    // Record what the turn changed on disk, even when it failed or was stopped, so it can be undone. What another
    // session changed meanwhile was not this turn.
    const before = this.folder.tryHold(turn, this) && turn.edits === this.folder.edits ? turn.before : null;
    if (before) this.setStep('saving');
    let after = before ? await this.snap(`@${profile.id} 차례 뒤`) : null;
    let ends: string[] = [];
    if (before && after && before !== after) {
      ends = await this.sameLineEnds(turn, before, after, msg.text);
      if (ends.length) after = (await this.snap(`@${profile.id} 차례 뒤`)) ?? after;
    }
    turn.after = after;
    if (before && after && before !== after) {
      try {
        const changes = await this.opts.checkpoints!.changes(before, after);
        if (changes.length) {
          const lines = await this.opts.checkpoints!.lineStat(before, after).catch(() => undefined);
          msg.files = { before, after, changes: changes.slice(0, MAX_LISTED), total: changes.length, ...lines, ...(ends.length ? { ends: ends.slice(0, MAX_LISTED) } : {}) };
          this.emitMessage(msg, true);
        }
      } catch {
        /* the files stay, only the list is missing */
      }
    }
    if (failed || turn.stopped) return;
    if (msg.files && this.reviewing && !item.review) this.enqueueReview({ authorId: profile.id, before: msg.files.before, after: msg.files.after }, turn.round);
    // An AI named in what it asks the user has not been called yet.
    const text = msg.next?.ask ? msg.text.slice(0, -msg.next.ask.length) : msg.text;
    if (turn.leads && roleNow() === 'leader' && this.settings.mode === 'parallel') await this.takePlan(msg, turn);
    this.route(profile, roleNow(), text, msg, item);
  }

  // ---------------------------------------------------------------- one session at a time changes the project's files

  /** Before a turn changes files: waits while a turn of another session does. False when it was stopped first. */
  private takeFiles(turn: Turn): Promise<boolean> {
    return (turn.files ??= this.waitForFiles(turn));
  }

  private async waitForFiles(turn: Turn): Promise<boolean> {
    if (!this.folder.tryHold(turn, this)) {
      const was = this.step;
      this.setStep('files');
      const got = await this.folder.hold(turn, this, turn.wake);
      // Its program may have ended meanwhile, and the turn with it.
      if (turn.over) return false;
      this.setStep(was);
      if (!got) return false;
    }
    // Others changed files since this turn's checkpoint was made: undoing this one must leave that be.
    if (turn.before && turn.edits !== this.folder.edits) this.beginAt(turn, await this.snap('파일을 고치기 전'));
    return !turn.stopped;
  }

  /** The user's message whose answers have changed no files yet: its checkpoint moves on past what other sessions change. */
  private fresh?: { m: ChatMessage; edits: number };

  /** The turn answers these too: those that nothing has answered yet are undone to where it began. */
  private alsoAnswers(turn: Turn, more: ChatMessage[] = []): void {
    for (const m of more) {
      if (m.author !== 'user' || m === turn.round || turn.also?.includes(m)) continue;
      (turn.also ??= []).push(m);
      if (!turn.before || m.checkpoint) continue;
      m.checkpoint = turn.before;
      this.emitMessage(m, true);
    }
  }

  /** Without a checkpoint there is nothing to go back to: the one from before would undo what the others did. */
  private beginAt(turn: Turn, checkpoint: string | null | undefined): void {
    const was = turn.before;
    turn.edits = this.folder.edits;
    turn.before = checkpoint;
    // One an earlier turn answered keeps the point from before that.
    for (const m of turn.also ?? []) if (m.checkpoint === was) (m.checkpoint = checkpoint ?? undefined), this.emitMessage(m, true);
    if (!turn.round || this.fresh?.m !== turn.round) return;
    this.fresh.edits = turn.edits;
    turn.round.checkpoint = checkpoint ?? undefined;
    this.emitMessage(turn.round, true);
  }

  /**
   * A change nobody was asked about first: the user may have given the agent itself leave for some commands. The files
   * are the turn's from then on; while another session has them, the user is told that the two may have met.
   */
  private sawTool(profile: AgentProfile, turn: Turn, t: ToolEvent, d?: ToolDetail): void {
    if (turn.files || turn.loose || !this.changed(t, this.projectDir, d)) return;
    if (this.folder.tryHold(turn, this)) {
      turn.files = Promise.resolve(true);
      if (turn.edits !== this.folder.edits) this.beginAt(turn, this.folder.lastEdit);
    } else if (t.status === 'completed') {
      turn.loose = true;
      this.system(`⚠ 「${this.folder.editing?.title() ?? ''}」 세션이 파일을 고치는 동안 ${profile.name}도 이 앱에 묻지 않고 ${t.kind === 'execute' ? '명령을 실행했어요' : '파일을 고쳤어요'}. 서로 덮어쓴 곳이 없는지 「변경」 탭에서 확인해 주세요.`, false, undefined, clip(didWhat(t, d)));
    }
  }

  /** The turn is over: the next one that waits may change files. */
  private letFilesGo(): void {
    const turn = this.turn;
    if (!turn) return;
    turn.end();
    if (turn.loose || (turn.after ? turn.after !== turn.before : !!turn.files)) this.fresh = undefined;
    if (!this.folder.holds(turn)) return;
    if (turn.files || (turn.after && turn.after !== turn.before)) {
      this.folder.edited(turn.after ?? undefined);
    }
    this.folder.release(turn);
  }

  /** For what the app itself changes in the project: not while a turn of another session does, and none begins to meanwhile. */
  private async whileNobodyEdits<T>(fn: () => Promise<T>): Promise<T> {
    const me = {};
    if (!this.folder.tryHold(me, this)) {
      const other = this.folder.editing!;
      if (other !== this) throw new Error(`「${other.title()}」 세션이 파일을 고치는 중이에요. 끝난 뒤에 다시 해 주세요.`);
      // Its own turn: the user sees that it is at work here.
      return fn();
    }
    try {
      return await fn();
    } finally {
      this.folder.edited();
      this.folder.release(me);
    }
  }

  // ---------------------------------------------------------------- checkpoints

  private async snap(label: string): Promise<string | null> {
    const cp = this.opts.checkpoints;
    if (!cp) return null;
    const r = await cp.take(label);
    if (cp.disabled) {
      if (!this.cpNoted) {
        this.cpNoted = true;
        this.system(`이 프로젝트에서는 턴 되돌리기를 껐어요: ${cp.disabled}`);
      }
      return r.id;
    }
    if (!r.id) {
      // Once per run of failures, so a broken store doesn't flood the room.
      if (!this.snapFailed) this.opts.note?.('주의', `되돌리기 지점을 만들지 못했어요: ${r.error ?? '알 수 없는 오류'}`);
      if (!this.snapFailed) this.system('되돌리기 지점을 만들지 못해서 이번 차례는 되돌릴 수 없어요.', false, undefined, r.error);
      this.snapFailed = true;
      return null;
    }
    this.snapFailed = false;
    const locked = r.skipped.join('\n');
    if (locked && locked !== this.lockedNoted) {
      const names = r.skipped.slice(0, 5).join(', ') + (r.skipped.length > 5 ? ` 외 ${r.skipped.length - 5}개` : '');
      this.system(`다른 프로그램이 쓰고 있는 파일은 되돌리기 지점에 저장하지 못했어요: ${names}. 되돌릴 때 이 파일들은 건드리지 않아요.`);
    }
    this.lockedNoted = locked;
    return r.id;
  }

  /**
   * Files whose line endings a turn turned over get them back (see lineends), unless they were asked for or the agent says it
   * meant to. Which ones is told on the answer, and to the agent with its next message: it takes them for changed.
   */
  private async sameLineEnds(turn: Turn, before: string, after: string, answer: string): Promise<string[]> {
    if ([turn.round, ...(turn.also ?? [])].some((m) => asksLineEnds(m?.text ?? '')) || saysLineEnds(answer)) return [];
    const held = async (files: string[]) => (this.gitRepo ? G.heldAsTheyAre(this.projectDir, files) : new Set<string>());
    const files = await this.opts.checkpoints!.sameLineEnds(before, after, held).catch(() => []);
    if (!files.length) return [];
    this.opts.note?.('차례', `줄바꿈을 원래대로 되돌림: ${files.length}개`);
    if (this.active) this.endsNews.set(this.active, files);
    return files;
  }

  private requireCheckpoints(): Checkpoints {
    const cp = this.opts.checkpoints;
    if (!cp) throw new Error('되돌리기 저장소가 없어요');
    if (cp.disabled) throw new Error(`이 프로젝트에서는 되돌리기가 꺼져 있어요: ${cp.disabled}`);
    return cp;
  }

  /** Files that restoring this checkpoint would change. */
  checkpointPreview(id: string): Promise<{ changes: FileChange[]; kept: KeptFile[] }> {
    return this.requireCheckpoints().preview(id);
  }

  checkpointDiff(from: string, to: string): Promise<{ diff: string; truncated: boolean }> {
    return this.requireCheckpoints().diff(from, to);
  }

  /** Puts the project's files back to a checkpoint and tells the agents which files changed. */
  async checkpointRestore(id: string): Promise<{ total: number; failed: number }> {
    if (this.turnRunning()) throw new Error('AI가 답하는 중에는 되돌릴 수 없어요. 끝나거나 중단한 뒤에 해 주세요.');
    const other = this.folder.turning(this);
    if (other) throw new Error(`「${other.title()}」 세션에서 AI가 답하는 중이에요. 끝나거나 중단한 뒤에 되돌려 주세요.`);
    if (this.folder.mergeDepth > 0) throw new Error('병합이나 병합 후 명령이 도는 중에는 되돌릴 수 없어요. 끝난 뒤에 해 주세요.');
    const cp = this.requireCheckpoints();
    // Merges wait for it, and so do files saved in the app: a change made between the backup and the restore would be
    // overwritten without being in the backup.
    const r = await this.inMergeOrder('파일 되돌리기 작업', () => this.folder.changeFiles(() => cp.restore(id)));
    const n = r.changes.length;
    const names = r.changes.slice(0, 8).map((c) => c.path).join(', ') + (n > 8 ? ` 외 ${n - 8}개` : '');
    const failed = r.failed ? `\n파일 ${r.failed}개는 되돌리지 못했어요. 파일을 쓰는 프로그램을 닫고 다시 해 주세요.` : '';
    const left = keptNote(r.kept);
    const told = `사용자가 프로젝트 파일 ${n}개를 이전 상태로 되돌렸어요: ${names}. AI들은 이 파일들을 다시 읽고 작업하세요.`;
    if (n) for (const s of this.folder.sessions) if (s !== this) s.hear(told);
    this.addMessage({
      author: 'system',
      kind: 'system',
      share: n > 0,
      text: n
        ? `${told}${failed}${left}`
        : `${r.failed ? '되돌린 파일이 없어요.' : '바꿀 파일이 없었어요. 이미 그 상태예요.'}${failed}${left}`,
      detail: r.failed ? r.errors.join('\n').slice(0, 1500) || undefined : undefined,
      files: n ? { before: r.backup, after: id, changes: r.changes.slice(0, MAX_LISTED), total: n } : undefined,
      undo: n ? r.backup : undefined,
    });
    return { total: n, failed: r.failed };
  }

  // ---------------------------------------------------------------- automatic review

  private pickReviewer(authorId: string): string | undefined {
    const others = this.members().filter((p) => p.id !== authorId);
    const chosen = this.settings.reviewerId ? others.find((p) => p.id === this.settings.reviewerId) : undefined;
    if (chosen) return chosen.id;
    const author = this.profile(authorId);
    const reviews = (p: AgentProfile) => onlyReviews(this.settings, p.id);
    // One that only listens costs nothing until it is called: it reviews only when the user has chosen it for that, or
    // put it here to review. Another company's AI sees what the author's own kind overlooks.
    return others
      .filter((p) => reviews(p) || !listens(this.settings, p.id))
      .sort((a, b) => Number(alike(a, author)) - Number(alike(b, author)) || Number(reviews(b)) - Number(reviews(a)))[0]?.id;
  }

  /** What an agent changes gets reviewed: the project does that, or this session has somebody for it. */
  private get reviewing(): boolean {
    return this.settings.autoReview || this.members().some((p) => onlyReviews(this.settings, p.id));
  }

  /** Puts a review of the author's changes at the front of the queue. */
  private enqueueReview(review: ReviewRequest, round?: ChatMessage): void {
    if (this.reviewsLeft <= 0) return;
    const reviewer = this.pickReviewer(review.authorId);
    if (!reviewer) return;
    // A review is a turn of its own; a turn the reviewer already has waiting keeps its place and its purpose.
    if (this.queued(reviewer, true) || this.hopsLeft <= 0) return;
    this.hopsLeft--;
    this.queue.unshift({ agentId: reviewer, askedBy: 'review', review, round });
    this.reviewsLeft--;
    this.emitStatus();
  }

  private async reviewBlock(r: ReviewRequest, by: AgentProfile): Promise<string> {
    const who = `@${r.authorId}`;
    let diff = '';
    let truncated = false;
    if (r.taskId) {
      const t = this.tasks.find((x) => x.id === r.taskId);
      if (t) diff = await G.diffRange(this.projectDir, t.baseCommit, t.branch);
    } else if (r.before && r.after && this.opts.checkpoints) {
      const d = await this.opts.checkpoints.diff(r.before, r.after, REVIEW_DIFF_MAX);
      diff = d.diff;
      truncated = d.truncated;
    }
    if (diff.length > REVIEW_DIFF_MAX) {
      diff = diff.slice(0, REVIEW_DIFF_MAX);
      truncated = true;
    }
    const lines = r.taskId
      ? [
          `[자동 리뷰 요청] ${who}의 병렬 작업 #${r.taskId}이 끝났어. 병합하기 전에 아래 변경을 리뷰해.`,
          '- 버그, 빠진 처리, 위험한 부분만 짧게 짚어. 요약이나 칭찬은 빼.',
          '- 문제가 없으면 "LGTM" 한 단어로만 답해.',
          '- 문제가 있으면 무엇을 고쳐야 하는지 적어. @는 쓰지 마. 사용자가 병합하기 전에 볼 거야.',
        ]
      : [
          `[자동 리뷰 요청] ${who}가 방금 파일을 바꿨어. 아래 변경을 리뷰해.`,
          '- 버그, 빠진 처리, 위험한 부분만 짧게 짚어. 요약이나 칭찬은 빼.',
          '- 문제가 없으면 "LGTM" 한 단어로만 답해.',
          `- 고쳐야 할 게 있으면 답 맨 앞에 ${who} 를 붙여. 그러면 ${who}가 고쳐.`,
        ];
    if (alike(this.profile(r.authorId), by)) lines.push(SAME_AI);
    lines.push('- 파일을 고치거나 무언가를 바꾸는 명령을 실행하지 마. 필요하면 파일을 읽기만 해.');
    if (truncated) lines.push('- 변경이 길어서 앞부분만 보여 줘. 나머지는 파일을 직접 읽어.');
    return `${lines.join('\n')}\n\`\`\`diff\n${diff || '(변경 내용을 읽지 못했어)'}\n\`\`\`\n`;
  }

  // ---------------------------------------------------------------- in-turn questions (ask_agent)

  /** For list_agents: who is in the room and what they do. */
  listAgents(callerId: string): string {
    const role: Record<Role, string> = { leader: '리더/실행 담당', advisor: '자문', worker: '작업자' };
    return this.members()
      .map((p) => `@${p.id} (${p.name})${p.id === callerId ? ' - 너' : ''} · 역할: ${role[this.roleOf(p.id)]}${onlyReviews(this.settings, p.id) ? '(리뷰만 해. 작업은 맡기지 마)' : listens(this.settings, p.id) ? '(듣기 중. @로 부르면 답해)' : ''}${p.driver === 'api' ? ' · API' : ''}`)
      .join('\n');
  }

  /**
   * The active agent asks another agent mid-turn. The other agent answers read-only on its own session; the answer goes
   * back as the tool result and shows in the room. One question at a time, and the one answering can't ask in turn.
   */
  async askAgent(callerId: string, targetRaw: string, question: string, signal?: AbortSignal): Promise<string> {
    const q = question.trim();
    if (!q) throw new Error('question이 비어 있어');
    if (this.active !== callerId) throw new Error('지금 대화방에서 차례인 에이전트만 물어볼 수 있어. 병렬 작업 중이거나 다른 질문에 답하는 중에는 못 해.');
    if (this.asking) throw new Error('이미 다른 에이전트에게 묻는 중이야. 답을 받은 뒤에 다시 물어봐.');
    const key = targetRaw.trim().replace(/^@/, '').toLowerCase();
    const others = this.members().filter((p) => p.id !== callerId);
    // Its call name is its own; a shown name may be another one's call name, or that of several.
    const named = others.filter((p) => p.name.toLowerCase() === key);
    const target = others.find((p) => p.id.toLowerCase() === key) ?? (named.length === 1 ? named[0] : undefined);
    if (!target && named.length > 1) throw new Error(`"${targetRaw}"이라는 이름을 쓰는 에이전트가 여럿이야. 호출 이름으로 물어봐: ${named.map((p) => p.id).join(', ')}`);
    if (!target) throw new Error(`"${targetRaw}" 에이전트가 없거나 이 대화에 참가하지 않아. 물어볼 수 있는 에이전트: ${others.map((p) => p.id).join(', ') || '(없음)'}`);
    if (this.hopsLeft <= 0) throw new Error(`이번 메시지에서 에이전트끼리 주고받는 횟수 한도(${this.settings.maxHops}회)를 다 썼어.`);
    const driver = this.mainDriver(target);
    if (driver.isBusy()) throw new Error(`${target.name}은(는) 지금 다른 일을 하는 중이야.`);
    this.hopsLeft--;
    const turn = this.turn;
    const ask =
      `[질문] ${this.label(callerId)}가 자기 턴 도중에 너에게 묻고 있어. 네 답은 @${callerId}에게 바로 전달되고 대화방에도 보여.\n` +
      '- 이 질문에만 짧고 정확하게 답해.\n- 파일을 고치거나 무언가를 바꾸는 명령을 실행하지 마. 필요하면 파일을 읽기만 해.\n- 답에 @이름 을 쓰지 마.\n' +
      `질문: ${q}\n`;
    const msg = this.addMessage({ author: target.id, kind: 'text', text: '', streaming: true, askedBy: callerId, question: q.slice(0, 2000) });
    // Ends the question: the asker gave up (bridge call closed), the user pressed stop, or the asker's turn ended.
    const ac = new AbortController();
    const onCallerAbort = () => ac.abort();
    signal?.addEventListener('abort', onCallerAbort);
    if (signal?.aborted) ac.abort();
    ac.signal.addEventListener('abort', () => void driver.cancel());
    let settle!: () => void;
    this.askSettled = new Promise<void>((r) => (settle = r));
    this.askAbort = ac;
    this.asking = { from: callerId, to: target.id };
    this.askDriver = driver;
    this.emitStatus();
    let error: string | undefined;
    let cut: string | undefined;
    let notSent = false;
    let intro: { was: boolean; ins?: string } | undefined;
    try {
      await raceAbort(driver.start(), ac.signal);
      if (!ac.signal.aborted) await raceAbort(driver.setRole('advisor'), ac.signal);
      if (!ac.signal.aborted) this.syncSession(target.id, driver);
      if (!ac.signal.aborted) {
        intro = { was: this.introduced.has(target.id), ins: this.insSeen.get(target.id) };
        // Recent room messages as context only: the target's cursor stays, so its own turn still gets them.
        const prompt = this.buildPrompt(target, 'advisor', { history: [], fresh: this.collectDelta(target.id).fresh.slice(-8) }, ask, true);
        const r = await driver.prompt(prompt, {
          onText: this.textInto(msg),
          onThought: (c) => {
            msg.thought = (msg.thought ?? '') + c;
            this.emitMessage(msg);
          },
          onTool: (t, d) => {
            this.trackTool(msg, t, d);
            this.checkAdvisorTool(target, 'advisor', msg, t, d);
            this.emitMessage(msg);
          },
          ...this.progressEvents(msg),
          onPermission: (a) => this.decidePermission(target, 'advisor', a),
        });
        notSent = !!r.notSent;
        cut = answerCut(r.stopReason);
      }
    } catch (e: any) {
      if (e?.notSent) notSent = true;
      error = String(e?.message ?? e);
      msg.kind = 'error';
      sayError(msg, e);
    } finally {
      if (notSent && intro) {
        if (!intro.was) this.introduced.delete(target.id);
        if (intro.ins === undefined) this.insSeen.delete(target.id);
        else this.insSeen.set(target.id, intro.ins);
      }
      signal?.removeEventListener('abort', onCallerAbort);
      msg.streaming = false;
      msg.doneTs = Date.now();
      const cancelled = ac.signal.aborted || !!turn?.stopped;
      if (!error) this.applyDirectives(msg);
      if (!msg.text.trim() && !msg.reacted) {
        if (cut) error ??= cut;
        msg.text = cancelled ? '(중단됨)' : cut ? '(답하다가 멈췄어요)' : '(빈 응답)';
      }
      this.emitMessage(msg, true);
      this.asking = undefined;
      this.askDriver = undefined;
      this.askAbort = undefined;
      settle();
      this.emitStatus();
    }
    if (ac.signal.aborted || turn?.stopped) throw new Error('질문이 취소됐어');
    if (error) throw new Error(`${target.name}이(가) 답하지 못했어: ${error}`);
    const answer = msg.text.trim() || (msg.reacted ?? []).join(' ');
    return cut ? `${answer}\n\n(답이 끝까지 오지 않았어: ${cut})` : answer;
  }

  /** Cancels a question the agent asked and waits until the asked agent has stopped. */
  private async endAsk(askerId: string): Promise<void> {
    if (this.asking?.from !== askerId) return;
    this.askAbort?.abort();
    await this.askSettled;
  }

  /**
   * plan_tasks: the leader's plan for the goal it was given. Only looked at here; it becomes a card at the end of the turn,
   * so a turn that fails or is stopped leaves none. A second call replaces the first.
   */
  async planTasks(callerId: string, args: unknown): Promise<string> {
    const turn = this.turn;
    const mine = () => this.active === callerId && this.turn === turn && !!turn?.leads && !turn.stopped && !this.asking;
    if (!turn || !mine()) throw new Error('지금 차례인 리더만 쓸 수 있어.');
    if (this.settings.mode !== 'parallel' || this.roleOf(callerId) !== 'leader') throw new Error('이 대화는 「리더에게 맡기기」 방식이 아니야. 나누지 말고 네가 직접 해.');
    if (turn.alone) throw new Error('사용자가 나누지 말고 너 혼자 하라고 했어. 네가 직접 해.');
    const open = this.jobs.live();
    if (open && open.state !== 'plan') throw new Error(`먼저 나눠 맡긴 「${open.title}」이 아직 끝나지 않았어. 사용자가 그 일을 프로젝트에 합치거나 버린 뒤에 새로 나눌 수 있어. 작은 일이면 네가 직접 해.`);
    if (!this.gitRepo || !(await G.headCommit(this.projectDir))) throw new Error('이 폴더에는 git 커밋이 없어서 나눠 맡길 수 없어. 네가 직접 해.');
    const plan = readPlan(args, this.members().filter((p) => !onlyReviews(this.settings, p.id)), callerId, this.projectDir);
    if (!mine()) throw new Error('차례가 끝나서 받지 못했어.');
    turn.plan = plan;
    return this.settings.taskApproval === false
      ? '계획을 받았어. 네 답이 끝나면 바로 시작해. 이제 파일을 고치지 말고, 어떻게 나눴는지 사용자에게 한두 문장으로 말하고 답을 끝내.'
      : '계획을 받았어. 네 답 아래에 카드로 보여 주고, 사용자가 시작을 누르면 진행해. 이제 파일을 고치지 말고, 어떻게 나눴는지 사용자에게 한두 문장으로 말하고 답을 끝내.';
  }

  /** The leader's turn has ended: its plan, from the tool or from "/task" lines, becomes a card on its message. */
  private async takePlan(msg: ChatMessage, turn: Turn): Promise<void> {
    const said = splitTaskLines(msg.text);
    const lines = turn.plan || turn.alone ? [] : this.parseTasks(said.lines, false);
    if (!turn.plan && !lines.length) return;
    if (!turn.plan) {
      const open = this.jobs.live();
      if (open && open.state !== 'plan') return void this.system(`나눠 맡긴 「${open.title}」이 아직 끝나지 않아서 새 계획은 시작하지 않았어요.`, true);
      if (!this.gitRepo || !(await G.headCommit(this.projectDir))) return void this.system('일을 나눠 맡기려면 git 저장소에 커밋이 하나는 있어야 해요.', true);
      // The card says it better.
      msg.text = said.rest.trim() || PLAN_SAID;
    }
    await this.jobs.propose(msg, turn.plan ?? planFromLines(lines), [turn.round, ...(turn.also ?? [])].flatMap((m) => m?.text ?? []).join('\n\n'));
  }

  /** `text`: as the agent wrote it (a plan's lines leave the message). */
  private route(profile: AgentProfile, role: Role, text: string, msg: ChatMessage, item: QueueItem): void {
    // Replying to a review with "@reviewer thanks" would start a back-and-forth; a fix gets re-reviewed anyway.
    // The name on a "/task" line says who gets a part, not whose turn it is.
    const mentions = this.parseMentions(splitTaskLines(text).rest, false).filter((id) => id !== profile.id && id !== item.reviewedBy);
    const targets: QueueItem[] = mentions.map((id) => ({
      agentId: id,
      about: msg,
      askedBy: profile.id,
      reviewedBy: item.review && id === item.review.authorId ? profile.id : undefined,
    }));
    if (!targets.length && this.settings.mode !== 'chat' && role === 'advisor' && item.askedBy && item.askedBy !== 'user' && item.askedBy !== 'review') {
      // Advisor answers flow back to whoever asked.
      targets.push({ agentId: item.askedBy, about: msg, askedBy: profile.id });
    }
    for (const t of targets) {
      const waiting = this.queue.find((q) => q.agentId === t.agentId && !q.review);
      if (waiting) {
        // Already called by the user ("@leader @advisor"): its answer should still come back to the agent asking now.
        if (waiting.askedBy === 'user') waiting.askedBy = t.askedBy;
        waiting.open = undefined;
        continue;
      }
      if (this.hopsLeft <= 0) {
        this.system(`AI끼리 주고받는 횟수 한도(${this.settings.maxHops}회)에 닿아서 멈췄어요. 이어가려면 메시지를 보내 주세요.`);
        return;
      }
      this.hopsLeft--;
      this.enqueue({ ...t, round: this.turn?.round });
    }
  }

  /** Whether a command only looks at files, or isn't told yet. `whole`: all of it, where the event has only its start. `tests`: see onlyReads. */
  private looks(t: ToolEvent, cwd: string, whole?: string, tests = false): boolean {
    if (!t.brief) return t.status !== 'completed';
    const command = whole ?? t.brief;
    return !command.endsWith('…') && command.length < MAX_INPUT && onlyReads(command, cwd, undefined, tests);
  }

  /** Whether a tool that ran did more than read. `cwd`: the folder its agent is in. */
  private changed(t: ToolEvent, cwd: string, d?: ToolDetail, tests = false): boolean {
    if (t.mcpServer === BRIDGE_SERVER) return false; // asking another agent is not an edit
    if (!t.kind || !['edit', 'delete', 'move', 'execute'].includes(t.kind)) return false;
    if (t.status === 'failed' || t.status === 'pending') return false;
    if (t.kind === 'edit' && isPlanFile(t, cwd)) return false;
    return !(t.kind === 'execute' && this.looks(t, cwd, d?.command, tests));
  }

  /** Tells the user of an advisor that did more than read, once for an answer (`msg`). `cwd`: the folder it is in. */
  private checkAdvisorTool(profile: AgentProfile, role: Role, msg: ChatMessage, t: ToolEvent, d?: ToolDetail, cwd = this.projectDir): void {
    if (role !== 'advisor' || !this.changed(t, cwd, d, true)) return;
    // A review of a job's part tries things out in a folder of its own, where what came of it is looked up at the end (askAside).
    if (msg.review?.taskId && msg.side && t.kind === 'execute' && !readCommand(d?.command ?? t.brief ?? '', cwd, tempDirs()).careful.length) return;
    const seen = this.warned.get(msg) ?? { tools: new Set<string>() };
    this.warned.set(msg, seen);
    if (seen.tools.has(t.id)) return;
    seen.tools.add(t.id);
    const edited = t.kind !== 'execute';
    const what = didWhat(t, d);
    const text = `⚠ ${profile.name}은(는) 의견만 내는 역할인데 파일을 ${edited ? '고쳤어요' : '바꿨을 수도 있어요'}.`;
    const said = seen.notice;
    if (!said || !this.messages.includes(said)) {
      seen.notice = this.system(text, false, undefined, clip(what));
      return;
    }
    if (edited) said.text = text;
    if (!said.detail?.endsWith('…')) said.detail = clip(`${said.detail ?? ''}\n${what}`.trim());
    this.emitMessage(said);
  }

  /** Tells the user of a request an advisor was refused; those in a row are one notice. */
  private sayRefused(profile: AgentProfile, ask: PermissionAsk): void {
    const what = ask.command?.trim() || ask.title;
    const r = this.refused;
    if (!r || r.by !== profile.id || this.messages.at(-1) !== r.notice) {
      this.refused = { by: profile.id, times: 1, notice: this.system(`${profile.name}은(는) 의견만 내는 역할이라 요청 하나를 거절했어요.`, false, undefined, clip(what)) };
      return;
    }
    r.notice.text = `${profile.name}은(는) 의견만 내는 역할이라 요청 ${++r.times}개를 거절했어요.`;
    if (!r.notice.detail?.endsWith('…')) r.notice.detail = clip(`${r.notice.detail ?? ''}\n${what}`.trim());
    this.emitMessage(r.notice);
  }

  /**
   * What a lasting yes would cover for a request, or undefined when it can't be offered: its commands until the answer
   * (or task) ends, where a program the app doesn't know is asked about once, the edits of files in the working folder
   * (but not .git, an agent's own settings and the like), else the very same request. Commands that delete, send,
   * install and the like are asked every time. The app keeps it, and tells the agent only "this once": an agent that is
   * told "always" keeps that for its whole session, and would go on without asking as an advisor too (Grok Build and
   * Kimi Code ran commands so in their plan mode).
   */
  private standing(profile: AgentProfile, ask: PermissionAsk, read: CommandReading | undefined, taskId?: string): { keys: string[]; option: PermissionOption } | undefined {
    // Two ways to say yes, or a change of the agent's mode: a choice, not a permission.
    if (ask.kind === 'switch_mode' || ask.options.filter((o) => o.kind === 'allow_once').length !== 1) return undefined;
    if (ask.options.some((o) => o.optionId === ALWAYS) || read?.careful.length || ask.kind === 'delete') return undefined;
    if (ask.command !== undefined) {
      const run = runKey(profile.id, taskId);
      const what = taskId ? '작업' : '답';
      const odd = read?.unknown ?? [];
      return {
        keys: [run, ...odd.map((u) => `${run}\0${u}`)],
        option: {
          optionId: ALWAYS,
          name: `이 ${what}이 끝날 때까지 허용`,
          kind: 'allow_always',
          hint:
            `이 ${what}이 끝날 때까지 파일 읽기, 시험, 빌드처럼 앱이 아는 명령은 묻지 않고 실행해요.${odd.length ? ' 이 카드에 적힌 모르는 것도 다시 묻지 않아요.' : ''} ` +
            '앱이 모르는 프로그램은 처음 한 번 묻고, 파일 삭제, 밖으로 보내기, 설치처럼 조심할 명령은 매번 물어요.',
        },
      };
    }
    const who = `${profile.id}\0${taskId ?? ''}\0`;
    const until = `${taskId ? '이 작업이 끝나거나' : '새 대화를 시작하거나'} 앱을 끄면 다시 물어요. 자문일 때는 허용하지 않아요.`;
    const option = (name: string, hint: string): PermissionOption => ({ optionId: ALWAYS, name, kind: 'allow_always', hint: `${hint} ${until}` });
    if (ask.kind === 'edit') {
      const root = this.folderOf(taskId);
      if (!root || !ask.paths?.length || !ask.paths.every((p) => plainFile(root, p))) return undefined;
      return { keys: [`${who}edit`], option: option('파일 수정은 계속 허용', '이 AI가 작업 폴더의 파일을 고칠 때 묻지 않아요(이름이 점으로 시작하는 건 빼고요).') };
    }
    // Only where the agent offers it too. Without its details, or with them cut short, another request could look the same.
    if (!ask.options.some((o) => o.kind === 'allow_always') || !ask.raw || !ask.detail || ask.detail.length > MAX_INPUT) return undefined;
    return { keys: [who + JSON.stringify([ask.kind, ask.title, ask.detail, ask.raw, ask.paths, ask.mcpServer])], option: option('똑같은 요청은 계속 허용', '이 AI가 이것과 똑같은 요청을 할 때 묻지 않아요.') };
  }

  private folderOf(taskId?: string): string | undefined {
    const task = taskId ? this.tasks.find((t) => t.id === taskId) : undefined;
    return taskId ? task && taskDir(task) : this.projectDir;
  }

  /** What a card says of a request: what the agent wants, what for, and what the app found in it. */
  private cardOf(ask: PermissionAsk, read: CommandReading | undefined, taskId?: string): Omit<PermissionRequestInfo, 'id' | 'agentId' | 'options'> {
    const base = { taskId, title: ask.title, kind: ask.kind, ...(ask.sub === undefined ? {} : { sub: ask.sub }) };
    const careful = !!read?.careful.length || ask.kind === 'delete';
    if (ask.command !== undefined && read)
      return { ...base, detail: ask.beside, command: ask.command, wants: read.wants, about: ask.about ?? read.summary, said: !!ask.about, facts: read.facts, careful };
    const wants = ask.mcpServer ? `${ask.mcpServer} 도구를 쓰려고 해요` : (read?.wants ?? WANTS[ask.kind ?? ''] ?? '도구를 쓰려고 해요');
    const root = this.folderOf(taskId);
    if (!root || !ask.paths?.length || !['edit', 'delete', 'move'].includes(ask.kind ?? '')) return { ...base, detail: ask.detail, wants, facts: read?.facts, careful };
    const files = [...new Set(ask.paths.map((p) => path.resolve(root, p)))];
    const names = files.map((f) => (within(root, f) && path.relative(root, f)) || f);
    const facts: PermissionFact[] = files.some((f) => !within(root, f)) ? [{ level: 'careful', text: '작업 폴더 밖이에요' }] : [];
    return { ...base, detail: ask.detail, wants, about: names.slice(0, 3).join(', ') + (names.length > 3 ? ` 외 ${names.length - 3}개` : ''), facts, careful };
  }

  private async decidePermission(profile: AgentProfile, role: Role, ask: PermissionAsk, taskId?: string): Promise<string | null> {
    const turn = this.turn;
    const choice = await this.permissionFor(profile, role, ask, taskId);
    const yes = ask.options.find((o) => o.optionId === choice)?.kind.startsWith('allow');
    // A task has a folder of its own.
    if (!yes || taskId || !turn || !this.mayChange(ask) || (await this.takeFiles(turn))) return choice;
    return null;
  }

  /** Whether what is asked for may change the project's files. A mode the agent goes on in may let it do so without asking. */
  private mayChange(ask: PermissionAsk): boolean {
    const kind = ask.kind ?? 'other';
    if (['edit', 'delete', 'move'].includes(kind)) return true;
    if (ask.mcpServer || ['read', 'search', 'fetch', 'think'].includes(kind)) return false;
    const command = ask.command ?? (kind === 'execute' ? (ask.detail ?? ask.title) : undefined);
    return command === undefined || !onlyReads(command, this.projectDir);
  }

  private async permissionFor(profile: AgentProfile, role: Role, ask: PermissionAsk, taskId?: string): Promise<string | null> {
    // Never the agent's own "always": how far that goes is the agent's to say, so only the user can choose it.
    const allow = ask.options.find((o) => o.kind === 'allow_once');
    const reject = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind.startsWith('reject'));
    // Ai-De's own tools (ask_agent, list_agents) only talk to the room; any role may use them.
    if (ask.mcpServer === BRIDGE_SERVER && allow) return allow.optionId;
    if (role === 'advisor') {
      // Not for a job's reviews, which go on out of sight.
      if (!taskId) this.sayRefused(profile, ask);
      return reject?.optionId ?? null;
    }
    const kind = ask.kind ?? 'other';
    if (allow && ['read', 'search', 'fetch', 'think'].includes(kind)) return allow.optionId;
    if (allow && kind === 'edit' && this.settings.autoApproveEdits) return allow.optionId;
    if (allow && kind === 'execute' && this.settings.autoApproveCommands) return allow.optionId;
    const whole = ask.command ?? (kind === 'execute' && !ask.mcpServer ? (ask.detail ?? ask.title) : undefined);
    const read = whole === undefined ? undefined : readCommand(whole, this.folderOf(taskId) ?? this.projectDir, tempDirs(), ask.beside);
    const always = this.standing(profile, ask, read, taskId);
    const covered = (keys?: string[]) => !!keys && keys.every((k) => this.allowed.has(k));
    if (allow && covered(always?.keys)) return allow.optionId;
    // The agent's own "always" is left out where there is a "once" to give instead.
    const options = allow && kind !== 'switch_mode' ? ask.options.filter((o) => o.kind !== 'allow_always') : [...ask.options];
    if (always) options.splice(options.indexOf(allow!) + 1, 0, always.option);
    const id = randomUUID();
    const info: PermissionRequestInfo = { id, agentId: profile.id, ...this.cardOf(ask, read, taskId), options };
    return new Promise<string | null>((done) => {
      const resolve = (choice: string | null) => {
        if (choice !== ALWAYS || !always) return done(choice);
        for (const k of always.keys) this.allowed.add(k);
        done(allow!.optionId);
        // Others it asked at the same time that this covers too.
        for (const [other, p] of [...this.permissions]) if (covered(p.keys)) this.answerPermission(other, ALWAYS);
      };
      this.permissions.set(id, { info, resolve, keys: always?.keys });
      this.emitPermissions();
    });
  }

  // ---------------------------------------------------------------- what the leader splits (jobs.ts)

  private jobHost(): JobHost {
    const task = (t: TaskInfo) => this.jobs.of(t)?.job.state === 'work';
    const inProject = (t: TaskInfo, files: string[]) => (t.sub ? files.map((f) => G.under(`${t.sub}/`, f) ?? f) : files);
    return {
      settings: () => this.settings,
      members: () => this.members(),
      agent: (id) => this.forJob(id),
      leaderId: () => this.leaderId(),
      messages: () => this.messages,
      tasks: () => this.tasks,
      add: (m) => this.addMessage(m),
      changed: (m) => this.emitMessage(m, true),
      tasksChanged: () => this.emitTasks(),
      say: (text) => void this.system(text, true),
      callLeader: (id, note) => {
        this.hopsLeft = this.settings.maxHops;
        this.reviewsLeft = MAX_REVIEWS;
        this.queue.push({ agentId: id, askedBy: 'user', note });
        this.emitStatus();
        void this.pump();
      },
      dirty: () => G.changedPaths(this.projectDir),
      offerCheck: () => this.offerCheck(),
      takeCheck: (offer) => {
        const own = this.settings.hooks ?? EMPTY_HOOKS;
        if (!own.check) this.updateSettings({ hooks: { ...own, setup: own.setup || offer.setup, check: offer.check } });
      },
      uncommitted: () => G.changedInside(this.projectDir),
      commitProject: async () => {
        const alone = () => {
          const other = this.folder.editing;
          if (other && other !== this) throw new Error(`「${other.title()}」 세션이 파일을 고치는 중이라 지금 커밋하면 고치다 만 것이 들어가요. 끝난 뒤에 시작해 주세요.`);
        };
        const vet = (files: string[]) => {
          const out = this.opts.leadsOut?.(files) ?? [];
          if (out.length) throw new Error(`다른 곳으로 이어지는 폴더가 있어서 커밋하지 않았어요: ${out.slice(0, 5).join(', ')}. .gitignore에 넣거나 「변경」 탭에서 골라 커밋해 주세요.`);
          const risky = this.opts.risky?.(files) ?? [];
          if (risky.length) throw new Error(`비밀값이 들어 있을 수 있는 파일이 있어서 커밋하지 않았어요: ${risky.slice(0, 5).join(', ')}. .gitignore에 넣거나 「변경」 탭에서 골라 커밋해 주세요.`);
        };
        // Said at once, and looked at again when its turn has come: a merge or its command may take minutes.
        alone();
        vet(await G.changedInside(this.projectDir));
        await this.inMergeOrder('커밋', async () => (alone(), G.commitFolder(this.projectDir, 'Ai-De: 나눠서 작업하기 전 상태', vet)));
      },
      head: () => G.headCommit(this.projectDir),
      start: (j, p) => this.startPart(j, p),
      again: async (t, text, by) => {
        await this.runEnded(t);
        if (!task(t)) return;
        this.notDiscarding(t);
        if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
        this.queueFollowUp(t, { text: text.slice(0, 20000), by, from: t.status as TaskFollowUp['from'] });
      },
      over: (t) => this.forgetAllowed(t.agentId, t.id),
      tip: (t) => this.tipInFolder(t),
      edited: (t) => this.edited(t),
      canGoOn: (t) => (t.status === 'failed' || t.status === 'cancelled') && !t.unready && existsSync(t.worktree) && !!this.keepOf(t),
      halt: async (t) => {
        const aside = this.asides.get(t.id);
        aside?.halt.abort();
        await this.cancelTask(t.id);
        await this.stopTaskHook(t.id);
        await this.taskDrivers.get(t.id)?.cancel();
        await this.taskRuns.get(t.id)?.catch(() => undefined);
        await aside?.run.catch(() => undefined);
      },
      check: async (t, command) => {
        // Changes made in the folder by hand are in no commit, and so not in what goes on from here.
        let alone = false;
        const r = await this.runCheck(t, command, async () => ((alone = await this.edited(t)) ? this.tipInFolder(t) : undefined));
        return { ...r, alone };
      },
      ask: async (agentId, t, prompt) => {
        await this.runEnded(t);
        if (!task(t) || this.disposed) throw new Error('중단했어요');
        const halt = new AbortController();
        const aside = { halt, run: this.askAside(agentId, t, prompt, halt.signal) };
        this.asides.set(t.id, aside);
        try {
          return await aside.run;
        } finally {
          if (this.asides.get(t.id) === aside) this.asides.delete(t.id);
        }
      },
      diff: async (t) => {
        const from = (t.takes && !t.clashed && t.joined) || t.baseCommit;
        return { diff: await G.diffRange(this.projectDir, from, t.branch), files: inProject(t, await G.namesBetween(this.projectDir, from, t.branch)) };
      },
      since: (t, commit) => G.diffRange(this.projectDir, commit, t.branch),
      files: (t) => G.namesBetween(this.projectDir, t.baseCommit, t.branch),
      latest: async (t) => {
        if (!this.worker(t)?.enabled) throw new Error(`@${t.agentId} 연결이 끊겨 있어요. 다시 연결한 뒤에 합쳐 주세요.`);
        const state = this.jobs.of(t)?.job.state;
        await this.runEnded(t);
        this.lock(t, 'sync');
        this.emitTasks();
        let r: { head: string; conflicts?: string[] };
        try {
          r = await this.takeLatest(t, `Ai-De: ${t.title}에 프로젝트 최신 커밋 반영`);
          // What the leader adds from here on is what its next review is about.
          if (!r.conflicts) {
            t.joined = await G.headCommit(t.worktree);
            t.clashed = undefined;
          }
          // Stopped or thrown away meanwhile: nobody resolves it, and the folder is as it was.
          else if (!state || this.jobs.of(t)?.job.state !== state) {
            await this.takeBackMerge(t);
            throw new Error('중단했어요');
          }
        } finally {
          t.stage = undefined;
          this.emitTasks();
        }
        if (r.conflicts) this.queueFollowUp(t, { text: '', from: 'done', sync: { head: r.head, files: r.conflicts } });
        return !r.conflicts;
      },
      merge: (t, opts, begin) =>
        this.mergeTask(t.id, { ...opts, skipCheck: true, begin }, true).then(
          () => true,
          (e) => {
            if (e?.code === MOVED) return false;
            throw e;
          },
        ),
      settle: async (t) => {
        await this.runEnded(t);
        // Undefined when git can't tell: then it may hold something.
        const left = await this.uncommitted(t).catch(() => undefined);
        if (left?.length !== 0 || (await G.hasUnmerged(this.projectDir, t.worktree, t.branch))) {
          t.job = undefined;
          t.note = `합치지 않은 ${left?.length && left.every((x) => x.ignored) ? `파일이 작업 폴더에 남아 있어서 (${namesOf(left)})` : '수정이 작업 폴더에 남아 있어서'} 지우지 않았어요. 필요한 것을 옮긴 뒤에 폐기해 주세요.`;
          return this.emitTasks();
        }
        const stays = await this.removeTaskFolder(t);
        t.status = 'merged';
        this.emitTasks();
        this.noteLeftover(t, stays);
      },
      discard: (t) => this.discardTask(t.id, true),
      startTasks: () => this.startQueuedTasks(),
    };
  }

  private async startPart(j: Job, p: JobPart): Promise<void> {
    const whole = p === j.whole;
    const baseBranch = await G.currentBranch(this.projectDir).catch(() => undefined);
    const sub = (await G.prefixOf(this.projectDir)).replace(/\/$/, '') || undefined;
    if (j.state !== 'work' || this.disposed) throw new Error('중단했어요');
    const takes = whole
      ? j.parts.flatMap((x) => {
          const t = x.state === 'passed' ? this.tasks.find((y) => y.id === x.taskId) : undefined;
          return t ? [{ branch: t.branch, title: x.title, agentId: x.agentId }] : [];
        })
      : undefined;
    const task = this.newTask(p.agentId, whole ? wholeText(j) : partText(p), j.leaderId, j.base!, { sub, baseBranch, title: whole ? j.title : p.title, takes, job: { id: j.id, title: j.title, ...(whole ? { whole } : {}) } });
    p.taskId = task.id;
    this.emitTasks();
  }

  /** Reviews of a job's parts under way, by the task they are about: each holds the task's folder until it has ended. */
  private asides = new Map<string, { halt: AbortController; run: Promise<string> }>();

  /** One question to an agent about a job's part: a session of its own, reading only, in the part's folder. */
  private async askAside(agentId: string, t: TaskInfo, prompt: string, halted: AbortSignal): Promise<string> {
    const profile = this.forJob(agentId);
    if (!profile) throw new Error('연결이 끊겨 있어요');
    const msg = this.addMessage({ author: agentId, kind: 'text', text: '', streaming: true, taskId: t.id, side: true, review: { authorId: t.agentId, taskId: t.id } });
    let was: G.Held | undefined;
    try {
      // A review runs tests too, and what they leave in the folder is not the user's.
      await workBegins(t.worktree).catch(() => undefined);
      was = await G.heldNow(t.worktree).catch(() => undefined);
      // Stopped meanwhile, when there was no agent yet to stop.
      if (halted.aborted) throw new Error('중단했어요');
      const r = await this.taskSession(profile, t, msg, 'advisor', this.preamble(profile, 'advisor', taskDir(t), this.instructionsFor(profile)) + prompt);
      const cut = !r ? '중단했어요' : cutShort(r.stopReason);
      if (cut) throw new Error(cut);
      if (!r!.words) throw new Error('답이 비어 있어요');
      return r!.words;
    } catch (e: any) {
      msg.kind = 'error';
      sayError(msg, e);
      throw e;
    } finally {
      msg.streaming = false;
      msg.doneTs = Date.now();
      const job = this.jobs.of(t)?.job;
      if (job) this.jobs.spend(job, msg.usage);
      this.emitMessage(msg, true);
      await this.endTaskSession(t);
      const changed = was && !this.warned.get(msg)?.notice ? await G.changedSince(t.worktree, was).catch(() => []) : [];
      if (changed.length) this.system(`⚠ ${profile.name}이(가) 리뷰하는 동안 작업 폴더의 파일이 바뀌었어요.`, false, undefined, clip(changed.join('\n')));
      await workEnds(t.worktree).catch(() => undefined);
    }
  }

  /** One prompt to an agent in a task's folder, in a new session. What it said after its last tool call comes back. */
  private async taskSession(profile: AgentProfile, task: TaskInfo, msg: ChatMessage, role: 'worker' | 'advisor', prompt: string): Promise<{ stopReason: string; words: string } | undefined> {
    // Closed while the task's folder was made ready: a program started now would be nobody's.
    if (this.disposed) return undefined;
    const driver = this.opts.createDriver(profile, taskDir(task), (line) => this.emit({ type: 'agent-log', agentId: profile.id, line: `[#${task.id}] ${line}` }), { taskId: task.id });
    this.taskDrivers.set(task.id, driver);
    await driver.setRole(role);
    if (taskEnded(task)) return undefined;
    const begin = msg.text.length;
    let said = begin;
    const r = await driver.prompt(prompt, {
      onText: this.textInto(msg),
      onTool: (t, d) => {
        if (!msg.tools?.some((x) => x.id === t.id)) said = msg.text.length;
        this.trackTool(msg, t, d);
        // A review reads with commands too, and goes on out of sight: one that only looks is not worth a word in the conversation.
        this.checkAdvisorTool(profile, role, msg, t, d, taskDir(task));
        this.emitMessage(msg);
        // An edit may make this task share a file with another one.
        if (t.status === 'completed' && (t.kind === 'edit' || t.kind === 'delete' || t.kind === 'move')) this.scheduleOverlaps(3000);
      },
      ...this.progressEvents(msg),
      onPermission: (ask) => this.decidePermission(profile, role, ask, task.id),
      // A card it left has nobody to answer any more, while its work is committed.
    }).finally(() => this.dropPermissions((p) => p.taskId === task.id));
    return { stopReason: r.stopReason, words: msg.text.slice(said).trim() || msg.text.slice(begin).trim() };
  }

  private async endTaskSession(t: TaskInfo): Promise<void> {
    const d = this.taskDrivers.get(t.id);
    this.taskDrivers.delete(t.id);
    await d?.dispose();
  }

  /**
   * Takes the parts of a job into the folder of its whole, one after the other. It comes before the setup command: a merge
   * needs the tree clean, and what setup changes would be in its way. Where two parts don't fit, the leader resolves it.
   */
  private async joinParts(t: TaskInfo, profile: AgentProfile, msg: ChatMessage): Promise<void> {
    const clashed = new Set<string>();
    for (const x of t.takes ?? []) {
      if (taskEnded(t)) return;
      const r = await G.mergeInto(t.worktree, x.branch, `Ai-De: ${x.title} (@${x.agentId})`, profile.name);
      if (r.ok) continue;
      if (!r.conflicts.length) throw shortError(`「${x.title}」 결과를 합치지 못했어요.`, r.output.slice(0, 1500));
      const s = await this.taskSession(
        profile,
        t,
        msg,
        'worker',
        `${this.preamble(profile, 'worker', taskDir(t), this.instructionsFor(profile))}[작업 #${t.id}]\n${t.description}\n\n` +
          `[충돌 해결 요청] 나눠서 한 작업들을 이 폴더에 하나씩 합치다가 「${x.title}」(@${x.agentId})에서 충돌이 났어. 충돌한 파일: ${r.conflicts.join(', ')}\n${RESOLVE} 다른 일은 아직 하지 마. 다 합친 다음에 다시 부를게.`,
      );
      await this.endTaskSession(t);
      if (!s || taskEnded(t)) return;
      const cut = cutShort(s.stopReason);
      if (cut) throw new Error(cut);
      const left = await G.conflictMarkers(t.worktree, r.conflicts);
      if (left.length) throw new Error(`합치다가 난 충돌이 남아 있어요: ${left.join(', ')}`);
      await G.commitAll(t.worktree, `Ai-De: ${x.title} (@${x.agentId}), 충돌 해결`, profile.name, { keep: this.keepOf(t) });
      for (const f of r.conflicts) clashed.add(f);
    }
    if (clashed.size) t.clashed = [...clashed];
    t.joined = await G.headCommit(t.worktree);
  }

  /** News of a task in the conversation. A job's parts have none: its card shows how they go. */
  private say(t: TaskInfo, text: string, share = false, detail?: string): void {
    if (!t.job) this.system(text, share, t.id, detail);
  }

  /** The card decides about a job's tasks. */
  private notInJob(t: TaskInfo): void {
    if (t.job) throw new Error(`「${t.job.title}」에서 나눠 맡긴 작업이에요. 그 일을 맡긴 대화의 카드에서 정해 주세요.`);
  }

  // ---------------------------------------------------------------- parallel tasks

  /** One task per agent; with several agents they share a group, each on its own branch, and the user keeps one. */
  async createTasks(agentIds: string[], description: string, createdBy: string): Promise<TaskInfo[]> {
    const ids = [...new Set(agentIds)];
    if (ids.length <= 1) {
      const t = await this.createTask(ids[0] ?? '', description, createdBy);
      return t ? [t] : [];
    }
    const group = shortId();
    const out: TaskInfo[] = [];
    for (const id of ids) {
      const t = await this.createTask(id, description, createdBy, group);
      if (t) out.push(t);
    }
    if (out.length > 1)
      this.system(
        `같은 일을 ${out.map((t) => `@${t.agentId}(#${t.id})`).join(', ')}에게 따로 맡겼어요: ${out[0].title}\n모두 끝나면 작업 탭에서 결과를 비교하고, 하나를 골라 「이걸로 병합」을 누르면 나머지는 폐기돼요.`,
        true,
      );
    return out;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Starts the schedules whose time has come today (checked every 30 s). A time missed by more than 10 minutes is skipped. */
  async runDueSchedules(): Promise<void> {
    if (this.disposed || this.schedulesRunning || this.opts.open?.() === false) return;
    this.schedulesRunning = true;
    try {
      const now = this.now();
      for (const s of this.settings.schedules ?? []) {
        if (!s.enabled) continue;
        const slot = slotOf(s, now);
        if (slot === undefined || now < slot || (s.lastRun ?? 0) >= slot || now - slot > SCHEDULE_GRACE_MS) continue;
        await this.startSchedule(s, now);
      }
    } finally {
      this.schedulesRunning = false;
    }
  }

  /** 「지금 실행」: a schedule's tasks now, whatever its time. */
  async runScheduleNow(id: string): Promise<TaskInfo[]> {
    const s = this.settings.schedules?.find((x) => x.id === id);
    if (!s) throw new Error('예약을 찾을 수 없어요');
    return this.startSchedule(s, this.now(), true);
  }

  /** Once at a time: its time may come as the user clicks, and a button gets clicked twice. */
  private startSchedule(s: TaskSchedule, now: number, manual = false): Promise<TaskInfo[]> {
    const under = this.schedulesStarting.get(s.id);
    if (under) return under;
    const run = this.scheduleTasks(s, now, manual).finally(() => this.schedulesStarting.delete(s.id));
    this.schedulesStarting.set(s.id, run);
    return run;
  }

  private async scheduleTasks(s: TaskSchedule, now: number, manual: boolean): Promise<TaskInfo[]> {
    s.lastRun = now;
    this.emit({ type: 'settings', settings: this.settings });
    this.schedulePersist();
    const author = SCHEDULE_AUTHOR + s.id;
    // The last run's tasks still going: a second set would do the same work on top of them.
    const going = this.tasks.filter((t) => t.createdBy === author && (t.status === 'queued' || t.status === 'running'));
    if (going.length) {
      this.system(`예약 「${s.name}」: 지난번 작업(#${going.map((t) => t.id).join(', #')})이 아직 진행 중이라 이번은 건너뛰었어요.`, true);
      return [];
    }
    const on = new Set(this.connected());
    const agents = s.agentIds.filter((id) => on.has(id));
    if (!agents.length) {
      this.system(`예약 「${s.name}」: 맡길 AI(${s.agentIds.map((a) => `@${a}`).join(', ')})가 연결돼 있지 않아서 건너뛰었어요.`, true);
      return [];
    }
    this.system(manual ? `예약 「${s.name}」을 지금 실행해요.` : `예약 「${s.name}」을 실행해요 (${s.time}).`, true);
    return this.createTasks(agents, s.description, author);
  }

  /** Looks again whether the project is a git repository (after the window made it one). */
  async recheckGit(): Promise<void> {
    this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
  }

  async createTask(agentId: string, description: string, createdBy: string, group?: string): Promise<TaskInfo | undefined> {
    return this.accept(() => this.enqueueTask(agentId, description, createdBy, group));
  }

  private async enqueueTask(agentId: string, description: string, createdBy: string, group?: string): Promise<TaskInfo | undefined> {
    if (this.disposed) return undefined;
    const profile = this.profile(agentId);
    if (!profile || !profile.enabled) {
      this.system(`작업을 만들 수 없어요: @${agentId} AI가 연결돼 있지 않아요.`);
      return undefined;
    }
    if (!this.gitRepo) this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
    if (!this.gitRepo) {
      this.system('병렬 작업은 git 저장소에서만 쓸 수 있어요. 프로젝트 폴더에서 git init 후 커밋을 하나 만들어 주세요.');
      return undefined;
    }
    const base = await G.headCommit(this.projectDir);
    if (!base) {
      this.system('병렬 작업을 하려면 커밋이 최소 하나 있어야 해요.');
      return undefined;
    }
    // The worktree starts from the last commit: edits not committed yet are not in it.
    const dirty = await G.hasChanges(this.projectDir).catch(() => false);
    const baseBranch = await G.currentBranch(this.projectDir).catch(() => undefined);
    const sub = (await G.prefixOf(this.projectDir)).replace(/\/$/, '') || undefined;
    // The app is closing: nobody is left to run it.
    if (this.disposed) return undefined;
    const task = this.newTask(agentId, description, createdBy, base, { sub, group, baseBranch });
    const id = task.id;
    this.emitTasks();
    this.system(
      `작업 #${id}을 @${agentId}에게 맡겼어요: ${task.title}` +
        (dirty ? '\n⚠ 프로젝트에 아직 커밋하지 않은 변경이 있어요. 작업은 마지막 커밋에서 시작해서 그 변경은 작업 폴더에 없어요. 필요하면 먼저 커밋해 주세요.' : ''),
      true,
      id,
    );
    this.startQueuedTasks();
    return task;
  }

  /** Puts a task in line; it starts when there is room for it. */
  private newTask(agentId: string, description: string, createdBy: string, baseCommit: string, more: Partial<TaskInfo>): TaskInfo {
    const id = shortId();
    const task: TaskInfo = {
      id,
      agentId,
      title: description.split(/\r?\n/)[0].slice(0, 80),
      description,
      status: 'queued',
      branch: `ai-de/${agentId}-${id}`,
      worktree: path.join(this.opts.worktreeRoot, id),
      baseCommit,
      createdAt: Date.now(),
      createdBy,
      session: this.opts.sessionId,
      ...this.ownOf(agentId),
      ...more,
    };
    this.tasks.push(task);
    return task;
  }

  /** The limit is the project's: a place that is free now may be for a task of another session. */
  private startQueuedTasks(): void {
    for (const s of [...this.folder.sessions]) s.startOwnTasks();
  }

  taskSlots(): number {
    return this.jobs.slots();
  }

  startOwnTasks(): void {
    if (this.disposed) return;
    // A review or a check of a job's part takes an agent or the machine as a task does.
    let running = this.tasks.filter((t) => t.status === 'running').length;
    for (const s of this.folder.sessions) running += s.taskSlots();
    const most = this.settings.maxConcurrentTasks;
    for (const t of this.tasks) {
      if (t.status !== 'queued' || !this.mine(t)) continue;
      if (!this.worker(t)?.enabled) {
        void this.endWithoutAgent(t);
        continue;
      }
      // The user said yes to so many at once: a job's parts don't wait for each other, unless fewer are wanted on purpose.
      if (running >= (t.job && most >= DEFAULT_SETTINGS.maxConcurrentTasks ? Math.max(most, PARTS_AT_ONCE) : most)) continue;
      running++;
      const run: Promise<void> = this.runTask(t).finally(() => {
        if (this.taskRuns.get(t.id) === run) this.taskRuns.delete(t.id);
      });
      this.taskRuns.set(t.id, run);
    }
  }

  /**
   * A waiting task whose agent was deleted or disconnected: nobody can start it, and left waiting it would keep the app
   * busy for ever.
   */
  private async endWithoutAgent(t: TaskInfo): Promise<void> {
    const why = this.worker(t) ? `맡은 AI(@${t.agentId})의 연결이 끊겨 있어서 시작하지 못했어요.` : `맡은 AI(@${t.agentId})가 목록에 없어서 시작하지 못했어요.`;
    const f = t.followUp;
    if (f) {
      const left = await this.dropFollowUp(t, f);
      t.note = `${f.sync ? '최신 반영' : '후속 지시'}: ${why} 작업은 그 전 그대로예요.${left}`;
      this.emitTasks();
      this.say(t, `작업 #${t.id} ${t.note}`, true);
      return this.jobs.ended(t, { error: why });
    }
    t.status = 'failed';
    t.error = why;
    t.errorDetail = undefined;
    this.emitTasks();
    this.say(t, `작업 #${t.id} 실패: ${why}`, true);
    this.jobs.ended(t, { error: why });
  }

  /** A follow-up that never started: the task is as it was before it. Returns what takeBackMerge says. */
  private async dropFollowUp(t: TaskInfo, f: TaskFollowUp): Promise<string> {
    t.followUp = undefined;
    t.status = f.from;
    if (!f.sync) {
      this.emitTasks();
      return '';
    }
    // A sync waiting for its agent left a merge with conflicts in the folder: take it back, the task locked till then.
    this.lock(t, 'sync');
    this.emitTasks();
    try {
      return await this.takeBackMerge(t);
    } finally {
      t.stage = undefined;
      this.emitTasks();
      this.scheduleOverlaps();
    }
  }

  /**
   * Takes back a merge the app began in a task's folder. Returns '' when the folder is as it was, else a sentence for the
   * user: the merge is still there, and `mergeLeft` has it tried again before the folder is used.
   */
  private async takeBackMerge(t: TaskInfo): Promise<string> {
    const left = existsSync(t.worktree) ? await G.abortMerge(t.worktree).catch((e: any) => String(e?.message ?? e)) : undefined;
    t.mergeLeft = left ? true : undefined;
    if (!left) return '';
    return ` ⚠ 작업 폴더에서 하던 병합을 취소하지 못해서 아직 남아 있어요 (${firstLine(left, 200)}). 그 폴더의 파일을 쓰는 프로그램을 닫아 주세요. 다음에 후속 지시나 최신 반영을 하면 먼저 다시 취소해 볼게요.`;
  }

  /** Before a task's folder is used again: a merge that could not be taken back earlier has to go first. */
  private async clearMergeLeft(t: TaskInfo): Promise<void> {
    if (!t.mergeLeft) return;
    const left = await this.takeBackMerge(t);
    if (left) throw new Error(left.trim());
  }

  private async runTask(task: TaskInfo): Promise<void> {
    Object.assign(task, this.ownOf(task.agentId));
    const profile = this.worker(task);
    if (!profile?.enabled) return this.endWithoutAgent(task);
    // A follow-up works again in the folder the task already has.
    const f = task.followUp;
    task.status = 'running';
    task.runs = (task.runs ?? 0) + 1;
    task.note = undefined;
    this.emitTasks();
    const at = this.jobs.of(task);
    const msg = this.addMessage({ author: profile.id, kind: 'text', text: '', streaming: true, taskId: task.id, ...(at ? { side: true } : {}) });
    let failure: { text: string; detail?: string } | undefined;
    let was: string | undefined;
    try {
      if (!f) {
        mkdirSync(this.opts.worktreeRoot, { recursive: true });
        await G.createWorktree(this.projectDir, task.worktree, task.branch, task.baseCommit);
        // Written down at once: a stopped task knows that nothing came from setup, even after a restart.
        await this.saveKeep(task, new Map());
        await newFolder(task.worktree);
        // A project folder with nothing committed yet is not in the copy.
        if (task.sub) mkdirSync(taskDir(task), { recursive: true });
        // Cancelled or discarded while the worktree was being made: don't start the agent (discard's cleanup may have run too early).
        if (this.disposed || taskEnded(task)) {
          if ((task.status as string) === 'discarded') this.noteLeftover(task, await this.removeTaskFolder(task));
          return;
        }
        if (task.takes) await this.joinParts(task, profile, msg);
        if (this.disposed || taskEnded(task) || !(await this.prepareTask(task))) {
          if ((task.status as string) === 'discarded') this.noteLeftover(task, await this.removeTaskFolder(task));
          return;
        }
      } else {
        if (!existsSync(task.worktree)) throw new Error(`작업 폴더가 없어요: ${task.worktree}`);
        was = await G.branchTip(this.projectDir, task.branch).catch(() => undefined);
        await this.clearMergeLeft(task);
        // A done task from an earlier version has no list: what its commit left behind is what setup made.
        if (!this.keepOf(task)) {
          if (f.from !== 'done') throw new Error('준비로 생긴 파일 목록이 없어서 후속 지시를 할 수 없어요');
          const left = await G.changedPaths(task.worktree);
          await this.saveKeep(task, await G.fingerprints(task.worktree, left));
        }
        await workBegins(task.worktree).catch(() => undefined);
      }
      const cwd = taskDir(task);
      const prompt = f
        ? this.followUpPrompt(profile, task, f)
        : this.preamble(profile, 'worker', cwd, this.instructionsFor(profile)) +
          `[작업 #${task.id}] (요청: ${this.label(task.createdBy)})\n${task.description}\n\n` +
          this.otherTasksNote(task) +
          (at
            ? at.part === at.job.whole
              ? wholeBrief(this.settings.hooks?.check || undefined)
              : workBrief(at.job, at.part, cwd)
            : `이 작업 폴더(${cwd})에서만 작업해. 끝나면 바꾼 내용을 3줄 이내로 요약해. git 커밋은 Ai-De가 대신 하니 하지 않아도 돼.`);
      const r = await this.taskSession(profile, task, msg, 'worker', prompt);
      if (!r || taskEnded(task)) return;
      // Of a job's part: what it says at the end, for the card. The whole's goes into the conversation.
      const summary = at ? r.words.slice(0, 4000) : msg.text.trim().slice(-800);
      // Half a piece of work is not a finished task: it is not committed, and a follow-up goes on from it.
      const cut = cutShort(r.stopReason);
      if (cut) {
        task.summary = summary;
        throw new Error(`${cut} 여기까지 바꾼 내용은 작업 폴더에 있어요. 후속 지시로 이어서 하게 할 수 있어요.`);
      }
      // A conflict left unresolved would go into the branch as it is, markers and all.
      if (f?.sync) {
        const left = await G.conflictMarkers(task.worktree, f.sync.files);
        if (left.length) throw new Error(`충돌 표시가 남아 있는 파일이 있어서 커밋하지 않았어요: ${left.join(', ')}`);
      }
      // An agent may have made a branch of its own there: committed to that, the work would be in no merge.
      if (!(await G.takeBranchBack(task.worktree, task.branch)))
        throw new Error(`작업 폴더에 작업 브랜치(${task.branch})가 아닌 다른 것이 꺼내져 있어서 커밋하지 않았어요. 바꾼 내용은 작업 폴더에 있어요. 거기 터미널에서 git switch ${task.branch} 를 실행한 뒤 후속 지시로 이어 가 주세요.`);
      const what = f?.sync ? `최신 반영: ${task.title}` : f ? `후속: ${firstLine(f.text) || task.title}` : task.title;
      // Asked for, or meant: the line endings stay as the agent left them.
      const ends = asksLineEnds(`${task.description}\n${f?.text ?? ''}`) || saysLineEnds(summary);
      await G.commitAll(task.worktree, `Ai-De #${task.id} (${profile.name}): ${what}`, profile.name, { keep: this.keepOf(task), ends });
      // The merge commit is in: from here the task's own changes are those since the commit it took in.
      if (f?.sync) {
        task.baseCommit = f.sync.head;
        // A review of the whole now looks at all of it: the conflicts were in the parts' work too.
        if (task.takes) task.clashed = f.sync.files;
      }
      // Judge by the branch, not by this commit: the agent may have committed its work itself.
      task.diffStat = await G.diffStat(this.projectDir, task.baseCommit, task.branch);
      // Stopped or discarded while the commit ran: no "done", no review of a task that is going away.
      if (taskEnded(task) || this.discarding.has(task.id)) return;
      const committed = !!task.diffStat;
      task.summary = summary;
      task.status = 'done';
      task.error = task.errorDetail = undefined;
      task.note = undefined;
      // The check ran on the commit before this one.
      if (f) task.check = undefined;
      const done = f?.sync ? '최신 반영 완료' : f ? '후속 작업 완료' : '완료';
      this.say(
        task,
        `작업 #${task.id} ${done} (@${profile.id}): ${task.title}\n` +
          (committed ? `변경:\n${task.diffStat}\n\n작업 탭에서 diff를 보고 병합하거나 폐기해 주세요.` : '바뀐 파일이 없어요.') +
          `\n\n요약: ${task.summary}`,
        true,
      );
      // A group is compared by the user; a review of each would cost one more turn per agent.
      if (committed && this.reviewing && !task.group && !task.job) this.reviewTask(task);
    } catch (e: any) {
      if (!taskEnded(task) && !this.discarding.has(task.id)) {
        const why = toldError(e);
        if (f?.from === 'done') failure = why;
        else {
          task.status = 'failed';
          task.error = why.text;
          task.errorDetail = why.detail;
          this.say(task, `작업 #${task.id} 실패: ${why.text}`, true, why.detail);
        }
      }
    } finally {
      msg.streaming = false;
      msg.doneTs = Date.now();
      if (!msg.text.trim()) msg.text = '(응답 없음)';
      this.emitMessage(msg, true);
      addSpent(task, msg);
      // The list is on disk; keepOf reads it again when it is needed.
      this.setupKeep.delete(task.id);
      const stopped = taskEnded(task);
      // A follow-up is a new session: it asks again. Not a part of a job, which the app itself sends back: to the user it is still the same task.
      if (!this.jobs.goesOn(task)) this.forgetAllowed(profile.id, task.id);
      await this.endTaskSession(task);
      await workEnds(task.worktree).catch(() => undefined);
      // A follow-up on a done task that didn't finish leaves the task done, as its last commit has it.
      if (f?.from === 'done' && !this.discarding.has(task.id) && (failure !== undefined || (task.status as TaskInfo['status']) === 'cancelled')) await this.backToDone(task, f, was, failure);
      if (task.followUp === f) task.followUp = undefined;
      this.emitTasks();
      // Before others start: its review comes next, and takes its place.
      this.jobs.ended(task, { stopped, error: failure?.text ?? (task.status === 'failed' ? task.error : undefined), usage: msg.usage });
      this.startQueuedTasks();
      this.scheduleOverlaps();
    }
  }

  /** What an agent gets for a follow-up: a new session, so the task, what it did so far and the request. */
  private followUpPrompt(profile: AgentProfile, t: TaskInfo, f: TaskFollowUp): string {
    const parts = [
      this.preamble(profile, 'worker', taskDir(t), this.instructionsFor(profile)).trimEnd(),
      `[작업 #${t.id}] (요청: ${this.label(t.createdBy)})\n${t.description}`,
      `[지금까지] 이 작업 폴더(${taskDir(t)})에 이 작업의 이전 결과가 이미 있어` +
        (f.from === 'done' ? ' (커밋돼 있어).' : '. 이전 실행이 끝까지 가지 못해서 커밋되지 않은 채로 남아 있어.') +
        (t.summary ? `\n이전 요약: ${t.summary}` : '') +
        (t.diffStat ? `\n지금까지 바뀐 파일:\n${t.diffStat}` : '') +
        (t.error ? `\n이전 실행의 오류: ${[t.error, t.errorDetail].filter(Boolean).join('\n').slice(0, 1500)}` : ''),
    ];
    if (t.check && !t.check.ok) parts.push(`[마지막 병합 전 확인 실패] 명령: ${t.check.command}\n${t.check.output.slice(-3000)}`);
    if (f.sync)
      parts.push(
        `[충돌 해결 요청] 프로젝트의 최신 커밋(${f.sync.head.slice(0, 8)})을 이 브랜치에 합치다가 충돌이 났어. 충돌한 파일: ${f.sync.files.join(', ')}\n` +
          RESOLVE,
      );
    if (f.text) parts.push(`[후속 요청] (요청: ${f.by ? this.label(f.by) : '@user'})\n${f.text}`);
    if (f.comments?.length)
      parts.push(
        '[diff에 단 코멘트]\n' +
          f.comments
            .map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''}${c.side === 'old' ? ' (지운 줄)' : ''}${c.code?.trim() ? ` \`${c.code.trim().slice(0, 160)}\`` : ''}: ${c.text}`)
            .join('\n'),
      );
    const others = this.otherTasksNote(t).trim();
    if (others) parts.push(others);
    const at = this.jobs.of(t);
    parts.push(at ? againBrief(at.part === at.job.whole, decides(at.job, at.part)) : '이 작업 폴더에서만 작업해. 끝나면 이번에 바꾼 내용을 3줄 이내로 요약해. git 커밋은 Ai-De가 대신 하니 하지 않아도 돼.');
    return parts.join('\n\n');
  }

  /**
   * For a worker: the other tasks of the project not merged yet, with the files the finished ones changed, so it stays off
   * them (the merges would conflict) or says when it can't. Tasks doing the same work as this one (its group) are left out.
   */
  private otherTasksNote(self: TaskInfo): string {
    const label: Partial<Record<TaskInfo['status'], string>> = { queued: '대기', running: '진행 중', done: '완료, 병합 전' };
    // A job's parts have been told their files; its whole takes them all in.
    const others = this.tasks.filter((x) => x !== self && !!label[x.status] && (!self.group || x.group !== self.group) && (!self.job || x.job?.id !== self.job.id)).slice(-8);
    if (!others.length) return '';
    const lines = others.map((x) => {
      const files = statFiles(x.diffStat).slice(0, 10);
      return `- #${x.id} @${x.agentId} (${label[x.status]}): ${x.title}${files.length ? ` · 바꾼 파일: ${files.join(', ')}` : ''}`;
    });
    return (
      `[같은 프로젝트의 다른 작업]\n${lines.join('\n')}\n` +
      '이 작업들도 나중에 같은 프로젝트에 병합돼. 네 일에 꼭 필요하지 않으면 그 작업들이 바꾸는 파일은 건드리지 마. 같은 파일을 고쳐야 하면 요약에 그렇다고 적어.\n\n'
    );
  }

  /** A follow-up on a done task that failed or was stopped: the task is done again, its branch as before. */
  private async backToDone(t: TaskInfo, f: TaskFollowUp, was?: string, failure?: { text: string; detail?: string }): Promise<void> {
    // A merge stopped halfway is taken back, so the folder is the branch's last commit again and a new sync can start.
    const left = f.sync ? await this.takeBackMerge(t) : '';
    const why = failure ? `${f.sync ? '최신 반영이' : '후속 지시가'} 실패${f.sync ? '해서 취소' : ''}했어요: ${failure.text}` : `${f.sync ? '최신 반영을' : '후속 지시를'} 중단했어요.`;
    // Stopped too late, or the agent committed by itself: what is there now has not been checked.
    const tip = was && (await G.branchTip(this.projectDir, t.branch).catch(() => undefined));
    const committed = !!tip && tip !== was;
    if (committed) {
      if (f.sync && (await G.isAncestor(this.projectDir, f.sync.head, tip).catch(() => false))) t.baseCommit = f.sync.head;
      t.diffStat = await G.diffStat(this.projectDir, t.baseCommit, t.branch).catch(() => t.diffStat);
      t.check = undefined;
    }
    t.status = 'done';
    t.note = committed
      ? `${why} 그 전에 이미 커밋돼서 작업 브랜치에 새 커밋(${tip!.slice(0, 8)})이 들어 있어요. 병합하기 전에 변경을 확인해 주세요.${left}`
      : f.sync
        ? `${why} 작업은 그 전 그대로예요.${left}`
        : `${why} 마지막 커밋은 그대로이고, 이번에 바꾸다 만 내용은 작업 폴더에만 남아 있어요.`;
    this.say(t, `작업 #${t.id}: ${t.note}`, true, failure?.detail);
  }

  /**
   * Files the task's setup made or copied, as setup left them: they stay out of its commits unless the agent changes them.
   * Kept in the worktree's private git folder, so a restart keeps it and git removes it with the folder. Undefined for a
   * task from an earlier version, which never wrote one.
   */
  private keepOf(t: TaskInfo): Map<string, string> | undefined {
    const mem = this.setupKeep.get(t.id);
    if (mem) return mem;
    const dir = G.worktreeGitDir(t.worktree);
    if (!dir) return undefined;
    try {
      const m = new Map(Object.entries(JSON.parse(readFileSync(path.join(dir, KEEP_FILE), 'utf8')) as Record<string, string>));
      this.setupKeep.set(t.id, m);
      return m;
    } catch {
      return undefined;
    }
  }

  private async saveKeep(t: TaskInfo, m: Map<string, string>): Promise<void> {
    this.setupKeep.set(t.id, m);
    const dir = G.worktreeGitDir(t.worktree);
    // Not written: this session still has it; after a restart a stopped task can't get a follow-up (never a guess).
    if (dir) await fsp.writeFile(path.join(dir, KEEP_FILE), JSON.stringify(Object.fromEntries(m))).catch(() => undefined);
  }

  private async dropKeep(t: TaskInfo): Promise<void> {
    this.setupKeep.delete(t.id);
    const dir = G.worktreeGitDir(t.worktree);
    if (dir) await fsp.rm(path.join(dir, KEEP_FILE), { force: true });
  }

  /** Sends a finished task back to its agent with a request (and comments on its diff); it works in the same folder. */
  async followUpTask(id: string, text: string, comments?: unknown): Promise<void> {
    const t = this.findTask(id);
    this.notInJob(t);
    const ready = () => {
      this.notDiscarding(t);
      if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
      if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') throw new Error('끝난 작업에만 후속 지시를 할 수 있어요');
    };
    ready();
    if (this.taskRuns.has(t.id)) {
      await this.accept(() => this.runEnded(t));
      ready();
    }
    if (t.prUrl) throw new Error('PR을 만든 작업이라 후속 지시를 할 수 없어요. PR에서 이어 가거나 새 작업으로 맡겨 주세요.');
    if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
    if ((await G.currentBranch(t.worktree).catch(() => undefined)) !== t.branch)
      throw new Error(`작업 폴더에 작업 브랜치(${t.branch})가 아닌 다른 것이 꺼내져 있어서 이어서 할 수 없어요. 작업 폴더의 터미널에서 git switch ${t.branch} 를 실행한 뒤 다시 해 주세요.`);
    ready();
    const profile = this.worker(t);
    if (!profile || !profile.enabled) throw new Error(`@${t.agentId} AI가 연결돼 있지 않아요`);
    const list = cleanComments(comments);
    const body = text.trim().slice(0, 20000);
    if (!body && !list.length) throw new Error('후속 지시를 적어 주세요');
    // Without the list of setup's files a commit could take in a copied .env (a stopped task from an earlier version).
    if (t.status !== 'done' && !this.keepOf(t)) throw new Error('이 작업은 준비로 생긴 파일 목록이 없어서 후속 지시를 할 수 없어요. 폐기하고 새 작업으로 맡겨 주세요.');
    this.queueFollowUp(t, { text: body, comments: list.length ? list : undefined, from: t.status as TaskFollowUp['from'] });
    this.system(`작업 #${t.id}에 후속 지시를 보냈어요 (@${t.agentId}): ${firstLine(body, 120) || `diff 코멘트 ${list.length}개`}`, true, t.id);
  }

  /**
   * A run that was stopped goes on for a moment: its agent is closing, or its commit is under way. Another one in the
   * same folder would be committed and closed by the first.
   */
  private async runEnded(t: TaskInfo): Promise<void> {
    const run = this.taskRuns.get(t.id);
    if (!run) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([run.then(() => true, () => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), 20_000)))]);
    clearTimeout(timer);
    if (!ended) throw new Error(`작업 #${t.id}의 AI가 아직 멈추는 중이에요. 잠시 뒤에 다시 해 주세요.`);
  }

  private queueFollowUp(t: TaskInfo, f: TaskFollowUp): void {
    t.followUp = f;
    t.session = this.opts.sessionId;
    t.status = 'queued';
    this.emitTasks();
    this.startQueuedTasks();
  }

  /** The variables a task's commands get, for a terminal opened in its folder. */
  taskEnv(id: string): Record<string, string> {
    return this.hookEnv(this.findTask(id));
  }

  private hookEnv(t: TaskInfo): Record<string, string> {
    return {
      AI_DE_PROJECT: this.projectDir,
      AI_DE_TASK_ID: t.id,
      AI_DE_TASK_DIR: taskDir(t),
      AI_DE_TASK_BRANCH: t.branch,
      AI_DE_BASE_COMMIT: t.baseCommit,
      AI_DE_AGENT: t.agentId,
    };
  }

  /** Runs one of the task's commands; its output goes to the agent's log. One at a time per task (stage is the lock). */
  /** Runs a command of the task. `signal`: it is part of something that can be stopped as a whole. */
  private async runTaskHook(t: TaskInfo, stage: TaskStage, command: string, cwd: string, signal?: AbortSignal): Promise<HookResult> {
    const label = STAGE_LABEL[stage];
    const log = (line: string) => this.emit({ type: 'agent-log', agentId: t.agentId, line: `[#${t.id} ${label}] ${line}` });
    log(`시작 (${cwd})`);
    const run = (s: AbortSignal) => runHook(command, cwd, { env: this.hookEnv(t), signal: s, onLine: log });
    const r = await (signal ? run(signal) : this.stoppable(t, run));
    log(r.ok ? `끝 (${secs(r.ms)})` : `실패: ${failText(r)}`);
    return r;
  }

  /** Whoever stops the task's command stops all of `work`, and waits until all of it has ended. */
  private async stoppable(t: TaskInfo, work: (signal: AbortSignal) => Promise<HookResult>): Promise<HookResult> {
    const abort = new AbortController();
    const done = work(abort.signal);
    this.taskHooks.set(t.id, { abort, done });
    try {
      return await done;
    } finally {
      if (this.taskHooks.get(t.id)?.done === done) this.taskHooks.delete(t.id);
    }
  }

  /** Stops the task's command, if one runs, and waits until it has ended. */
  private async stopTaskHook(id: string): Promise<void> {
    const h = this.taskHooks.get(id);
    if (!h) return;
    h.abort.abort();
    await h.done.catch(() => undefined);
  }

  /** Copies files and runs the setup command in a new task folder. False when the task ended meanwhile. */
  private async prepareTask(task: TaskInfo): Promise<boolean> {
    const h = this.settings.hooks;
    if (!h || (!h.copy.length && !h.setup)) return true;
    this.lock(task, 'setup');
    task.unready = true;
    this.emitTasks();
    try {
      // Until it is over nobody can say which files are setup's: if the app ends now there is no list, and so no follow-up
      // that would commit a copied .env.
      await this.dropKeep(task);
      const notes: string[] = [];
      if (h.copy.length) {
        const c = await copyIntoTask(this.projectDir, taskDir(task), h.copy, () => taskEnded(task));
        if (c.copied.length) notes.push(`복사함: ${c.copied.join(', ')}`);
        if (c.skipped.length) notes.push(`복사 안 함: ${c.skipped.join(', ')}`);
      }
      const r = h.setup && !taskEnded(task) ? await this.runTaskHook(task, 'setup', h.setup, taskDir(task)) : undefined;
      if ((task.status as string) === 'discarded') return false;
      // Written down however it ended: a follow-up in this folder must not commit what was copied.
      const changed = await this.keepSetupFiles(task);
      if (taskEnded(task)) return false;
      if (r && !r.ok) throw shortError(`작업 준비 명령이 실패했어요 (${failText(r)}). 작업 폴더는 남겨 뒀어요.`, `${task.worktree}\n${r.output.slice(-1500)}`);
      if (r) notes.push(`준비 명령 완료 (${secs(r.ms)})`);
      task.unready = undefined;
      if (changed) notes.push(`준비로 생긴 파일 ${changed}개는 작업 커밋에 넣지 않아요`);
      if (notes.length) this.say(task, `작업 #${task.id} 준비: ${notes.join(' · ')}`, true);
      return true;
    } finally {
      task.stage = undefined;
      this.emitTasks();
    }
  }

  /** What copying and setup changed in git's eyes stays out of the task's commits, unless the agent changes it again. */
  private async keepSetupFiles(task: TaskInfo): Promise<number> {
    const changed = await G.changedPaths(task.worktree);
    await this.saveKeep(task, await G.fingerprints(task.worktree, changed));
    return changed.length;
  }

  /** Runs the check command in the task folder, or on just a commit of it (when `commit` tells one), and keeps the result on the task. */
  private async runCheck(t: TaskInfo, command: string, commit?: () => Promise<string | undefined>): Promise<HookResult> {
    if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
    const prev = t.stage;
    this.lock(t, 'check');
    this.emitTasks();
    try {
      // With the looks before and after as part of it: a stop in the first finds something to stop, and the folder is free after the last.
      const r = await this.stoppable(t, async (signal) => {
        const alone = await commit?.();
        return alone ? this.checkCommit(t, command, alone, signal) : this.checkFolder(t, command, signal);
      });
      if (!r.stopped) t.check = { ok: r.ok, at: Date.now(), command, output: r.output.slice(-8000) };
      return r;
    } finally {
      t.stage = prev;
      this.emitTasks();
    }
  }

  /** The check in the task's folder. What it leaves at ignored places is written down as its own, and new files are remembered. */
  private async checkFolder(t: TaskInfo, command: string, signal: AbortSignal): Promise<HookResult> {
    const had = await G.untracked(t.worktree).then((x) => new Set(x), () => undefined);
    await workBegins(t.worktree).catch(() => undefined);
    try {
      return signal.aborted ? STOPPED : await this.runTaskHook(t, 'check', command, taskDir(t), signal);
    } finally {
      await workEnds(t.worktree).catch(() => undefined);
      const came = had ? (await G.untracked(t.worktree).catch(() => [])).filter((p) => !had.has(p)) : [];
      if (came.length) this.cameInCheck.set(t.id, new Set([...(this.cameInCheck.get(t.id) ?? []), ...came]));
    }
  }

  /**
   * The check on what a task committed, for a merge that drops the changes in its folder: they must not be what makes it
   * pass. It runs in a folder of its own, made ready as the task's was, since most checks need what the setup installs.
   */
  private async checkCommit(t: TaskInfo, command: string, commit: string, signal: AbortSignal): Promise<HookResult> {
    const at: TaskInfo = { ...t, worktree: path.join(this.opts.worktreeRoot, `${CHECK_DIR}${t.id}-${shortId()}`) };
    const cwd = taskDir(at);
    const { copy = [], setup = '' } = this.settings.hooks ?? {};
    const ended = () => signal.aborted || this.disposed || this.discarding.has(t.id) || t.status !== 'done';
    if (ended()) return STOPPED;
    this.system(`작업 #${t.id}: 커밋하지 않은 수정이 확인 결과에 섞이지 않게, 커밋된 내용만 임시 폴더에 꺼내서 확인해요.${copy.length || setup ? ' 작업 준비도 거기서 다시 해요.' : ''}`, false, t.id);
    try {
      await G.createWorktree(this.projectDir, at.worktree, undefined, commit);
      if (t.sub) mkdirSync(cwd, { recursive: true });
      if (copy.length) await copyIntoTask(this.projectDir, cwd, copy, ended);
      if (setup && !ended()) {
        const r = await this.runTaskHook(at, 'setup', setup, cwd, signal);
        if (!r.ok) return { ...r, output: `임시 폴더에서 작업 준비 명령이 실패했어요.\n${r.output}` };
      }
      if (ended()) return STOPPED;
      return await this.runTaskHook(at, 'check', command, cwd, signal);
    } finally {
      this.noteLeftover(t, await G.removeWorktree(this.projectDir, at.worktree));
    }
  }

  /** What the project could be checked with, for one without a check command. A setup command it has is not offered another. */
  async offerCheck(): Promise<CheckOffer | undefined> {
    if (this.settings.hooks?.check || !this.gitRepo) return undefined;
    const offer = await offerCheck(this.projectDir);
    return offer && this.settings.hooks?.setup ? { ...offer, setup: '' } : offer;
  }

  /** The check command on demand, in a finished task's folder. */
  async checkTask(id: string): Promise<TaskCheck | undefined> {
    const t = this.findTask(id);
    const cmd = this.settings.hooks?.check;
    if (!cmd) throw new Error('병합 전 확인 명령이 없어요. 작업 탭의 「작업 준비·병합 설정」에 적어 주세요.');
    this.notInJob(t);
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') throw new Error('끝난 작업에서만 확인을 돌릴 수 있어요');
    const r = await this.runCheck(t, cmd);
    if (r.stopped) return undefined;
    if (r.ok) this.system(`작업 #${t.id} 확인 통과 (${secs(r.ms)})`, true, t.id);
    else this.system(`작업 #${t.id} 확인 실패 (${failText(r)})`, true, t.id, r.output.slice(-1500));
    return t.check;
  }

  private async runPostMerge(t: TaskInfo, command: string): Promise<void> {
    this.lock(t, 'postMerge');
    this.emitTasks();
    try {
      if (this.disposed) return;
      const r = await this.runTaskHook(t, 'postMerge', command, this.projectDir);
      if (r.ok) this.system(`작업 #${t.id} 병합 후 명령을 마쳤어요 (${secs(r.ms)})`, true, t.id);
      else this.system(`작업 #${t.id} 병합 후 명령이 실패했어요 (${failText(r)}). 병합은 그대로예요.`, true, t.id, r.output.slice(-1500));
    } catch (e: any) {
      this.system(`작업 #${t.id} 병합 후 명령을 실행하지 못했어요: ${e?.message ?? e}`, true, t.id);
    } finally {
      t.stage = undefined;
      this.emitTasks();
    }
  }

  /** Asks another agent to review a finished task before the user merges it. */
  private reviewTask(task: TaskInfo): void {
    const reviewer = this.pickReviewer(task.agentId);
    if (!reviewer || this.queued(reviewer, true)) return;
    this.queue.push({ agentId: reviewer, askedBy: 'review', review: { authorId: task.agentId, taskId: task.id } });
    this.emitStatus();
    void this.pump();
  }

  /** Deletes a task's folder and branch; what still holds the folder is let go of first. */
  private async removeTaskFolder(t: TaskInfo): Promise<string | undefined> {
    this.setupKeep.delete(t.id);
    await this.opts.releaseFolder?.(t.worktree).catch(() => undefined);
    return G.removeWorktree(this.projectDir, t.worktree, t.branch);
  }

  private notDiscarding(t: TaskInfo): void {
    if (this.discarding.has(t.id)) throw new Error(`작업 #${t.id}을 폐기하는 중이에요`);
  }

  /**
   * Runs after the merges (and after-merge commands) already waiting. A task's merge that has to wait shows what it
   * waits for, and a cancel or discard takes it out of the line at once. Nothing more runs once the room is disposed.
   * `next`: what comes right after it, before all that waits; asked once it has gone well, and not waited for here.
   */
  private inMergeOrder<T>(label: string, fn: () => Promise<T>, t?: TaskInfo, next?: () => { label: string; run: () => Promise<void> } | undefined): Promise<T> {
    let gaveUp = false;
    let mine: (() => void) | undefined;
    const step = async (): Promise<T> => {
      // A step given up stays out of the way: the task may be waiting again with a new merge by now.
      if (gaveUp) throw new Error('병합 대기를 취소했어요');
      if (t && mine && this.mergeWaits.get(t.id) === mine) {
        this.mergeWaits.delete(t.id);
        t.waiting = undefined;
        this.emitTasks();
      }
      if (this.disposed) throw new Error('프로젝트를 닫아서 하지 않았어요');
      return this.nowMerging(label, fn);
    };
    const waits = this.folder.mergeDepth > 0;
    this.folder.mergeDepth++;
    // An after-merge command still waiting its turn has no stage on its (merged) task yet.
    this.accepting++;
    const over = () => (this.folder.mergeDepth--, this.accepting--);
    let then: ReturnType<NonNullable<typeof next>>;
    const run = this.folder.mergeChain.then(step, step).then(
      (r) => ((then = next?.()), then || over(), r),
      (e) => {
        over();
        throw e;
      },
    );
    this.folder.mergeChain = run.then(() => then && this.nowMerging(then.label, then.run).finally(over)).catch(() => undefined);
    if (!t || !waits) return run;
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => (cancel = () => reject(new Error('병합 대기를 취소했어요'))));
    t.waiting = `${this.folder.mergeNow ?? '앞의 병합'}이 끝나기를 기다려요`;
    mine = () => {
      gaveUp = true;
      t.waiting = undefined;
      cancel();
    };
    this.mergeWaits.set(t.id, mine);
    this.emitTasks();
    return Promise.race([run, cancelled]);
  }

  /** Merges still waiting now wait for this one. */
  private async nowMerging<T>(label: string, fn: () => Promise<T>): Promise<T> {
    this.folder.mergeNow = label;
    for (const id of this.mergeWaits.keys()) {
      const w = this.tasks.find((x) => x.id === id);
      if (w) w.waiting = `${label}이 끝나기를 기다려요`;
    }
    if (this.mergeWaits.size) this.emitTasks();
    try {
      return await fn();
    } finally {
      this.folder.mergeNow = undefined;
    }
  }

  /** Takes a waiting merge out of the line; false when the task has none waiting. */
  private cancelMergeWait(id: string): boolean {
    const c = this.mergeWaits.get(id);
    if (!c) return false;
    this.mergeWaits.delete(id);
    c();
    return true;
  }

  taskInfo(id: string): TaskInfo {
    return this.findTask(id);
  }

  private findTask(id: string): TaskInfo {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error(`작업 #${id}이 없어요`);
    return t;
  }

  async cancelTask(id: string): Promise<void> {
    const t = this.findTask(id);
    if (this.cancelMergeWait(id)) {
      this.say(t, `작업 #${id}의 병합 대기를 취소했어요. 작업은 그대로예요.`);
      return;
    }
    if (t.status !== 'running' && t.status !== 'queued') {
      // A finished task's own command (the check, after-merge): stop just that.
      if (t.stage && t.stage !== 'merge') await this.stopTaskHook(id);
      return;
    }
    const f = t.followUp;
    // A follow-up still waiting for a free slot: the task is as it was before it.
    if (t.status === 'queued' && f && !this.taskRuns.has(id)) {
      const left = await this.dropFollowUp(t, f);
      if (!t.job || left) this.system(f.sync ? `작업 #${id}의 최신 반영을 취소했어요. 작업은 그 전 그대로예요.${left}` : `작업 #${id}의 후속 지시를 취소했어요. 작업은 그대로예요.`);
      this.scheduleOverlaps();
      return this.jobs.ended(t, { stopped: true });
    }
    t.status = 'cancelled';
    this.taskHooks.get(id)?.abort.abort();
    const d = this.taskDrivers.get(id);
    await d?.cancel();
    this.dropPermissions((p) => p.taskId === id);
    this.emitTasks();
    // A follow-up on a done task says so itself when its run has ended (the task is done again).
    if (f?.from !== 'done' && !t.job) this.system(`작업 #${id}을 중단했어요. 작업 탭에서 폐기하면 worktree가 지워져요.`);
    // One that had not started has no run whose end would say so.
    if (!this.taskRuns.has(id)) this.jobs.ended(t, { stopped: true });
  }

  async mergeTask(id: string, opts: { skipCheck?: boolean; dropUncommitted?: boolean; head?: string; begin?: () => void } = {}, byJob = false): Promise<void> {
    const t = this.findTask(id);
    if (!byJob) this.notInJob(t);
    const ready = () => {
      if (t.status !== 'done') throw new Error('완료된 작업만 병합할 수 있어요');
      this.notDiscarding(t);
      this.noOpenTodos(t);
      if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    };
    ready();
    // The merge takes the branch's commits and then removes the folder: changes never committed there (a follow-up that
    // failed halfway, edits made in its terminal) would go with it, so they are asked about first. Looked at before the
    // merge is marked, so a merge marked as running is always one a cancel can take out of the line.
    // Agreeing covers what the question named, as it was then: a change made while it was up is asked about too.
    const told = opts.dropUncommitted ? this.toldLost.get(t.id) : undefined;
    if (Array.isArray(told)) await this.learnMade(t, told);
    let left: G.Uncommitted[] | undefined;
    try {
      left = await this.uncommitted(t);
    } catch (e: any) {
      if (told !== 'unread') {
        this.toldLost.set(t.id, 'unread');
        throw uncommittedError(`작업 #${t.id}의 작업 폴더에 커밋하지 않은 수정이 있는지 확인하지 못했어요: ${String(e?.message ?? e).slice(0, 400)}\n그대로 병합하면 작업 폴더를 지우므로, 커밋하지 않은 수정이 있다면 사라져요.`);
      }
    }
    // Another click, a discard or a follow-up may have come in meanwhile.
    ready();
    const unasked = (left ?? []).filter((x) => !agreedTo(Array.isArray(told) ? told : [], x));
    if (unasked.length) {
      this.toldLost.set(t.id, left!);
      throw uncommittedError(uncommittedText(t, unasked, this.cameInCheck.get(t.id)));
    }
    // The stage is the lock: a second merge click or a discard waits for this one.
    this.lock(t, 'merge');
    this.emitTasks();
    const run = this.mergeNowOrLater(t, opts, left);
    this.merging.set(t.id, run);
    try {
      await run;
    } finally {
      if (this.merging.get(t.id) === run) this.merging.delete(t.id);
    }
  }

  /**
   * What is in a task's folder and in no commit, with what the user put where .gitignore covers it: a merge would lose it
   * with the folder. What the check command is known to make is left out: of a folder it makes, only what came up while it
   * ran here, for the user may have put something beside that. Throws when git can't tell.
   */
  private async uncommitted(t: TaskInfo): Promise<G.Uncommitted[]> {
    if (!existsSync(t.worktree)) return [];
    const top = path.resolve(this.projectDir, ...(t.sub ? t.sub.split('/').map(() => '..') : []));
    const [edits, ignored] = await Promise.all([G.uncommitted(t.worktree, this.keepOf(t)), notMade(t.worktree, top)]);
    const known = this.checkMakes();
    const came = this.cameInCheck.get(t.id);
    const made = (p: string) => known.some((n) => (n.endsWith('/') ? !!came?.has(p) && nameAgain(p).startsWith(n) : nameAgain(p) === n));
    return [...edits.filter((x) => !(x.isNew && made(x.path))), ...ignored.map((x) => ({ ...x, isNew: true, ignored: true as const }))];
  }

  private async edited(t: TaskInfo): Promise<boolean> {
    return this.uncommitted(t).then((x) => x.some((f) => !f.ignored), () => true);
  }

  private checkMakes(): string[] {
    const m = this.settings.checkMakes;
    return m && m.command === this.settings.hooks?.check ? m.names : [];
  }

  /**
   * The user let these go. New files that came up while the check ran are what it makes, each time it runs, and are not
   * asked about again; where a whole folder is new, all that it puts there.
   */
  private async learnMade(t: TaskInfo, files: G.Uncommitted[]): Promise<void> {
    const command = this.settings.hooks?.check;
    const came = this.cameInCheck.get(t.id);
    const mine = files.filter((x) => x.isNew && !x.ignored && came?.has(x.path)).map((x) => x.path);
    if (!command || !mine.length) return;
    const places = (await G.untrackedPlaces(t.worktree).catch(() => [])).filter((p) => p.endsWith('/') && files.every((x) => !x.path.startsWith(p) || came!.has(x.path)));
    const names = mine.map((p) => nameAgain(places.find((d) => p.startsWith(d)) ?? p));
    this.updateSettings({ checkMakes: { command, names: [...new Set([...names, ...this.checkMakes()])].slice(0, 200) } });
  }

  /** The commit a merge of the task takes, when its folder has just that checked out: a check there is about it. */
  private async tipInFolder(t: TaskInfo): Promise<string> {
    const tip = await G.branchTip(this.projectDir, t.branch);
    if (!existsSync(t.worktree)) return tip;
    const at = await G.headCommit(t.worktree);
    if (!at) throw new Error(`작업 폴더의 git 상태를 읽지 못해서 병합 전 확인을 할 수 없어요: ${t.worktree}`);
    if (at !== tip)
      throw new Error(`작업 폴더에 작업 브랜치(${t.branch})의 마지막 커밋이 아닌 다른 커밋이 꺼내져 있어서, 병합 전 확인을 할 수 없어요. 작업 폴더의 터미널에서 git switch ${t.branch} 를 실행한 뒤 다시 병합해 주세요.`);
    return tip;
  }

  /**
   * `known`: the uncommitted changes the user has already agreed to lose (usually none); undefined when they could not be
   * read and the user merges anyway. Whatever else turns up before the folder goes is asked about again. What is merged is
   * the commit there was when the user asked, or that the check passed on: one made since stops the merge.
   */
  private async mergeNowOrLater(t: TaskInfo, opts: { skipCheck?: boolean; head?: string; begin?: () => void }, known: G.Uncommitted[] | undefined): Promise<void> {
    const hooks = this.settings.hooks;
    let after = '';
    const stopFor = (now: G.Uncommitted[], lost: G.Uncommitted[], when: string) => {
      if (!lost.length) return;
      this.toldLost.set(t.id, now);
      this.system(`작업 #${t.id}: ${when} 작업 폴더에 커밋하지 않은 ${lost.every((x) => x.ignored) ? '파일' : '수정'}이 생겨서 병합하지 않았어요 (${namesOf(lost)}). 작업은 그대로예요.`, false, t.id);
      throw uncommittedError(uncommittedText(t, lost, this.cameInCheck.get(t.id)));
    };
    try {
      // Ignored files alone are no reason for a folder without them: each check so far ran beside them, as beside what setup installed.
      const dropping = !known || known.some((x) => !x.ignored);
      let tip = await G.branchTip(this.projectDir, t.branch);
      for (let tries = 1; ; tries++) {
        // The check runs on what the merge will make: the project's latest commit taken into the branch first.
        let checked: string | undefined;
        if (hooks?.check && !opts.skipCheck) {
          await this.tipInFolder(t);
          checked = await this.latestBeforeCheck(t);
          tip = await this.tipInFolder(t);
          const c = await this.runCheck(t, hooks.check, async () => (dropping ? tip : undefined));
          if (c.stopped || (t.status as string) !== 'done' || this.discarding.has(t.id)) throw new Error('병합 전 확인을 멈춰서 병합하지 않았어요');
          if (!c.ok) {
            this.system(
              `작업 #${t.id} 병합 전 확인이 실패해서 병합하지 않았어요 (${failText(c)}). 작업 탭에서 결과를 본 뒤, 「AI에게 고치게 하기」나 「확인 없이 병합」을 눌러 주세요.`,
              true,
              t.id,
              c.output.slice(-1500),
            );
            throw new Error(`병합 전 확인 실패 (${failText(c)})`);
          }
          // A new file may be the check's own output (a report) or the user's: asked about once, and then known (see
          // learnMade). Of the ignored ones, what the check made has been left out already.
          if (known) {
            const had = known;
            const now = await this.uncommitted(t);
            stopFor(now, now.filter((x) => !agreedTo(had, x)), '병합 전 확인이 도는 사이에');
            known = now;
          }
        }
        const moved = await this.inMergeOrder(`작업 #${t.id} 병합`, async () => {
          this.notDiscarding(t);
          this.noOpenTodos(t);
          // The wait may have been long, with the folder open in an editor or a terminal.
          if (known) {
            const had = known;
            const now = await this.uncommitted(t);
            stopFor(now, now.filter((x) => !agreedTo(had, x)), '병합을 기다리는 사이에');
          }
          // Nobody has checked it, or seen its changes.
          if ((await G.branchTip(this.projectDir, t.branch)) !== tip) {
            t.check = undefined;
            t.diffStat = await G.diffStat(this.projectDir, t.baseCommit, t.branch);
            this.system(`작업 #${t.id}: 병합을 누른 뒤에 작업 브랜치에 새 커밋이 생겨서 병합하지 않았어요. 작업 탭에서 변경을 본 뒤에 다시 병합해 주세요.`, false, t.id);
            throw new Error('작업 브랜치에 새 커밋이 생겨서 병합하지 않았어요. 변경을 본 뒤에 다시 병합해 주세요.');
          }
          // Another task merged while this one's check ran: what was checked is not what would be merged.
          const head = checked ?? opts.head;
          if (head && (await G.headCommit(this.projectDir)) !== head) {
            if (checked) return true;
            throw Object.assign(new Error('그사이 프로젝트에 새 커밋이 생겨서 병합하지 않았어요'), { code: MOVED });
          }
          const r = await this.whileNobodyEdits(() => {
            opts.begin?.();
            return G.mergeBranch(this.projectDir, tip, `Ai-De: 작업 #${t.id} 병합 (${t.agentId}): ${t.title}`);
          });
          if (!r.ok) {
            const what = r.aborted
              ? '충돌이 나서 병합을 취소했고, 프로젝트는 병합 전 그대로예요. 작업 탭의 「최신 반영」을 누르면 AI가 충돌을 풀어요.'
              : r.stuck
                ? `⚠ 충돌이 나서 병합을 취소하려 했는데 취소하지 못했어요. 프로젝트가 병합 도중인 채로 남아 있어요. 프로젝트의 파일을 쓰는 프로그램을 닫고, 터미널에서 git merge --abort 를 실행해 주세요. 작업은 그대로 있어요.`
                : r.half
                  ? '⚠ 시간 안에 끝나지 않아서 git을 멈췄어요. 프로젝트의 파일 일부가 이미 바뀌었을 수 있으니, 다시 병합하기 전에 변경 내용을 확인해 주세요.'
                  : '프로젝트는 건드리지 않았어요.';
            const said = [r.stuck, r.output.slice(0, 1500)].filter(Boolean).join('\n');
            this.system(`작업 #${t.id} 병합 실패. ${what}`, false, t.id, said);
            throw shortError(`병합 실패. ${what}`, said);
          }
          // A program in a terminal there may save once more as it is closed.
          await this.opts.releaseFolder?.(t.worktree).catch(() => undefined);
          // Written or committed while git merged: too late to stop, so the folder stays, and the branch.
          const committed = await G.hasUnmerged(this.projectDir, t.worktree, t.branch);
          const late = known ? await this.uncommitted(t).then((now) => now.filter((x) => !agreedTo(known!, x)), () => undefined) : [];
          const keep = committed || late?.length !== 0;
          t.status = 'merged';
          this.toldLost.delete(t.id);
          this.cameInCheck.delete(t.id);
          // Written now, not in a second, and before the branch goes: after a crash the card would offer to merge one that isn't there.
          this.flush();
          const left = keep ? undefined : await this.removeTaskFolder(t);
          this.say(t, `작업 #${t.id}을 병합했어요 (@${t.agentId}): ${t.title}`, true);
          this.noteLeftover(t, left);
          if (committed) {
            this.system(`작업 #${t.id}: 병합하는 사이에 작업 브랜치 ${t.branch}에 새 커밋이 생겨서 폴더와 브랜치를 지우지 않고 남겨 뒀어요. 필요하면 그 브랜치를 병합한 뒤 직접 지워 주세요: ${t.worktree}`, false, t.id);
          } else if (keep) {
            const what = late ? `병합하는 사이에 작업 폴더에 새 수정이 생겨서 (${namesOf(late)})` : '작업 폴더에 새 수정이 있는지 확인하지 못해서';
            this.system(`작업 #${t.id}: ${what} 폴더를 지우지 않고 남겨 뒀어요. 필요한 파일을 옮긴 뒤 직접 지워 주세요: ${t.worktree}`, false, t.id);
          }
          after = hooks?.postMerge ?? '';
          return false;
          // Right after it: the next merge would change the project under the command (an npm install) as it runs.
        }, t, () => (after ? { label: `작업 #${t.id}의 병합 후 명령`, run: () => this.runPostMerge(t, after) } : undefined));
        if (!moved) break;
        if (tries >= 3) throw new Error('확인하는 사이에 프로젝트가 계속 바뀌어서 병합하지 않았어요. 잠시 뒤에 다시 병합해 주세요.');
        this.system(`작업 #${t.id}: 확인하는 사이에 다른 병합이 들어와서, 최신 상태로 다시 확인해요.`, false, t.id);
      }
    } finally {
      // The command that comes after it has the task by now.
      if (!after) t.stage = undefined;
      this.emitTasks();
      this.scheduleOverlaps();
    }
  }

  /**
   * Before a merge's check: takes the project's latest commit into the task's branch, so the check sees both. A conflict
   * is taken back (the folder as it was) and stops the merge; 「최신 반영」 has the agent resolve it. Returns the commit.
   */
  private async latestBeforeCheck(t: TaskInfo): Promise<string> {
    const r = await this.takeLatest(t, `Ai-De: 작업 #${t.id}에 프로젝트 최신 커밋 반영 (병합 전 확인)`);
    if (!r.conflicts) return r.head;
    const left = await this.takeBackMerge(t);
    this.system(
      `작업 #${t.id}: 병합 전 확인을 하려고 프로젝트의 최신 커밋을 합쳐 보니 충돌이 났어요 (${r.conflicts.join(', ')}). 병합하지 않았어요. 작업 탭의 「최신 반영」을 누르면 AI가 충돌을 풀어요.${left}`,
      false,
      t.id,
    );
    throw new Error(`프로젝트의 최신 커밋과 충돌해요: ${r.conflicts.join(', ')}`);
  }

  /**
   * Merges the project's latest commit into the task's branch, in its folder. Clean: the task's own changes are now those
   * since that commit, and an earlier check no longer applies. Conflicts: the merge is left for someone to resolve.
   */
  private async takeLatest(t: TaskInfo, message: string): Promise<{ head: string; conflicts?: string[] }> {
    const head = await G.headCommit(this.projectDir);
    if (!head) throw new Error('프로젝트에 커밋이 없어요');
    if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
    await this.clearMergeLeft(t);
    if (await G.merging(t.worktree)) throw new Error('작업 폴더에 끝나지 않은 병합이 있어요');
    // Taken into whatever else is checked out there, the branch itself would stay behind while the card says it has it.
    if ((await G.currentBranch(t.worktree)) !== t.branch)
      throw new Error(`작업 폴더에 작업 브랜치(${t.branch})가 아닌 다른 것이 꺼내져 있어서 최신 커밋을 합칠 수 없어요. 작업 폴더의 터미널에서 git switch ${t.branch} 를 실행한 뒤 다시 해 주세요.`);
    if (await G.isAncestor(t.worktree, head, 'HEAD')) return { head };
    // A done task from an earlier version has no list of setup's files. Make it now, while what the folder holds beyond
    // the commit is setup's: once the merge has staged the project's changes they would look like setup's files, and the
    // agent's commit after a conflict would leave them out (undoing the project's changes in the merge commit).
    if (!this.keepOf(t)) await this.saveKeep(t, await G.fingerprints(t.worktree, await G.changedPaths(t.worktree)));
    const r = await G.mergeInto(t.worktree, head, message, t.agentId);
    if (r.ok) {
      t.baseCommit = head;
      t.diffStat = await G.diffStat(this.projectDir, head, t.branch);
      t.check = undefined;
      return { head };
    }
    if (r.conflicts.length) return { head, conflicts: r.conflicts };
    throw shortError('프로젝트의 최신 커밋을 합치지 못했어요.', r.output.slice(0, 1500));
  }

  /** 「최신 반영」: the project's latest commit into a done task's branch; the task's agent resolves conflicts. */
  async syncTask(id: string): Promise<void> {
    const t = this.findTask(id);
    this.notInJob(t);
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    if (t.status !== 'done') throw new Error('완료된 작업만 최신 상태를 반영할 수 있어요');
    if (t.prUrl) throw new Error('PR을 만든 작업이라 여기서 브랜치를 바꾸지 않아요. PR에서 이어 가 주세요.');
    if (this.taskRuns.has(t.id)) {
      await this.accept(() => this.runEnded(t));
      return this.syncTask(id);
    }
    const profile = this.worker(t);
    this.lock(t, 'sync');
    this.emitTasks();
    let conflict: { head: string; files: string[] } | undefined;
    try {
      const r = await this.takeLatest(t, `Ai-De: 작업 #${t.id}에 프로젝트 최신 커밋 반영`);
      if (r.conflicts) {
        if (!profile || !profile.enabled) {
          const left = await this.takeBackMerge(t);
          throw new Error(`충돌이 났는데 @${t.agentId} AI가 연결돼 있지 않아서 반영하지 않았어요 (${r.conflicts.join(', ')}).${left}`);
        }
        conflict = { head: r.head, files: r.conflicts };
      } else this.system(`작업 #${t.id}에 프로젝트의 최신 커밋을 반영했어요.` + (t.diffStat ? '' : ' 이제 이 작업만의 변경은 없어요.'), true, t.id);
    } finally {
      t.stage = undefined;
      this.emitTasks();
    }
    if (conflict) {
      this.system(`작업 #${t.id}: 프로젝트의 최신 커밋을 합치다가 충돌이 났어요 (${conflict.files.join(', ')}). @${t.agentId}에게 충돌을 풀게 했어요.`, true, t.id);
      this.queueFollowUp(t, { text: '', from: 'done', sync: conflict });
    }
    this.scheduleOverlaps();
  }

  /** Looks again, soon, at which files the open tasks share (with each other and with the project since they began). */
  private scheduleOverlaps(ms = 300): void {
    if (this.disposed || this.overlapTimer) return;
    this.overlapTimer = setTimeout(() => {
      this.overlapTimer = undefined;
      if (this.overlapRun) {
        this.overlapAgain = true;
        return;
      }
      this.overlapRun = this.computeOverlaps()
        .catch(() => undefined)
        .finally(() => {
          this.overlapRun = undefined;
          if (this.overlapAgain) {
            this.overlapAgain = false;
            this.scheduleOverlaps();
          }
        });
    }, ms);
  }

  /** The files a task has changed so far (setup's own left out). */
  private async taskFiles(t: TaskInfo): Promise<string[]> {
    if (t.status === 'done') return G.namesBetween(this.projectDir, t.baseCommit, t.branch);
    const keep = this.keepOf(t);
    return (await G.namesInFolder(t.worktree, t.baseCommit)).filter((p) => !keep?.has(p));
  }

  private async computeOverlaps(): Promise<void> {
    if (!this.gitRepo || this.disposed) return;
    const head = await G.headCommit(this.projectDir);
    this.overlapHead = head;
    const open = this.tasks.filter((t) => (t.status === 'running' || t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') && !this.discarding.has(t.id) && existsSync(t.worktree));
    const files = new Map<string, Set<string>>();
    for (let i = 0; i < open.length; i += 3) await Promise.all(open.slice(i, i + 3).map(async (t) => files.set(t.id, new Set(await this.taskFiles(t)))));
    // Tasks mostly start from the same commit: what the project changed since is looked up once for them all.
    const since = new Map<string, Set<string>>();
    let changed = false;
    for (const t of this.tasks) {
      const mine = files.get(t.id);
      let overlap: TaskInfo['overlap'];
      let behind: number | undefined;
      if (mine?.size) {
        const tasks = open
          .filter((o) => o !== t)
          .map((o) => ({ id: o.id, files: [...mine].filter((f) => files.get(o.id)!.has(f)).slice(0, 20) }))
          .filter((o) => o.files.length);
        let project: string[] = [];
        if (head && head !== t.baseCommit) {
          const moved = since.get(t.baseCommit) ?? new Set(await G.namesBetween(this.projectDir, t.baseCommit, head));
          since.set(t.baseCommit, moved);
          project = [...mine].filter((f) => moved.has(f)).slice(0, 20);
        }
        if (tasks.length || project.length) overlap = { tasks, project };
      }
      if (mine && head && head !== t.baseCommit) behind = (await G.countBetween(this.projectDir, t.branch, head)) || undefined;
      if (JSON.stringify([overlap, behind]) !== JSON.stringify([t.overlap, t.behind])) {
        t.overlap = overlap;
        t.behind = behind;
        changed = true;
      }
    }
    if (changed && !this.disposed) this.emitTasks();
  }

  /** Merges one task of a group and discards the others; one that can't be discarded is kept and named. */
  async pickTask(id: string, opts: { skipCheck?: boolean; dropUncommitted?: boolean } = {}): Promise<{ discarded: string[]; kept: string[] }> {
    const t = this.findTask(id);
    if (!t.group) throw new Error(`작업 #${t.id}은 묶음 작업이 아니에요`);
    this.noOpenTodos(t);
    await this.mergeTask(id, opts);
    const discarded: string[] = [];
    const kept: string[] = [];
    for (const s of this.tasks.filter((x) => x.group === t.group && x.id !== t.id && x.status !== 'merged' && x.status !== 'discarded')) {
      // One with a pull request is someone's work in review: keep it.
      if (s.prUrl) {
        kept.push(s.id);
        continue;
      }
      try {
        await this.discardTask(s.id);
        discarded.push(s.id);
      } catch {
        kept.push(s.id);
      }
    }
    if (kept.length) this.system(`작업 #${kept.join(', #')}은 PR이 있거나 폐기하지 못해서 남겨 뒀어요. 작업 탭에서 확인해 주세요.`, true);
    return { discarded, kept };
  }

  private noOpenTodos(t: TaskInfo): void {
    const open = (t.todos ?? []).filter((x) => !x.done);
    if (open.length) throw new Error(`작업 #${t.id}에 끝나지 않은 할 일이 ${open.length}개 있어요: ${open.map((x) => x.text).join(', ').slice(0, 300)}`);
  }

  /** A person's to-do on a task before it's merged: add one, tick it, or take it away. */
  todoTask(id: string, op: { add?: unknown; toggle?: unknown; remove?: unknown }): TaskTodo[] {
    const t = this.findTask(id);
    if (t.status === 'merged' || t.status === 'discarded') throw new Error(`작업 #${t.id}은 이미 ${t.status === 'merged' ? '병합' : '폐기'}했어요`);
    const list = (t.todos ??= []);
    if (typeof op.add === 'string') {
      if (!op.add.trim()) throw new Error('할 일을 적어 주세요');
      if (list.length >= 30) throw new Error('할 일은 30개까지 적을 수 있어요');
      list.push({ id: randomUUID().slice(0, 8), text: op.add.trim().slice(0, 300), done: false });
    } else if (typeof op.toggle === 'string') {
      const x = list.find((x) => x.id === op.toggle);
      if (!x) throw new Error('할 일을 찾을 수 없어요');
      x.done = !x.done;
    } else if (typeof op.remove === 'string') {
      const i = list.findIndex((x) => x.id === op.remove);
      if (i < 0) throw new Error('할 일을 찾을 수 없어요');
      list.splice(i, 1);
    } else throw new Error('무엇을 할지 알 수 없어요');
    if (!list.length) t.todos = undefined;
    this.emitTasks();
    return t.todos ?? [];
  }

  /** What gh last said about the task's pull request. */
  setPrStatus(id: string, pr: PrStatus): void {
    const t = this.findTask(id);
    if (!t.prUrl) return;
    t.pr = pr;
    this.emitTasks();
  }

  /** Locks a finished task while its branch is pushed and a pull request made (the server does the git and gh part). */
  beginPr(id: string): TaskInfo {
    const t = this.findTask(id);
    if (t.status !== 'done') throw new Error('완료된 작업만 PR로 올릴 수 있어요');
    this.notInJob(t);
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    this.lock(t, 'pr');
    this.emitTasks();
    return t;
  }

  endPr(id: string, url?: string): void {
    const t = this.findTask(id);
    if (t.stage === 'pr') t.stage = undefined;
    if (url) {
      t.prUrl = url;
      this.system(`작업 #${t.id}의 브랜치(${t.branch})를 올리고 PR을 만들었어요: ${url}`, true, t.id);
    }
    this.emitTasks();
  }

  /** A task folder that couldn't be deleted: say where it is, so it doesn't pile up unseen in the app's data. */
  private noteLeftover(t: TaskInfo, left: string | undefined): void {
    if (left) this.system(`작업 #${t.id}의 작업 폴더를 지우지 못했어요. 다른 프로그램(편집기, 터미널)이 그 안의 파일을 쓰고 있을 수 있어요. 그 프로그램을 닫고 직접 지워 주세요: ${left}`);
  }

  async discardTask(id: string, byJob = false): Promise<void> {
    const t = this.findTask(id);
    if (!byJob) this.notInJob(t);
    this.notDiscarding(t);
    if (t.status === 'merged' || t.status === 'discarded') throw new Error(`작업 #${t.id}은 이미 ${t.status === 'merged' ? '병합' : '폐기'}했어요`);
    // A merge still waiting its turn leaves the line, and lets go of the task.
    if (this.cancelMergeWait(id)) await this.merging.get(id)?.catch(() => undefined);
    if ((t.stage === 'merge' || t.stage === 'pr' || t.stage === 'sync') && !this.taskHooks.has(id)) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    // From here a merge in its check gives up, and a new merge, PR or check is refused; windows show it.
    this.discarding.add(id);
    t.discarding = true;
    this.accepting++;
    this.emitTasks();
    try {
      if (t.status === 'running' || t.status === 'queued') await this.cancelTask(id);
      await this.stopTaskHook(id);
      // The agent is still ending: its process holds the folder on Windows. Wait for its run, though not forever.
      const run = this.taskRuns.get(id);
      if (run) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([run.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, 20_000)))]);
        clearTimeout(timer);
      }
      const left = await this.removeTaskFolder(t);
      t.status = 'discarded';
      this.emitTasks();
      if (!t.job) this.system(`작업 #${t.id}을 폐기했어요.`);
      this.scheduleOverlaps();
      this.noteLeftover(t, left);
    } finally {
      this.accepting--;
      this.discarding.delete(id);
      if (t.discarding) {
        t.discarding = undefined;
        this.emitTasks();
      }
    }
  }

  async taskDiff(id: string): Promise<string> {
    const t = this.findTask(id);
    if (t.status === 'running') return (await G.workingDiff(t.worktree)).diff;
    if (t.status === 'merged' || t.status === 'discarded') return '';
    // Stopped or failed before its commit (a commit that failed, a restart): the work is only in the folder.
    if ((t.status === 'failed' || t.status === 'cancelled') && existsSync(t.worktree)) return G.folderDiff(t.worktree, t.baseCommit, this.keepOf(t));
    await this.seeCommits(t);
    return G.diffRange(this.projectDir, t.baseCommit, t.branch);
  }

  // ---------------------------------------------------------------- lifecycle

  async dispose(): Promise<void> {
    this.stop();
    this.flush();
    this.disposed = true;
    this.folder.sessions.delete(this);
    clearInterval(this.scheduleTimer);
    this.scheduleTimer = undefined;
    clearTimeout(this.overlapTimer);
    this.overlapTimer = undefined;
    await this.overlapRun;
    for (const t of this.emitTimers.values()) clearTimeout(t);
    this.emitTimers.clear();
    const own = this.tasks.filter((t) => this.mine(t)).map((t) => t.id);
    const hooks = own.flatMap((id) => this.taskHooks.get(id) ?? []);
    for (const h of hooks) h.abort.abort();
    await Promise.all(hooks.map((h) => h.done.catch(() => undefined)));
    const all = [...this.drivers.values(), ...own.flatMap((id) => this.taskDrivers.get(id) ?? [])];
    this.drivers.clear();
    for (const id of own) this.taskDrivers.delete(id);
    await Promise.all(all.map((d) => d.dispose().catch(() => undefined)));
    this.letFilesGo();
  }
}
