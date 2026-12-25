// Shared types for the Ai-De core. No Electron imports here: core must run headless.
import type { ModelEntry } from './effort';
import type { Twin } from './twins';

export type Role = 'advisor' | 'leader' | 'worker';
export type RoomMode = 'chat' | 'lead' | 'parallel';
export type DriverKind = 'acp' | 'api';
export type ApiFormat = 'openai' | 'anthropic';

export interface AgentProfile {
  /** Mention handle, e.g. "claude". Lowercase letters, digits, - and _. */
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  driver: DriverKind;
  /**
   * ACP: executable. Special values: "$node" (Node runtime), and the agent programs the app knows (TOOL_COMMANDS):
   * "$claude", "$codex", "$grok" and "$kimi" on this PC, or the app's own copy of one ("$claude-app"…). %VAR% is expanded.
   */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** ACP: session mode id to use for each role. */
  modes?: Partial<Record<Role, string>>;
  /** ACP: model id / config value. API: model name. */
  model?: string;
  /** API only. */
  apiFormat?: ApiFormat;
  baseUrl?: string;
  /** Name of the secret holding the API key (stored encrypted by the app). */
  apiKeyRef?: string;
  maxTokens?: number;
  /** How hard the model thinks (see effort.ts), for an agent that takes it apart from the model. None: the model's default. */
  effort?: string;
  /** API only: send attached images to the model (the model must take images). Default: on for Anthropic, off for OpenAI-compatible. */
  sendImages?: boolean;
  /** Free-form note shown in the UI (e.g. "미검증"). Not sent to the agent. */
  note?: string;
  /** Instructions sent to this agent only. */
  instructions?: string;
  /** One more of this AI in a session (see twins.ts). Never saved: the session makes it. */
  of?: string;
}

/** An MCP server handed to ACP agents at session start (from plugins). Either command (stdio) or url (http). */
export interface McpServerSpec {
  name: string;
  /** stdio: executable. "$node" runs the app's Node. ${pluginDir} and %VAR% are expanded. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http transport (only for agents that advertise it). */
  url?: string;
  headers?: Record<string, string>;
}

export interface ToolEvent {
  id: string;
  title: string;
  kind?: string;
  status: string;
  /** MCP server the tool belongs to, when the agent says so. */
  mcpServer?: string;
  /** One short line under the title: the command or the first file it touches. */
  brief?: string;
  /** Lines an edit tool added and removed, per file (at most a few files). */
  edits?: { path: string; added: number; removed: number }[];
  /** The room holds the tool's input and output; the window asks for them (tool.detail) when opened. */
  hasDetail?: boolean;
  /** A sub-agent did it: the call that started the sub-agent, when the agent says so. */
  parentId?: string;
  /** This call starts a sub-agent. */
  agent?: boolean;
}

/** What a tool call got and gave back, kept apart from the message so long outputs don't ride on every update. */
export interface ToolDetail {
  input?: string;
  output?: string;
  /** A short diff per edited file (changed lines with a little context). */
  diffs?: { path: string; text: string }[];
  /** Images the tool gave back (a browser's screenshot), saved as the project's attachments. */
  images?: { id: string; mime: string }[];
  /** The whole command, where the event's `brief` has only the start of it. */
  command?: string;
}

/** A file that differs between two checkpoints. status: A added, M modified, D deleted. */
export interface FileChange {
  path: string;
  status: string;
}

/**
 * A file a restore leaves as it is: one the restored .gitignore ignores (it may predate the turn, like .env), one under a
 * folder that is a link (junction/symlink) and so leads out of the project, one that was locked when it was to be saved, or
 * one that is there now but was never saved (a new file over 20MB, or one ignored now), so putting the old one over it
 * could not be undone; one that was not saved for a while, so the checkpoint can't tell whether it was there.
 */
export interface KeptFile {
  path: string;
  why: 'ignored' | 'link' | 'locked' | 'unsaved' | 'unknown';
}

/** Files an agent turn (or a restore) changed, between two checkpoints of the project. */
export interface TurnFiles {
  before: string;
  after: string;
  /** At most MAX_LISTED entries; total has the real count. */
  changes: FileChange[];
  total: number;
  /** Lines added and removed across all the changed text files. */
  added?: number;
  removed?: number;
  /** Files whose line endings were all turned over beside another change, and got them back (see lineends). */
  ends?: string[];
}

/** How many images one message takes. */
export const MAX_ATTACHMENTS = 20;
/** Letters of a text to find in the files. */
export const MAX_FIND = 500;

/** An image the user attached to a message; the file lives in the project's data folder (attachments/<id>). */
export interface Attachment {
  /** File name in the attachments folder: a UUID and the image type's extension. */
  id: string;
  /** The name the user's file had. */
  name: string;
  mime: string;
  size: number;
}

/** An attached image as a driver sends it. */
export interface PromptImage {
  name: string;
  mime: string;
  /** Base64. */
  data: string;
  /** Where the file is on disk, for agents that read files themselves. */
  path: string;
}

export interface PromptExtra {
  /** Images of the user messages this prompt carries as new. */
  images?: PromptImage[];
}

export type MessageKind = 'text' | 'system' | 'error';

/** An emoji on a message, and who put it there ("user" or agent ids). */
export interface Reaction {
  emoji: string;
  by: string[];
}

/** The message another one answers, with the start of its text: the message itself may be gone from the room by then. */
export interface ReplyTo {
  id: string;
  n?: number;
  author: string;
  text: string;
  /** The folded part of what is answered (a notice, an error), for the agents: "고쳐 줘" may be about just that. */
  detail?: string;
}

/** What an answer proposes the user says next: over the message box when there is something to decide, else in it. */
export interface Next {
  /** What it asks; the answer ends with it too. */
  ask?: string;
  /** With a question, or more than one: the answers offered, the recommended one first. Else what the user may want to say. */
  say: string[];
}

export interface ChatMessage {
  id: string;
  ts: number;
  /** Its number in the room: how agents name a message ("m12") to react or reply to it. */
  n?: number;
  /** "user", "system" or an agent id. */
  author: string;
  kind: MessageKind;
  text: string;
  /** A notice's or an error's part that few need to read (a command, a program's output). The window keeps it folded. */
  detail?: string;
  thought?: string;
  tools?: ToolEvent[];
  streaming?: boolean;
  taskId?: string;
  /** System messages are hidden from agents unless shared (e.g. task results). */
  share?: boolean;
  /** User message: images attached to it. */
  attachments?: Attachment[];
  /** User message: checkpoint of the files before the agents acted on it. */
  checkpoint?: string;
  /** Agent message: files the turn changed. System message after a restore: what the restore changed. */
  files?: TurnFiles;
  /** System message after a restore: checkpoint that undoes the restore. */
  undo?: string;
  /** An automatic review of another agent's changes. */
  review?: { authorId: string; taskId?: string };
  /** An answer to another agent's in-turn question (ask_agent). */
  askedBy?: string;
  question?: string;
  /** Agent message: its to-do plan as last reported. */
  plan?: PlanEntry[];
  /** Agent message: context and cost after the turn, as the agent reported them. */
  usage?: UsageInfo;
  /** Agent message: when it finished (ts is when it started). */
  doneTs?: number;
  reactions?: Reaction[];
  reply?: ReplyTo;
  /** Agent message without text: the emoji it reacted with instead of answering. */
  reacted?: string[];
  next?: Next;
  /** The leader's message: a goal it splits among agents, from the plan to the merge, shown as one card. */
  job?: Job;
  /** A run or a review of a job's part: the card tells how it goes, and the 작업 tab shows it; the conversation doesn't. */
  side?: boolean;
  /** Put there by the app in the leader's name, to say how its job went: the leader's own session has not seen it. */
  told?: boolean;
}

/**
 * A goal the leader splits among agents (mode 'parallel'). The parts are tasks of their own; when each has passed its
 * review, the leader puts them together in one more task (`whole`), and only the user's yes merges that into the project.
 */
export interface Job {
  id: string;
  title: string;
  /** What the user asked for, in their words. */
  goal: string;
  leaderId: string;
  /**
   * plan: waits for the user. work: under way, or waiting for the user at a part that is stuck. stopped: by the user or a
   * restart, can go on. ready: put together, waits to be merged. alone: the leader does it by itself after all.
   */
  state: 'plan' | 'work' | 'stopped' | 'ready' | 'merged' | 'dropped' | 'alone';
  parts: JobPart[];
  /** What the leader does once the parts are together (connecting them); may be empty. */
  finish: string;
  whole?: JobPart;
  /** The project's commit the parts start from. */
  base?: string;
  /** While planned: the project's files not committed yet, which the parts would not have. */
  dirty?: { total: number; names: string[] };
  /** While planned, in a project without a check command: what it could be checked with. */
  offer?: CheckOffer;
  /** Why it stopped, or something to know about it. */
  note?: string;
  /** Time it has taken: finished stretches, and when the one under way began. */
  ms: number;
  since?: number;
  /** What its agents reported spending, together. */
  tokens?: number;
  cost?: { amount: number; currency: string };
  /** What was put together changes: files and lines. */
  size?: { files: number; added: number; removed: number };
}

export interface JobPart {
  title: string;
  agentId: string;
  /** What to do, when it is done, and the files it may change: the leader has to say all three. */
  work: string;
  done: string;
  files: string[];
  taskId?: string;
  /**
   * todo: not started. work: its agent works on it. check: the check command runs. review: another agent reads it.
   * judge: the leader decides about what the review found. passed. stuck: waits for the user. dropped: left out.
   */
  state: 'todo' | 'work' | 'check' | 'review' | 'judge' | 'passed' | 'stuck' | 'dropped';
  /** Times it was sent back. */
  tries: number;
  /** One line for the card: what was asked for with the last send-back, or why it is stuck. */
  say?: string;
  /** Who said that: an agent, or 'check' for the check command. */
  by?: string;
  /** The whole of it, for the agent that works on it next. */
  last?: string;
  /** Who reviews it now, or has passed it; none when there was nobody to do so. */
  reviewer?: string;
  /** What reviews found in the leader's own work and the leader let be, a line each: the user is told. */
  left?: string;
  /** The commit the last review looked at. */
  seen?: string;
  /** What came of it, in its agent's words. */
  result?: string;
  /** The check command it has passed, and at which commit; `alone`: without the uncommitted changes of its folder. */
  checked?: { command: string; commit?: string; alone?: boolean };
  /** The user takes it as it is, whatever the check or the review said. */
  asIs?: boolean;
  /** Of the whole: a merge found that it conflicts with the project's latest commit, and nobody has resolved that yet. */
  unfit?: boolean;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
  /** What it covers, shown on hover. */
  hint?: string;
}

/** Something the app found in a request: `careful` is asked every time, a `note` is only good to know. */
export interface PermissionFact {
  level: 'careful' | 'note';
  text: string;
}

export interface PermissionRequestInfo {
  id: string;
  agentId: string;
  taskId?: string;
  title: string;
  kind?: string;
  detail?: string;
  /** What the agent wants to do, after its name: "파일을 지우려고 해요". */
  wants: string;
  /** What it does in a few words, and whether those are the agent's own (`said`) or the app's reading. */
  about?: string;
  said?: boolean;
  /** The command, when it is one: `detail` is then what the agent told next to it. */
  command?: string;
  facts?: PermissionFact[];
  /** Asked every time, whatever was allowed before. */
  careful?: boolean;
  /** The agent's sub-agent asks: what it was started for. */
  sub?: string;
  options: PermissionOption[];
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'merged' | 'discarded';

export interface TaskInfo {
  id: string;
  agentId: string;
  /** For one more of an AI: the model and effort it had of its own, for when it has left the session. */
  twin?: { model?: string; effort?: string };
  title: string;
  status: TaskStatus;
  branch: string;
  worktree: string;
  /** The project's own folder in there, when the project is a folder inside its repository ("packages/app"). */
  sub?: string;
  baseCommit: string;
  createdAt: number;
  createdBy: string;
  description: string;
  summary?: string;
  error?: string;
  /** What the error's program said. */
  errorDetail?: string;
  diffStat?: string;
  /** A command of the task's own running now (its folder's setup, the check before a merge, the merge itself). */
  stage?: TaskStage;
  /** A merge waiting for the one before it (and its after-merge command): what it waits for. */
  waiting?: string;
  /** Being discarded: its folder is about to go. */
  discarding?: boolean;
  /** The last run of the check command in the task folder. */
  check?: TaskCheck;
  /** Tasks made together for the same work by different agents share this; the user keeps one of them. */
  group?: string;
  /** The project's branch when the task was made: a pull request goes there. */
  baseBranch?: string;
  /** The pull request made from the task's branch. */
  prUrl?: string;
  /** A request on the finished task, waiting for or under way in the same folder. */
  followUp?: TaskFollowUp;
  /** Runs of the agent so far (the first one and each follow-up). */
  runs?: number;
  /** A notice about the task that is not a failure (a follow-up that was stopped, say). */
  note?: string;
  /** Files this task changed that other open tasks, or the project since the task began, changed too. */
  overlap?: { tasks: { id: string; files: string[] }[]; project: string[] };
  /** Commits on the project's branch that the task's branch doesn't have yet. */
  behind?: number;
  /** A merge the app began in its folder could not be taken back (a program held a file): tried again before the folder is used. */
  mergeLeft?: boolean;
  /** Things a person has to do before the task is merged (try it, check a screen); a merge waits for all of them. */
  todos?: TaskTodo[];
  /** Its pull request on GitHub, as gh last said. */
  pr?: PrStatus;
  /** What its runs took together: time from start to commit, and what the agent reported spending. */
  spent?: TaskSpent;
  /** It is a part of a job (Job.id), whose card in its conversation decides about it, or the whole put together. */
  job?: { id: string; title: string; whole?: boolean };
  /** The whole of a job: the parts' branches it takes in before the leader works on it, and the commit that has them all. */
  takes?: { branch: string; title: string; agentId: string }[];
  joined?: string;
  /** Files where those, or the project's latest commit, did not fit together and the leader put it right: its review is of all then. */
  clashed?: string[];
  /** Its setup (copied files, the command) has not finished: nothing can go on in its folder as if it had. */
  unready?: boolean;
  /** The session it was last at work for: what it says goes there, and that one is kept open until it has ended. */
  session?: string;
}

export interface TaskSpent {
  ms: number;
  /** In one currency; runs reported in another are counted in `otherCost`. */
  cost?: { amount: number; currency: string };
  otherCost?: number;
  input?: number;
  output?: number;
}

export interface TaskTodo {
  id: string;
  text: string;
  done: boolean;
}

export interface PrStatus {
  /** OPEN, MERGED or CLOSED. */
  state: string;
  pass: number;
  fail: number;
  pending: number;
  /** Names of the checks that failed (a few). */
  failed: string[];
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or none. */
  review?: string;
  at: number;
}

/** A line of a task's diff the user commented on, for a follow-up. */
export interface DiffComment {
  path: string;
  /** Line number on the side the comment is on. */
  line?: number;
  /** "old": a removed line. */
  side?: 'new' | 'old';
  /** The line's text, so the agent finds it even after other edits. */
  code?: string;
  text: string;
}

export interface TaskFollowUp {
  text: string;
  /** Who asks: an agent (a job's part sent back), or the user when empty. */
  by?: string;
  comments?: DiffComment[];
  /**
   * What the task was before. A follow-up on a done task that doesn't finish leaves it done, its last commit as it was;
   * one still waiting for a free slot when it is cancelled leaves any task as it was.
   */
  from: 'done' | 'failed' | 'cancelled';
  /** Resolving the conflicts of taking in the project's latest commit: the commit, and the files that conflicted. */
  sync?: { head: string; files: string[] };
}

export type TaskStage = 'setup' | 'check' | 'merge' | 'postMerge' | 'pr' | 'sync';

export interface TaskCheck {
  ok: boolean;
  at: number;
  command: string;
  /** The end of what the command printed. */
  output: string;
}

/** The project's own tests as a check command, with the command that makes a fresh folder ready for them ('' for none). */
export interface CheckOffer {
  setup: string;
  check: string;
}

/** Commands and files for task folders, set per project by the user (kept in the app's data, never read from the repository). */
export interface TaskHooks {
  /** Files and folders copied from the project into each new task folder (.env and the like); `*` and `?` work in the last part. */
  copy: string[];
  /** Run in a new task folder before the agent starts, like npm ci. */
  setup: string;
  /** Run in the task folder before a merge; when it fails the merge doesn't happen. */
  check: string;
  /** Run in the project after a merge, like npm install. */
  postMerge: string;
  /** A dev server for a task folder, started in a terminal there. */
  dev: string;
}

/** The settings that belong to one conversation: who takes part, and as what. The others are the project's. */
export const CAST_KEYS = ['memberIds', 'leaderId', 'executorIds', 'listenerIds', 'reviewerId', 'twins'] as const;
export type Cast = Pick<RoomSettings, (typeof CAST_KEYS)[number]>;

export function castOf(s: Partial<RoomSettings>): Partial<Cast> {
  return { memberIds: s.memberIds, leaderId: s.leaderId, executorIds: s.executorIds, listenerIds: s.listenerIds, reviewerId: s.reviewerId, twins: s.twins };
}

/** Whether a member only listens: it hears the conversation, and answers when it is called by name. The other modes have no such thing: there only the leader answers uncalled. */
export function listens(s: Pick<RoomSettings, 'mode' | 'listenerIds' | 'twins'>, id: string): boolean {
  return s.mode === 'chat' && (!!s.listenerIds?.includes(id) || !!s.twins?.some((t) => t.id === id && t.review));
}

export interface RoomSettings {
  mode: RoomMode;
  /** The agents that take part in this conversation; one that isn't connected (enabled) stays out. */
  memberIds: string[];
  leaderId?: string;
  /** Chat mode: agents allowed to edit files. */
  executorIds: string[];
  /** Chat mode: agents that only listen until they are called by name; then they give opinions, whatever `executorIds` says. */
  listenerIds?: string[];
  /** Those of the members that are one more of an AI, here only. */
  twins?: Twin[];
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  /** Max agent turns triggered by one user message. */
  maxHops: number;
  maxConcurrentTasks: number;
  /** After an agent changes files, another agent reviews the diff. */
  autoReview: boolean;
  /** Reviewer for autoReview; empty: the room picks one (see pickReviewer). */
  reviewerId?: string;
  /** Setup and merge commands for parallel tasks. */
  hooks?: TaskHooks;
  /** New files and folders ("report/") the user said this check command makes: a merge doesn't ask about losing them again. */
  checkMakes?: { command: string; names: string[] };
  /** Leader mode ('parallel'): the leader's plan waits for the user, who can change it, before it starts. */
  taskApproval?: boolean;
  /** Leader mode: how often a part is sent back to its agent before the user is asked. */
  redoLimit?: number;
  /** Tasks started at a time of day, while the app has this project open. */
  schedules?: TaskSchedule[];
}

export interface TaskSchedule {
  id: string;
  name: string;
  /** Local time, HH:MM. */
  time: string;
  /** Days of the week it runs, 0 Sunday to 6 Saturday. */
  days: number[];
  agentIds: string[];
  description: string;
  enabled: boolean;
  /** When it last started its tasks (or was made or changed: it waits for its next time). */
  lastRun?: number;
}

/** How a project starts: which agents are on, room settings, terminals with their commands, the preview page. */
export interface StartSetup {
  id: string;
  name: string;
  /** Agents switched on; the others go off. Agents are shared by every project. */
  agents?: string[];
  settings?: Partial<Pick<RoomSettings, 'mode' | 'leaderId' | 'executorIds' | 'listenerIds' | 'autoApproveEdits' | 'autoApproveCommands' | 'autoReview' | 'reviewerId' | 'maxConcurrentTasks' | 'maxHops' | 'taskApproval' | 'redoLimit'>>;
  /** Shells opened in the project folder, each typing its command (none: just the shell). */
  terminals: { shell: string; command: string }[];
  previewUrl?: string;
  /** The right panel tab to show afterwards. */
  tab?: 'diff' | 'tasks' | 'file' | 'preview' | 'term' | 'logs';
}

export interface RoomSnapshot {
  projectDir: string;
  sessionId?: string;
  settings: RoomSettings;
  messages: ChatMessage[];
  /** The project's, of all its sessions. */
  tasks: TaskInfo[];
  permissions: PermissionRequestInfo[];
  activeAgentId?: string;
  /** What the active agent's turn waits for, when that isn't the agent's answer. */
  step?: TurnStep;
  /** The session whose turn changes the project's files, while this one's waits for that. */
  waitsFor?: string;
  queue: string[];
  isGitRepo: boolean;
  /** An in-turn question in progress: the active agent asked another agent. */
  asking?: { from: string; to: string };
  /** Why turn checkpoints are off for this project, if they are. */
  checkpointsOff?: string;
  /** How full the context of each agent is that has answered in its present session here. */
  context: Record<string, ContextInfo>;
}

export interface ContextInfo {
  used?: number;
  size?: number;
  cost?: UsageInfo['cost'];
  /** The agent can shorten it. */
  can?: boolean;
  /** Shortened since its last answer: how much is left is known with the next one. */
  short?: boolean;
}

/**
 * saving: the state of the files is being kept, before the turn or after it. starting: the agent's program is. files:
 * another session is changing the project's files, and this turn wants to. shortening: no turn, the agent shortens its context.
 */
export type TurnStep = 'saving' | 'starting' | 'files' | 'shortening';

export type RoomEvent =
  | { type: 'message'; message: ChatMessage }
  /**
   * A streaming message grew: `text` replaces everything from offset `at` on (the same for `thought`), `tools` replaces
   * the tool list. Answers only grow while they stream, so each update carries just the new part.
   */
  | { type: 'message-delta'; id: string; at: number; text: string; thoughtAt?: number; thought?: string; tools?: ToolEvent[] }
  | { type: 'messages-reset'; messages: ChatMessage[] }
  | { type: 'tasks'; tasks: TaskInfo[] }
  | { type: 'permissions'; permissions: PermissionRequestInfo[] }
  | { type: 'status'; activeAgentId?: string; step?: TurnStep; waitsFor?: string; queue: string[]; asking?: { from: string; to: string } }
  | { type: 'settings'; settings: RoomSettings }
  | { type: 'context'; context: Record<string, ContextInfo> }
  | { type: 'agent-log'; agentId: string; line: string };

export interface PermissionAsk {
  title: string;
  kind?: string;
  detail?: string;
  /** The files it is about, when the agent says so. */
  paths?: string[];
  /** What the agent sent, whole, to tell apart requests that look alike in `detail`; none when it told no more than a title and files. */
  raw?: string;
  /** The command it would run, whole, what the agent says it is for, and what else it tells (the folder it runs in …). */
  command?: string;
  about?: string;
  beside?: string;
  options: PermissionOption[];
  /** MCP server the tool belongs to, when the agent says so. */
  mcpServer?: string;
  /** A sub-agent asks: what it was started for. */
  sub?: string;
}

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

/** How much of its context an agent has used, and what its session cost so far (when the agent says). */
export interface UsageInfo {
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string };
  /** API agents: this turn's tokens. */
  input?: number;
  output?: number;
  /** ACP agents that say so: tokens the session has used so far, without those read from a cache. */
  tokens?: number;
}

export interface DriverEvents {
  onText(chunk: string): void;
  /** The agent's to-do plan, whole each time (an empty list removes it). */
  onPlan?(entries: PlanEntry[]): void;
  onUsage?(u: UsageInfo): void;
  onThought?(chunk: string): void;
  /** detail: the tool's input/output so far, when the driver has them. */
  onTool(ev: ToolEvent, detail?: ToolDetail): void;
  /** An image in a tool's result (base64): kept as a file, the id goes in the tool's details. */
  onImage?(data: string): { id: string; mime: string } | undefined;
  /** The oldest part of the conversation was left out: with it, the model could not take the message. */
  onForgot?(): void;
  /** Resolve with the chosen optionId, or null to cancel. */
  onPermission(req: PermissionAsk): Promise<string | null>;
}

/** A prompt refused before it reached the agent (busy, mode not set, no session): the room keeps its messages unsent. */
export class NotSentError extends Error {
  readonly notSent = true;
}

/** A message that is by itself longer than the model can take: a shorter one may go through. */
export class TooLongError extends Error {
  readonly tooLong = true;
}

/**
 * An error told in a line (`brief`), with what few need to read (a command, a program's output) apart: the window keeps
 * that folded. Its message stays whole, for the log and for agents.
 */
export function inShort<E extends Error>(e: E, brief: string, detail?: string): E & { brief: string; detail?: string } {
  return Object.assign(e, { brief, detail: detail?.trim() || undefined });
}

export const shortError = (brief: string, detail = '') => inShort(new Error(`${brief}\n${detail}`.trim()), brief, detail);

/** How an error is shown. One nobody cut in two, a program's whole output maybe, is told by its beginning when it is long. */
export function toldError(e: any): { text: string; detail?: string } {
  if (typeof e?.brief === 'string') return { text: e.brief, detail: e.detail };
  const all = String(e?.message ?? e).trim();
  if (all.length <= 300 && all.split('\n').length <= 4) return { text: all };
  const first = all.split('\n', 1)[0].trim();
  return { text: first.length > 200 ? `${first.slice(0, 200)}…` : first, detail: all };
}

export interface PromptResult {
  stopReason: string;
  /** Cancelled before the prompt reached the agent (e.g. stopped while it was starting). */
  notSent?: boolean;
}

export interface AgentDriver {
  readonly profile: AgentProfile;
  readonly cwd: string;
  start(): Promise<void>;
  setRole(role: Role): Promise<void>;
  /** One at a time: a second call while one runs is rejected. */
  prompt(text: string, ev: DriverEvents, extra?: PromptExtra): Promise<PromptResult>;
  /** Stops the running prompt; a cancel during its start keeps the prompt from going out. */
  cancel(): Promise<void>;
  dispose(): Promise<void>;
  /** True from the moment prompt() is called until it returns. */
  isBusy(): boolean;
  /** After start(): the model asked for, when the agent doesn't have it and answers with its default one. */
  readonly missingModel?: string;
  /** Changes when the agent's conversation memory starts over (a new session or process). */
  sessionKey?(): string;
  /**
   * Switches the model and how hard it thinks, keeping the conversation: on the running session, or for the next one.
   * False when it can't (the agent doesn't offer that model live, or going back to its default), and the driver has to
   * start over.
   */
  setModel?(model: string | undefined, effort?: string): Promise<boolean>;
  /** Whether the running session has something the agent can shorten (see compact). */
  canCompact?(): boolean;
  /**
   * The agent sums up what its session remembers and goes on with that. False when it was stopped; throws when it didn't work, with everything as
   * it was. `onForgot`: the oldest part was too long to go into the summary as well.
   */
  compact?(onForgot?: () => void): Promise<boolean>;
  /** Set by the room: called when the running session is gone with its program, and what it remembered with it. */
  onGone?: () => void;
  /** What the started session offers (ACP agents). */
  describe?(): { agent: string; models: ModelEntry[]; currentModel?: string; modes: string[]; images: boolean };
}

export const DEFAULT_SETTINGS: RoomSettings = {
  mode: 'chat',
  memberIds: [],
  executorIds: [],
  autoApproveEdits: true,
  autoApproveCommands: false,
  maxHops: 8,
  maxConcurrentTasks: 2,
  autoReview: false,
  taskApproval: true,
  redoLimit: 2,
};
