// The Room: shared transcript, routing between agents, roles, permissions and worktree tasks.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Checkpoints } from './checkpoints';
import * as G from './git';
import {
  DEFAULT_SETTINGS,
  type AgentDriver,
  type AgentProfile,
  type ChatMessage,
  type FileChange,
  type KeptFile,
  type PermissionAsk,
  type PermissionRequestInfo,
  type Role,
  type RoomEvent,
  type RoomSettings,
  type RoomSnapshot,
  type TaskInfo,
  type ToolEvent,
} from './types';

/** Name of AgentIDE's own MCP server (ask_agent, list_agents) given to ACP agents. */
export const BRIDGE_SERVER = 'agentide';

export interface RoomOptions {
  projectDir: string;
  profiles: AgentProfile[];
  settings?: Partial<RoomSettings>;
  messages?: ChatMessage[];
  tasks?: TaskInfo[];
  worktreeRoot: string;
  createDriver(profile: AgentProfile, cwd: string, log: (line: string) => void, ctx?: { taskId?: string }): AgentDriver;
  onEvent(ev: RoomEvent): void;
  persist?(data: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void;
  /** The user's instructions for this agent (global, project, plugins, per-agent), already formatted. Empty when none. */
  instructions?(profile: AgentProfile): string;
  /** Snapshots of the project's files around each turn, for undo. */
  checkpoints?: Checkpoints;
  /** Whether this agent's sessions get the ask_agent tool. */
  canAsk?(profile: AgentProfile): boolean;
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
  /** "user", an agent id, or "review" for automatic reviews (no advisor-return routing). */
  askedBy?: string;
  review?: ReviewRequest;
  /** The author's turn after a review sent it back: its @reviewer replies don't start a new exchange. */
  reviewedBy?: string;
}

const RECENT_CONTEXT = 20;
const MAX_KEEP = 1000;
/** Files listed on a message; the count stays exact. */
const MAX_LISTED = 200;
/** Automatic reviews per user message (each fix gets re-reviewed, up to this many). */
const MAX_REVIEWS = 2;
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
  return (
    `\n그대로 둔 파일 ${kept.length}개:` +
    (ignored ? ` ${ignored} (되돌린 .gitignore에 있어서)` : '') +
    (link ? ` ${link} (프로젝트 밖으로 이어진 링크 폴더라서)` : '')
  );
}

function shortId(): string {
  return randomUUID().slice(0, 8);
}

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export class Room {
  readonly projectDir: string;
  private profiles: AgentProfile[];
  private settings: RoomSettings;
  private messages: ChatMessage[];
  private tasks: TaskInfo[];
  private drivers = new Map<string, AgentDriver>();
  private taskDrivers = new Map<string, AgentDriver>();
  private cursor = new Map<string, number>();
  private introduced = new Set<string>();
  /** Instructions each agent's session last received, to re-send them after an edit. */
  private insSeen = new Map<string, string>();
  /** Messages before this index were already answered before the current agent sessions started. */
  private historyEnd = 0;
  private queue: QueueItem[] = [];
  private hopsLeft = 0;
  private pumping = false;
  private stopRequested = false;
  private active?: string;
  private activeDriver?: AgentDriver;
  private permissions = new Map<string, { info: PermissionRequestInfo; resolve: (v: string | null) => void }>();
  private emitTimers = new Map<string, NodeJS.Timeout>();
  private persistTimer?: NodeJS.Timeout;
  private gitRepo = false;
  private warned = new Set<string>();
  /** The user message that started the current round; gets the checkpoint taken before the first turn. */
  private roundUser?: ChatMessage;
  private reviewsLeft = 0;
  private asking?: { from: string; to: string };
  private askDriver?: AgentDriver;
  private cpNoted = false;

  constructor(private opts: RoomOptions) {
    this.projectDir = opts.projectDir;
    this.profiles = opts.profiles;
    this.settings = { ...DEFAULT_SETTINGS, ...(opts.settings ?? {}) };
    this.messages = (opts.messages ?? []).map((m) => ({ ...m, streaming: false }));
    this.tasks = (opts.tasks ?? []).map((t) => (t.status === 'running' || t.status === 'queued' ? { ...t, status: 'cancelled', error: '앱이 다시 시작돼서 중단됐어' } : t));
    // Fresh agent sessions after a restart get the recent context once, marked as already answered.
    this.historyEnd = this.messages.length;
    const start = Math.max(0, this.messages.length - RECENT_CONTEXT);
    for (const p of this.profiles) this.cursor.set(p.id, start);
  }

  async init(): Promise<void> {
    this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
  }

  // ---------------------------------------------------------------- snapshot / events

  snapshot(): RoomSnapshot {
    return {
      projectDir: this.projectDir,
      settings: this.settings,
      messages: this.messages,
      tasks: this.tasks,
      permissions: [...this.permissions.values()].map((p) => p.info),
      activeAgentId: this.active,
      queue: this.queue.map((q) => q.agentId),
      isGitRepo: this.gitRepo,
      asking: this.asking,
      checkpointsOff: this.opts.checkpoints ? this.opts.checkpoints.disabled : '이 방에는 되돌리기 저장소가 없어',
    };
  }

  private emit(ev: RoomEvent): void {
    try {
      this.opts.onEvent(ev);
    } catch {
      /* listeners must not break the room */
    }
  }

  private emitMessage(m: ChatMessage, force = false): void {
    if (force) {
      const t = this.emitTimers.get(m.id);
      if (t) clearTimeout(t);
      this.emitTimers.delete(m.id);
      this.emit({ type: 'message', message: { ...m, tools: m.tools ? [...m.tools] : undefined } });
      this.schedulePersist();
      return;
    }
    if (this.emitTimers.has(m.id)) return;
    this.emitTimers.set(
      m.id,
      setTimeout(() => {
        this.emitTimers.delete(m.id);
        this.emit({ type: 'message', message: { ...m, tools: m.tools ? [...m.tools] : undefined } });
      }, 80),
    );
  }

  private emitStatus(): void {
    this.emit({ type: 'status', activeAgentId: this.active, queue: this.queue.map((q) => q.agentId), asking: this.asking });
  }

  private emitTasks(): void {
    this.emit({ type: 'tasks', tasks: this.tasks.map((t) => ({ ...t })) });
    this.schedulePersist();
  }

  private emitPermissions(): void {
    this.emit({ type: 'permissions', permissions: [...this.permissions.values()].map((p) => p.info) });
  }

  private schedulePersist(): void {
    if (!this.opts.persist || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flush();
    }, 1000);
  }

  flush(): void {
    if (!this.opts.persist) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.opts.persist({ settings: this.settings, messages: this.messages.slice(-MAX_KEEP), tasks: this.tasks });
  }

  private addMessage(partial: Omit<ChatMessage, 'id' | 'ts'>): ChatMessage {
    const m: ChatMessage = { id: randomUUID(), ts: Date.now(), ...partial };
    this.messages.push(m);
    if (this.messages.length > MAX_KEEP + 200) {
      const drop = this.messages.length - MAX_KEEP;
      this.messages.splice(0, drop);
      for (const [k, v] of this.cursor) this.cursor.set(k, Math.max(0, v - drop));
      this.emit({ type: 'messages-reset', messages: this.messages });
    }
    this.emitMessage(m, true);
    return m;
  }

  private system(text: string, share = false, taskId?: string): ChatMessage {
    return this.addMessage({ author: 'system', kind: 'system', text, share, taskId });
  }

  // ---------------------------------------------------------------- profiles & settings

  enabledProfiles(): AgentProfile[] {
    return this.profiles.filter((p) => p.enabled);
  }

  private profile(id: string): AgentProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  async updateProfiles(profiles: AgentProfile[]): Promise<void> {
    // Fields that don't change how the agent process runs; editing them keeps the agent's session.
    const key = (p: AgentProfile) => JSON.stringify({ ...p, note: undefined, color: undefined, instructions: undefined });
    const old = new Map(this.profiles.map((p) => [p.id, key(p)]));
    this.profiles = profiles;
    for (const [id, d] of [...this.drivers]) {
      const now = profiles.find((p) => p.id === id);
      if (!now || !now.enabled || key(now) !== old.get(id)) {
        this.drivers.delete(id);
        this.introduced.delete(id);
        await d.dispose();
      }
    }
    for (const p of profiles) if (!this.cursor.has(p.id)) this.cursor.set(p.id, Math.max(0, this.messages.length - RECENT_CONTEXT));
  }

  updateSettings(patch: Partial<RoomSettings>): RoomSettings {
    this.settings = { ...this.settings, ...patch };
    this.emit({ type: 'settings', settings: this.settings });
    this.schedulePersist();
    return this.settings;
  }

  leaderId(): string | undefined {
    const enabled = this.enabledProfiles();
    if (this.settings.leaderId && enabled.some((p) => p.id === this.settings.leaderId)) return this.settings.leaderId;
    return enabled[0]?.id;
  }

  roleOf(agentId: string): Role {
    if (this.settings.mode === 'chat') return this.settings.executorIds.includes(agentId) ? 'leader' : 'advisor';
    return agentId === this.leaderId() ? 'leader' : 'advisor';
  }

  // ---------------------------------------------------------------- user input

  parseMentions(text: string, allowAll: boolean): string[] {
    const ids = new Map(this.enabledProfiles().map((p) => [p.id.toLowerCase(), p.id]));
    const out: string[] = [];
    const re = /(^|[^\w@])@([A-Za-z0-9][A-Za-z0-9_-]*)/g;
    let m: RegExpExecArray | null;
    const clean = stripCode(text);
    while ((m = re.exec(clean))) {
      const key = m[2].toLowerCase();
      if (allowAll && (key === 'all' || key === '모두')) {
        for (const p of this.enabledProfiles()) if (!out.includes(p.id)) out.push(p.id);
        continue;
      }
      const id = ids.get(key);
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  /** Lines like "/task @agent description" create parallel tasks. */
  private parseTasks(text: string): { agentId: string; description: string }[] {
    const out: { agentId: string; description: string }[] = [];
    const ids = new Map(this.enabledProfiles().map((p) => [p.id.toLowerCase(), p.id]));
    for (const line of stripCode(text).split(/\r?\n/)) {
      const m = /^\s*\/task\s+@([A-Za-z0-9_-]+)\s+(.+)$/i.exec(line);
      if (m && ids.has(m[1].toLowerCase())) out.push({ agentId: ids.get(m[1].toLowerCase())!, description: m[2].trim() });
    }
    return out;
  }

  postUser(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.stopRequested = false;
    this.roundUser = this.addMessage({ author: 'user', kind: 'text', text: trimmed });
    this.reviewsLeft = MAX_REVIEWS;

    const tasks = this.parseTasks(trimmed);
    for (const t of tasks) void this.createTask(t.agentId, t.description, 'user');

    const withoutTasks = trimmed
      .split(/\r?\n/)
      .filter((l) => !/^\s*\/task\s+@/i.test(l))
      .join('\n');
    if (!withoutTasks.trim()) return;

    const enabled = this.enabledProfiles();
    if (!enabled.length) {
      this.system('켜진 에이전트가 없어. 왼쪽 에이전트 목록에서 하나 이상 켜 줘.');
      return;
    }
    let recipients = this.parseMentions(withoutTasks, true);
    if (!recipients.length) {
      if (this.settings.mode === 'chat') recipients = enabled.map((p) => p.id);
      else recipients = [this.leaderId()!];
    }
    this.hopsLeft = this.settings.maxHops;
    for (const id of recipients) this.enqueue({ agentId: id, askedBy: 'user' });
    void this.pump();
  }

  private enqueue(item: QueueItem): boolean {
    if (this.queue.some((q) => q.agentId === item.agentId)) return false;
    this.queue.push(item);
    this.emitStatus();
    return true;
  }

  stop(): void {
    this.stopRequested = true;
    const dropped = this.queue.length;
    this.queue = [];
    void this.activeDriver?.cancel();
    void this.askDriver?.cancel();
    for (const [, p] of this.permissions) p.resolve(null);
    this.permissions.clear();
    this.emitPermissions();
    this.emitStatus();
    if (this.active || dropped) this.system('중단했어.');
  }

  /** Ends every agent session so the next turn starts a fresh one (e.g. after MCP servers change). Idle only. */
  async restartAgents(): Promise<boolean> {
    if (this.isBusy()) return false;
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    this.introduced.clear();
    this.insSeen.clear();
    this.historyEnd = this.messages.length;
    const start = Math.max(0, this.messages.length - RECENT_CONTEXT);
    for (const p of this.profiles) this.cursor.set(p.id, start);
    return true;
  }

  /** True while a turn runs, turns are queued or a task is running. */
  isBusy(): boolean {
    return this.turnRunning() || this.tasks.some((t) => t.status === 'running' || t.status === 'queued');
  }

  /** A main-room turn runs or waits (parallel tasks work in their own folders and don't count). */
  private turnRunning(): boolean {
    return !!this.active || this.queue.length > 0 || !!this.asking;
  }

  async clear(): Promise<void> {
    this.stop();
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    this.introduced.clear();
    this.insSeen.clear();
    this.messages = [];
    this.historyEnd = 0;
    for (const p of this.profiles) this.cursor.set(p.id, 0);
    this.emit({ type: 'messages-reset', messages: [] });
    this.schedulePersist();
  }

  answerPermission(id: string, optionId: string | null): void {
    const p = this.permissions.get(id);
    if (!p) return;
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
    }
    return d;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.stopRequested) {
        const item = this.queue.shift()!;
        await this.runTurn(item);
      }
    } finally {
      this.pumping = false;
      this.active = undefined;
      this.activeDriver = undefined;
      this.emitStatus();
    }
  }

  /** What the agent hasn't seen: history (answered before its session started) and fresh messages. */
  private collectDelta(agentId: string): { history: ChatMessage[]; fresh: ChatMessage[] } {
    const from = this.cursor.get(agentId) ?? 0;
    const history: ChatMessage[] = [];
    const fresh: ChatMessage[] = [];
    for (let i = from; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m.streaming || m.kind === 'error') continue;
      if (m.kind === 'system' && !m.share) continue;
      if (m.taskId && m.author !== 'user') continue; // task progress lives in its own worktree session
      if (i < this.historyEnd) history.push(m);
      else if (m.author !== agentId && m.askedBy !== agentId) fresh.push(m); // an answer to its own question came back as the tool result
    }
    return { history, fresh };
  }

  private label(author: string): string {
    if (author === 'user') return '@user (사용자)';
    if (author === 'system') return '[AgentIDE]';
    const p = this.profile(author);
    return p ? `@${p.id} (${p.name})` : `@${author}`;
  }

  /** One transcript line for a prompt, with what kind of message it is. */
  private line(m: ChatMessage, self?: string): string {
    const who = m.author === self ? `@${self} (너)` : this.label(m.author);
    const q = m.question ? (m.question.length > 200 ? m.question.slice(0, 200) + '…' : m.question) : '';
    const tag = m.askedBy
      ? ` [@${m.askedBy}의 질문 "${q}"에 대한 답]`
      : m.review
        ? ` [자동 리뷰. @${m.review.authorId}는 필요하면 고치기만 하고, 리뷰어에게 @로 따로 답하지 않아도 돼]`
        : '';
    return `${who}${tag}: ${m.text}\n\n`;
  }

  private roleText(role: Role, profile: AgentProfile): string {
    const others = this.enabledProfiles().filter((p) => p.id !== profile.id);
    const advisors = others.map((p) => '@' + p.id).join(', ') || '(없음)';
    if (role === 'advisor') {
      return '역할: 자문. 파일을 수정하거나 명령을 실행하지 마. 코드를 읽고 의견, 리뷰, 대안을 내.';
    }
    if (role === 'worker') {
      return '역할: 작업자. 지정된 작업 폴더(별도 git worktree)에서만 파일을 수정하고 명령을 실행해.';
    }
    let t = `역할: 리더(실행 담당). 작업 폴더의 파일을 수정하고 명령을 실행할 수 있어. 다른 에이전트(${advisors})에게 의견이 필요하면 @이름 으로 물어. 그 답은 다음 차례에 전달돼.`;
    if (this.settings.mode === 'parallel' && this.gitRepo) {
      t += ' 나눠서 동시에 할 일이 있으면 줄 맨 앞에 `/task @에이전트 작업 내용` 형식으로 써. 그 에이전트가 별도 브랜치(git worktree)에서 작업하고 결과가 방에 보고돼.';
    }
    return t;
  }

  private instructionsFor(profile: AgentProfile): string {
    try {
      return this.opts.instructions?.(profile)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private preamble(profile: AgentProfile, role: Role, cwd: string, instructions = ''): string {
    const people = ['@user (사용자)', ...this.enabledProfiles().map((p) => `@${p.id} (${p.name}${p.id === profile.id ? ', 너' : ''})`)].join(', ');
    return [
      '[AgentIDE 안내]',
      `너는 AgentIDE 대화방의 참가자 "${profile.name}"(호출 이름 @${profile.id})야. 이 방에는 사용자와 여러 AI 에이전트가 함께 있어.`,
      `참가자: ${people}`,
      `작업 폴더: ${cwd}`,
      '규칙:',
      '- 대화방의 새 메시지는 [대화방 새 메시지] 블록으로 전달되고, 네 답은 그대로 방에 올라가.',
      '- 특정 에이전트에게 말을 걸거나 의견을 물을 때만 @이름 을 써(예: @gemini). 그냥 언급할 때는 @ 없이 이름만 써. @를 쓰면 그 에이전트 차례가 돼.',
      '- 답은 짧고 핵심만, 사용자가 쓰는 언어로 해.',
      ...(cwd === this.projectDir && this.opts.canAsk?.(profile) && this.enabledProfiles().length > 1
        ? ['- 작업하다가 다른 에이전트의 의견이 바로 필요하면 agentide MCP 서버의 ask_agent 도구로 물어봐. 답이 도구 결과로 바로 와서 턴을 끝내지 않고 이어 갈 수 있어. 짧은 확인용이고, 긴 논의는 @이름 으로 해.']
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
  ): string {
    let out = '';
    const ins = this.instructionsFor(profile);
    if (!this.introduced.has(profile.id)) {
      out += this.preamble(profile, role, this.projectDir, ins);
      this.introduced.add(profile.id);
    } else if ((this.insSeen.get(profile.id) ?? '') !== ins) {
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
        for (const m of delta) out += this.line(m);
        out += '[참고 끝]\n';
      }
    } else {
      out += '[대화방 새 메시지]\n';
      if (!delta.length) out += '(새 메시지 없음)\n';
      for (const m of delta) out += this.line(m);
      out += '[끝]\n';
    }
    if (extra) out += extra;
    out += `(지금 네 역할: ${role === 'leader' ? '리더/실행 담당' : role === 'advisor' ? '자문 - 수정 금지' : '작업자'})`;
    return out;
  }

  private async runTurn(item: QueueItem): Promise<void> {
    const profile = this.profile(item.agentId);
    if (!profile || !profile.enabled) return;
    // A reviewer only reads, whatever its usual role.
    const role: Role = item.review ? 'advisor' : this.roleOf(profile.id);
    const driver = this.mainDriver(profile);
    this.active = profile.id;
    this.activeDriver = driver;
    this.emitStatus();
    const before = await this.snap(`@${profile.id} 차례 전`);
    if (before && this.roundUser && !this.roundUser.checkpoint) {
      this.roundUser.checkpoint = before;
      this.emitMessage(this.roundUser, true);
    }
    if (this.stopRequested) return;
    const extra = item.review ? await this.reviewBlock(item.review).catch((e) => `[자동 리뷰 요청] 변경 내용을 읽지 못했어 (${e?.message ?? e}). 리뷰는 건너뛰어도 돼.\n`) : '';
    const delta = this.collectDelta(profile.id);
    const prompt = this.buildPrompt(profile, role, delta, extra);
    const msg = this.addMessage({
      author: profile.id,
      kind: 'text',
      text: '',
      streaming: true,
      review: item.review ? { authorId: item.review.authorId, taskId: item.review.taskId } : undefined,
    });
    const ownIndex = this.messages.length - 1;
    let failed = false;
    try {
      await driver.setRole(role);
      await driver.prompt(prompt, {
        onText: (c) => {
          msg.text += c;
          this.emitMessage(msg);
        },
        onThought: (c) => {
          msg.thought = (msg.thought ?? '') + c;
          this.emitMessage(msg);
        },
        onTool: (t) => {
          const tools = (msg.tools ??= []);
          const i = tools.findIndex((x) => x.id === t.id);
          if (i >= 0) tools[i] = t;
          else tools.push(t);
          this.checkAdvisorTool(profile, role, t);
          this.emitMessage(msg);
        },
        onPermission: (ask) => this.decidePermission(profile, role, ask),
      });
    } catch (e: any) {
      failed = true;
      msg.kind = 'error';
      msg.text = (msg.text ? msg.text + '\n\n' : '') + `오류: ${e?.message ?? e}`;
    } finally {
      msg.streaming = false;
      if (!msg.text.trim()) msg.text = this.stopRequested ? '(중단됨)' : '(빈 응답)';
      this.emitMessage(msg, true);
      this.cursor.set(profile.id, ownIndex + 1);
    }
    // Record what the turn changed on disk, even when it failed or was stopped, so it can be undone.
    const after = before ? await this.snap(`@${profile.id} 차례 뒤`) : null;
    if (before && after && before !== after) {
      try {
        const changes = await this.opts.checkpoints!.changes(before, after);
        if (changes.length) {
          msg.files = { before, after, changes: changes.slice(0, MAX_LISTED), total: changes.length };
          this.emitMessage(msg, true);
        }
      } catch {
        /* the files stay, only the list is missing */
      }
    }
    if (failed || this.stopRequested) return;
    if (msg.files && this.settings.autoReview && !item.review) this.enqueueReview({ authorId: profile.id, before: msg.files.before, after: msg.files.after });
    this.route(profile, role, msg.text, item);
  }

  // ---------------------------------------------------------------- checkpoints

  private async snap(label: string): Promise<string | null> {
    const cp = this.opts.checkpoints;
    if (!cp) return null;
    const id = await cp.snapshot(label);
    if (cp.disabled && !this.cpNoted) {
      this.cpNoted = true;
      this.system(`이 프로젝트에서는 턴 되돌리기를 껐어: ${cp.disabled}`);
    }
    return id;
  }

  private requireCheckpoints(): Checkpoints {
    const cp = this.opts.checkpoints;
    if (!cp) throw new Error('되돌리기 저장소가 없어');
    if (cp.disabled) throw new Error(`이 프로젝트에서는 되돌리기가 꺼져 있어: ${cp.disabled}`);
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
  async checkpointRestore(id: string): Promise<{ total: number }> {
    if (this.turnRunning()) throw new Error('에이전트가 답하는 중에는 되돌릴 수 없어. 끝나거나 중단한 뒤에 해 줘.');
    const r = await this.requireCheckpoints().restore(id);
    const n = r.changes.length;
    const names = r.changes.slice(0, 8).map((c) => c.path).join(', ') + (n > 8 ? ` 외 ${n - 8}개` : '');
    const failed = r.errors.length ? `\n되돌리지 못한 파일이 있어: ${r.errors.join('; ').slice(0, 600)}` : '';
    const left = keptNote(r.kept);
    this.addMessage({
      author: 'system',
      kind: 'system',
      share: n > 0,
      text: n
        ? `사용자가 프로젝트 파일 ${n}개를 이전 상태로 되돌렸어: ${names}. 에이전트들은 이 파일들을 다시 읽고 작업해.${failed}${left}`
        : `바꿀 파일이 없었어. 이미 그 상태야.${left}`,
      files: n ? { before: r.backup, after: id, changes: r.changes.slice(0, MAX_LISTED), total: n } : undefined,
      undo: n ? r.backup : undefined,
    });
    return { total: n };
  }

  // ---------------------------------------------------------------- automatic review

  private pickReviewer(authorId: string): string | undefined {
    const others = this.enabledProfiles().filter((p) => p.id !== authorId);
    const chosen = this.settings.reviewerId ? others.find((p) => p.id === this.settings.reviewerId) : undefined;
    return (chosen ?? others[0])?.id;
  }

  /** Puts a review of the author's changes at the front of the queue. */
  private enqueueReview(review: ReviewRequest): void {
    if (this.reviewsLeft <= 0) return;
    const reviewer = this.pickReviewer(review.authorId);
    if (!reviewer) return;
    const existing = this.queue.find((q) => q.agentId === reviewer);
    if (existing) {
      if (existing.review) return;
      existing.review = review;
      this.queue.splice(this.queue.indexOf(existing), 1);
      this.queue.unshift(existing);
    } else {
      if (this.hopsLeft <= 0) return;
      this.hopsLeft--;
      this.queue.unshift({ agentId: reviewer, askedBy: 'review', review });
    }
    this.reviewsLeft--;
    this.emitStatus();
  }

  private async reviewBlock(r: ReviewRequest): Promise<string> {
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
    lines.push('- 파일을 고치거나 명령을 실행하지 마. 필요하면 파일을 읽기만 해.');
    if (truncated) lines.push('- 변경이 길어서 앞부분만 보여 줘. 나머지는 파일을 직접 읽어.');
    return `${lines.join('\n')}\n\`\`\`diff\n${diff || '(변경 내용을 읽지 못했어)'}\n\`\`\`\n`;
  }

  // ---------------------------------------------------------------- in-turn questions (ask_agent)

  /** For list_agents: who is in the room and what they do. */
  listAgents(callerId: string): string {
    const role: Record<Role, string> = { leader: '리더/실행 담당', advisor: '자문', worker: '작업자' };
    return this.enabledProfiles()
      .map((p) => `@${p.id} (${p.name})${p.id === callerId ? ' - 너' : ''} · 역할: ${role[this.roleOf(p.id)]}${p.driver === 'api' ? ' · API' : ''}`)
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
    const others = this.enabledProfiles().filter((p) => p.id !== callerId);
    const target = others.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key);
    if (!target) throw new Error(`"${targetRaw}" 에이전트가 없거나 꺼져 있어. 물어볼 수 있는 에이전트: ${others.map((p) => p.id).join(', ') || '(없음)'}`);
    if (this.hopsLeft <= 0) throw new Error(`이번 메시지에서 에이전트끼리 주고받는 횟수 한도(${this.settings.maxHops}회)를 다 썼어.`);
    const driver = this.mainDriver(target);
    if (driver.isBusy()) throw new Error(`${target.name}은(는) 지금 다른 일을 하는 중이야.`);
    this.hopsLeft--;
    const ask =
      `[질문] ${this.label(callerId)}가 자기 턴 도중에 너에게 묻고 있어. 네 답은 @${callerId}에게 바로 전달되고 대화방에도 보여.\n` +
      '- 이 질문에만 짧고 정확하게 답해.\n- 파일을 고치거나 명령을 실행하지 마. 필요하면 파일을 읽기만 해.\n- 답에 @이름 을 쓰지 마.\n' +
      `질문: ${q}\n`;
    // Recent room messages as context only: the target's cursor stays, so its own turn still gets them.
    const prompt = this.buildPrompt(target, 'advisor', { history: [], fresh: this.collectDelta(target.id).fresh.slice(-8) }, ask, true);
    const msg = this.addMessage({ author: target.id, kind: 'text', text: '', streaming: true, askedBy: callerId, question: q.slice(0, 2000) });
    this.asking = { from: callerId, to: target.id };
    this.askDriver = driver;
    this.emitStatus();
    const onAbort = () => void driver.cancel();
    signal?.addEventListener('abort', onAbort);
    let error: string | undefined;
    try {
      await driver.setRole('advisor');
      await driver.prompt(prompt, {
        onText: (c) => {
          msg.text += c;
          this.emitMessage(msg);
        },
        onThought: (c) => {
          msg.thought = (msg.thought ?? '') + c;
          this.emitMessage(msg);
        },
        onTool: (t) => {
          const tools = (msg.tools ??= []);
          const i = tools.findIndex((x) => x.id === t.id);
          if (i >= 0) tools[i] = t;
          else tools.push(t);
          this.checkAdvisorTool(target, 'advisor', t);
          this.emitMessage(msg);
        },
        onPermission: (a) => this.decidePermission(target, 'advisor', a),
      });
    } catch (e: any) {
      error = String(e?.message ?? e);
      msg.kind = 'error';
      msg.text = (msg.text ? msg.text + '\n\n' : '') + `오류: ${error}`;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      msg.streaming = false;
      const cancelled = !!signal?.aborted || this.stopRequested;
      if (!msg.text.trim()) msg.text = cancelled ? '(중단됨)' : '(빈 응답)';
      this.emitMessage(msg, true);
      this.asking = undefined;
      this.askDriver = undefined;
      this.emitStatus();
    }
    if (signal?.aborted || this.stopRequested) throw new Error('질문이 취소됐어');
    if (error) throw new Error(`${target.name}이(가) 답하지 못했어: ${error}`);
    return msg.text.trim();
  }

  private route(profile: AgentProfile, role: Role, text: string, item: QueueItem): void {
    if (role === 'leader' && this.settings.mode === 'parallel') {
      for (const t of this.parseTasks(text)) void this.createTask(t.agentId, t.description, profile.id);
    }
    // Replying to a review with "@reviewer thanks" would start a back-and-forth; a fix gets re-reviewed anyway.
    const mentions = this.parseMentions(text, false).filter((id) => id !== profile.id && id !== item.reviewedBy);
    const targets: QueueItem[] = mentions.map((id) => ({
      agentId: id,
      askedBy: profile.id,
      reviewedBy: item.review && id === item.review.authorId ? profile.id : undefined,
    }));
    if (!targets.length && this.settings.mode !== 'chat' && role === 'advisor' && item.askedBy && item.askedBy !== 'user' && item.askedBy !== 'review') {
      // Advisor answers flow back to whoever asked.
      targets.push({ agentId: item.askedBy, askedBy: profile.id });
    }
    for (const t of targets) {
      if (this.queue.some((q) => q.agentId === t.agentId)) continue;
      if (this.hopsLeft <= 0) {
        this.system(`에이전트끼리 주고받는 횟수 한도(${this.settings.maxHops}회)에 닿아서 멈췄어. 이어가려면 메시지를 보내 줘.`);
        return;
      }
      this.hopsLeft--;
      this.enqueue(t);
    }
  }

  private checkAdvisorTool(profile: AgentProfile, role: Role, t: ToolEvent): void {
    const { kind, status, title } = t;
    if (role !== 'advisor') return;
    if (t.mcpServer === BRIDGE_SERVER) return; // asking another agent is not an edit
    if (!kind || !['edit', 'delete', 'move', 'execute'].includes(kind)) return;
    if (status === 'failed' || status === 'pending') return;
    const key = `${profile.id}:${t.id}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.system(`⚠ ${profile.name}은(는) 자문 역할인데 ${kind === 'execute' ? '명령 실행' : '파일 수정'} 도구를 썼어: ${title}`);
  }

  private async decidePermission(profile: AgentProfile, role: Role, ask: PermissionAsk, taskId?: string): Promise<string | null> {
    const allow = ask.options.find((o) => o.kind === 'allow_once') ?? ask.options.find((o) => o.kind.startsWith('allow'));
    const reject = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind.startsWith('reject'));
    // AgentIDE's own tools (ask_agent, list_agents) only talk to the room; any role may use them.
    if (ask.mcpServer === BRIDGE_SERVER && allow) return allow.optionId;
    if (role === 'advisor') {
      this.system(`${profile.name}의 요청을 자동 거부했어(자문 역할): ${ask.title}`);
      return reject?.optionId ?? null;
    }
    const kind = ask.kind ?? 'other';
    if (allow && ['read', 'search', 'fetch', 'think'].includes(kind)) return allow.optionId;
    if (allow && kind === 'edit' && this.settings.autoApproveEdits) return allow.optionId;
    if (allow && kind === 'execute' && this.settings.autoApproveCommands) return allow.optionId;
    const id = randomUUID();
    const info: PermissionRequestInfo = { id, agentId: profile.id, taskId, title: ask.title, kind: ask.kind, detail: ask.detail, options: ask.options };
    return new Promise<string | null>((resolve) => {
      this.permissions.set(id, { info, resolve });
      this.emitPermissions();
    });
  }

  // ---------------------------------------------------------------- parallel tasks

  async createTask(agentId: string, description: string, createdBy: string): Promise<TaskInfo | undefined> {
    const profile = this.profile(agentId);
    if (!profile || !profile.enabled) {
      this.system(`작업을 만들 수 없어: @${agentId} 에이전트가 없거나 꺼져 있어.`);
      return undefined;
    }
    if (!this.gitRepo) this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
    if (!this.gitRepo) {
      this.system('병렬 작업은 git 저장소에서만 쓸 수 있어. 프로젝트 폴더에서 git init 후 커밋을 하나 만들어 줘.');
      return undefined;
    }
    const base = await G.headCommit(this.projectDir);
    if (!base) {
      this.system('병렬 작업을 하려면 커밋이 최소 하나 있어야 해.');
      return undefined;
    }
    const id = shortId();
    const task: TaskInfo = {
      id,
      agentId,
      title: description.split(/\r?\n/)[0].slice(0, 80),
      description,
      status: 'queued',
      branch: `agentide/${agentId}-${id}`,
      worktree: path.join(this.opts.worktreeRoot, id),
      baseCommit: base,
      createdAt: Date.now(),
      createdBy,
    };
    this.tasks.push(task);
    this.emitTasks();
    this.system(`작업 #${id}을 @${agentId}에게 맡겼어: ${task.title}`, true, id);
    this.startQueuedTasks();
    return task;
  }

  private startQueuedTasks(): void {
    const running = this.tasks.filter((t) => t.status === 'running').length;
    let slots = this.settings.maxConcurrentTasks - running;
    for (const t of this.tasks) {
      if (slots <= 0) break;
      if (t.status === 'queued') {
        slots--;
        void this.runTask(t);
      }
    }
  }

  private async runTask(task: TaskInfo): Promise<void> {
    const profile = this.profile(task.agentId);
    if (!profile) return;
    task.status = 'running';
    this.emitTasks();
    const msg = this.addMessage({ author: profile.id, kind: 'text', text: '', streaming: true, taskId: task.id });
    try {
      mkdirSync(this.opts.worktreeRoot, { recursive: true });
      await G.createWorktree(this.projectDir, task.worktree, task.branch, task.baseCommit);
      const driver = this.opts.createDriver(profile, task.worktree, (line) => this.emit({ type: 'agent-log', agentId: profile.id, line: `[#${task.id}] ${line}` }), { taskId: task.id });
      this.taskDrivers.set(task.id, driver);
      await driver.setRole('worker');
      const prompt =
        this.preamble(profile, 'worker', task.worktree, this.instructionsFor(profile)) +
        `[작업 #${task.id}] (요청: ${this.label(task.createdBy)})\n${task.description}\n\n` +
        `이 작업 폴더(${task.worktree})에서만 작업해. 끝나면 바꾼 내용을 3줄 이내로 요약해. git 커밋은 AgentIDE가 대신 하니 하지 않아도 돼.`;
      await driver.prompt(prompt, {
        onText: (c) => {
          msg.text += c;
          this.emitMessage(msg);
        },
        onTool: (t) => {
          const tools = (msg.tools ??= []);
          const i = tools.findIndex((x) => x.id === t.id);
          if (i >= 0) tools[i] = t;
          else tools.push(t);
          this.emitMessage(msg);
        },
        onPermission: (ask) => this.decidePermission(profile, 'worker', ask, task.id),
      });
      if ((task.status as string) === 'cancelled' || (task.status as string) === 'discarded') return;
      const committed = await G.commitAll(task.worktree, `AgentIDE #${task.id} (${profile.name}): ${task.title}`, profile.name);
      task.diffStat = committed ? await G.diffStat(this.projectDir, task.baseCommit, task.branch) : '';
      task.summary = msg.text.trim().slice(-800);
      task.status = 'done';
      this.system(
        `작업 #${task.id} 완료 (@${profile.id}): ${task.title}\n` +
          (committed ? `변경:\n${task.diffStat}\n\n작업 탭에서 diff를 보고 병합하거나 폐기해 줘.` : '바뀐 파일이 없어.') +
          `\n\n요약: ${task.summary}`,
        true,
        task.id,
      );
      if (committed && this.settings.autoReview) this.reviewTask(task);
    } catch (e: any) {
      if ((task.status as string) !== 'cancelled' && (task.status as string) !== 'discarded') {
        task.status = 'failed';
        task.error = String(e?.message ?? e);
        this.system(`작업 #${task.id} 실패: ${task.error}`, true, task.id);
      }
    } finally {
      msg.streaming = false;
      if (!msg.text.trim()) msg.text = '(응답 없음)';
      this.emitMessage(msg, true);
      const d = this.taskDrivers.get(task.id);
      this.taskDrivers.delete(task.id);
      await d?.dispose();
      this.emitTasks();
      this.startQueuedTasks();
    }
  }

  /** Asks another agent to review a finished task before the user merges it. */
  private reviewTask(task: TaskInfo): void {
    const reviewer = this.pickReviewer(task.agentId);
    if (!reviewer || this.queue.some((q) => q.agentId === reviewer)) return;
    if (!this.active && !this.queue.length) this.stopRequested = false;
    this.queue.push({ agentId: reviewer, askedBy: 'review', review: { authorId: task.agentId, taskId: task.id } });
    this.emitStatus();
    void this.pump();
  }

  private findTask(id: string): TaskInfo {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error(`작업 #${id}이 없어`);
    return t;
  }

  async cancelTask(id: string): Promise<void> {
    const t = this.findTask(id);
    if (t.status !== 'running' && t.status !== 'queued') return;
    t.status = 'cancelled';
    const d = this.taskDrivers.get(id);
    await d?.cancel();
    for (const [pid, p] of this.permissions) {
      if (p.info.taskId === id) {
        p.resolve(null);
        this.permissions.delete(pid);
      }
    }
    this.emitPermissions();
    this.emitTasks();
    this.system(`작업 #${id}을 중단했어. 작업 탭에서 폐기하면 worktree가 지워져.`);
  }

  async mergeTask(id: string): Promise<void> {
    const t = this.findTask(id);
    if (t.status !== 'done') throw new Error('완료된 작업만 병합할 수 있어');
    const r = await G.mergeBranch(this.projectDir, t.branch, `AgentIDE: 작업 #${t.id} 병합 (${t.agentId}): ${t.title}`);
    if (!r.ok) {
      const what = r.aborted ? '충돌이 나서 병합을 취소했고, 프로젝트는 병합 전 그대로야.' : '프로젝트는 건드리지 않았어.';
      this.system(`작업 #${t.id} 병합 실패. ${what}\n${r.output.slice(0, 1500)}`);
      throw new Error('병합 실패: ' + r.output.slice(0, 300));
    }
    await G.removeWorktree(this.projectDir, t.worktree, t.branch);
    t.status = 'merged';
    this.emitTasks();
    this.system(`작업 #${t.id}을 병합했어 (@${t.agentId}): ${t.title}`, true, t.id);
  }

  async discardTask(id: string): Promise<void> {
    const t = this.findTask(id);
    if (t.status === 'running' || t.status === 'queued') await this.cancelTask(id);
    await G.removeWorktree(this.projectDir, t.worktree, t.branch);
    t.status = 'discarded';
    this.emitTasks();
    this.system(`작업 #${t.id}을 폐기했어.`);
  }

  async taskDiff(id: string): Promise<string> {
    const t = this.findTask(id);
    if (t.status === 'running') return (await G.workingDiff(t.worktree)).diff;
    if (t.status === 'merged' || t.status === 'discarded') return '';
    return G.diffRange(this.projectDir, t.baseCommit, t.branch);
  }

  // ---------------------------------------------------------------- lifecycle

  async dispose(): Promise<void> {
    this.stop();
    this.flush();
    const all = [...this.drivers.values(), ...this.taskDrivers.values()];
    this.drivers.clear();
    this.taskDrivers.clear();
    await Promise.all(all.map((d) => d.dispose().catch(() => undefined)));
  }
}
