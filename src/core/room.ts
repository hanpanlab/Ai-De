// The Room: shared transcript, routing between agents, roles, permissions and worktree tasks.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as G from './git';
import {
  DEFAULT_SETTINGS,
  type AgentDriver,
  type AgentProfile,
  type ChatMessage,
  type PermissionAsk,
  type PermissionRequestInfo,
  type Role,
  type RoomEvent,
  type RoomSettings,
  type RoomSnapshot,
  type TaskInfo,
} from './types';

export interface RoomOptions {
  projectDir: string;
  profiles: AgentProfile[];
  settings?: Partial<RoomSettings>;
  messages?: ChatMessage[];
  tasks?: TaskInfo[];
  worktreeRoot: string;
  createDriver(profile: AgentProfile, cwd: string, log: (line: string) => void): AgentDriver;
  onEvent(ev: RoomEvent): void;
  persist?(data: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void;
  /** The user's instructions for this agent (global, project, plugins, per-agent), already formatted. Empty when none. */
  instructions?(profile: AgentProfile): string;
}

interface QueueItem {
  agentId: string;
  askedBy?: string;
}

const RECENT_CONTEXT = 20;
const MAX_KEEP = 1000;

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
    this.emit({ type: 'status', activeAgentId: this.active, queue: this.queue.map((q) => q.agentId) });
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
    this.addMessage({ author: 'user', kind: 'text', text: trimmed });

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
    return !!this.active || this.queue.length > 0 || this.tasks.some((t) => t.status === 'running' || t.status === 'queued');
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
      else if (m.author !== agentId) fresh.push(m);
    }
    return { history, fresh };
  }

  private label(author: string): string {
    if (author === 'user') return '@user (사용자)';
    if (author === 'system') return '[AgentIDE]';
    const p = this.profile(author);
    return p ? `@${p.id} (${p.name})` : `@${author}`;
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
      this.roleText(role, profile),
      '[안내 끝]',
      ...(instructions ? [instructions] : []),
      '',
    ].join('\n');
  }

  private buildPrompt(profile: AgentProfile, role: Role, { history, fresh: delta }: { history: ChatMessage[]; fresh: ChatMessage[] }): string {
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
      for (const m of history) out += `${m.author === profile.id ? `@${profile.id} (너)` : this.label(m.author)}: ${m.text}\n\n`;
      out += '[기록 끝]\n';
    }
    out += '[대화방 새 메시지]\n';
    if (!delta.length) out += '(새 메시지 없음)\n';
    for (const m of delta) out += `${this.label(m.author)}: ${m.text}\n\n`;
    out += '[끝]\n';
    out += `(지금 네 역할: ${role === 'leader' ? '리더/실행 담당' : role === 'advisor' ? '자문 - 수정 금지' : '작업자'})`;
    return out;
  }

  private async runTurn(item: QueueItem): Promise<void> {
    const profile = this.profile(item.agentId);
    if (!profile || !profile.enabled) return;
    const role = this.roleOf(profile.id);
    const driver = this.mainDriver(profile);
    const delta = this.collectDelta(profile.id);
    const prompt = this.buildPrompt(profile, role, delta);
    const msg = this.addMessage({ author: profile.id, kind: 'text', text: '', streaming: true });
    const ownIndex = this.messages.length - 1;
    this.active = profile.id;
    this.activeDriver = driver;
    this.emitStatus();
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
          this.checkAdvisorTool(profile, role, t.id, t.kind, t.status, t.title);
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
    if (failed || this.stopRequested) return;
    this.route(profile, role, msg.text, item);
  }

  private route(profile: AgentProfile, role: Role, text: string, item: QueueItem): void {
    if (role === 'leader' && this.settings.mode === 'parallel') {
      for (const t of this.parseTasks(text)) void this.createTask(t.agentId, t.description, profile.id);
    }
    const mentions = this.parseMentions(text, false).filter((id) => id !== profile.id);
    const targets: QueueItem[] = mentions.map((id) => ({ agentId: id, askedBy: profile.id }));
    if (!targets.length && this.settings.mode !== 'chat' && role === 'advisor' && item.askedBy && item.askedBy !== 'user') {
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

  private checkAdvisorTool(profile: AgentProfile, role: Role, toolId: string, kind: string | undefined, status: string, title: string): void {
    if (role !== 'advisor') return;
    if (!kind || !['edit', 'delete', 'move', 'execute'].includes(kind)) return;
    if (status === 'failed' || status === 'pending') return;
    const key = `${profile.id}:${toolId}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.system(`⚠ ${profile.name}은(는) 자문 역할인데 ${kind === 'execute' ? '명령 실행' : '파일 수정'} 도구를 썼어: ${title}`);
  }

  private async decidePermission(profile: AgentProfile, role: Role, ask: PermissionAsk, taskId?: string): Promise<string | null> {
    const allow = ask.options.find((o) => o.kind === 'allow_once') ?? ask.options.find((o) => o.kind.startsWith('allow'));
    const reject = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind.startsWith('reject'));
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
      const driver = this.opts.createDriver(profile, task.worktree, (line) => this.emit({ type: 'agent-log', agentId: profile.id, line: `[#${task.id}] ${line}` }));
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
      this.system(`작업 #${t.id} 병합 실패. 병합은 취소했어.\n${r.output.slice(0, 1500)}`);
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
