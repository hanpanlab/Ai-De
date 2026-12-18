// Generic ACP (Agent Client Protocol) client driver: agy acp, Claude ACP adapter, codex-acp, gemini CLI, ...
import type { ChildProcess } from 'node:child_process';
import { JsonRpcPeer } from './jsonrpc';
import { killTree, resolveCommand, spawnResolved } from './proc';
import type { AgentDriver, AgentProfile, DriverEvents, Role, ToolEvent } from './types';

declare const __APP_VERSION__: string | undefined;
const CLIENT_INFO = { name: 'AgentIDE', title: 'AgentIDE', version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0' };

export class AcpDriver implements AgentDriver {
  private child?: ChildProcess;
  private rpc?: JsonRpcPeer;
  private sessionId?: string;
  private session: any;
  private starting?: Promise<void>;
  private role: Role = 'advisor';
  private appliedMode?: string;
  private busy = false;
  private events?: DriverEvents;
  private tools = new Map<string, ToolEvent>();
  private disposed = false;

  constructor(
    public readonly profile: AgentProfile,
    public readonly cwd: string,
    private log: (line: string) => void,
    /** MCP servers to give the agent; httpOk says whether it advertised http transport. */
    private mcpServers?: (httpOk: boolean) => any[],
  ) {}

  isBusy(): boolean {
    return this.busy;
  }

  start(): Promise<void> {
    if (this.sessionId) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.doStart().catch((e) => {
        this.starting = undefined;
        void this.kill();
        throw e;
      });
    }
    return this.starting;
  }

  private async doStart(): Promise<void> {
    if (this.disposed) throw new Error('이미 종료된 에이전트야');
    if (!this.profile.command) throw new Error(`${this.profile.name}: 실행 명령이 비어 있어`);
    // In-turn questions to another agent (ask_agent) can take minutes; Claude Code's MCP client honours this.
    const rc = resolveCommand(this.profile.command, this.profile.args ?? [], { MCP_TOOL_TIMEOUT: '1800000', ...(this.profile.env ?? {}) });
    const child = spawnResolved(rc, this.cwd);
    this.child = child;
    const rpc = new JsonRpcPeer(
      (line) => {
        if (child.stdin && !child.stdin.destroyed) child.stdin.write(line + '\n');
      },
      { onRequest: (m, p) => this.onRequest(m, p), onNotification: (m, p) => this.onNotification(m, p) },
      (bad) => this.log(`[stdout] ${bad.slice(0, 300)}`),
    );
    this.rpc = rpc;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => rpc.feed(d));
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) if (line.trim()) this.log(line.slice(0, 500));
    });
    const exited = new Promise<never>((_, reject) => {
      child.on('error', (err) => reject(new Error(`${this.profile.name} 실행 실패: ${err.message}`)));
      child.on('exit', (code) => reject(new Error(`${this.profile.name} 프로세스가 종료됐어 (코드 ${code})`)));
    });
    exited.catch(() => undefined);
    child.on('exit', (code) => {
      this.log(`프로세스 종료 (코드 ${code})`);
      rpc.failAll(new Error(`${this.profile.name} 프로세스가 종료됐어 (코드 ${code})`));
      this.sessionId = undefined;
      this.starting = undefined;
      this.appliedMode = undefined;
      this.child = undefined;
      this.busy = false;
    });

    const init: any = await Promise.race([
      rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: CLIENT_INFO,
      }, 90000),
      exited,
    ]);
    this.log(`연결됨: ${init?.agentInfo?.name ?? '?'} ${init?.agentInfo?.version ?? ''}`);
    let mcp: any[] = [];
    try {
      mcp = this.mcpServers?.(!!init?.agentCapabilities?.mcpCapabilities?.http) ?? [];
    } catch (e: any) {
      this.log(`MCP 서버 설정을 만들지 못했어: ${e?.message ?? e}`);
    }
    if (mcp.length) this.log(`MCP 서버: ${mcp.map((s) => s.name).join(', ')}`);
    const newSession = (servers: any[]) => Promise.race([rpc.request('session/new', { cwd: this.cwd, mcpServers: servers }, 180000), exited]);
    let sess: any;
    try {
      try {
        sess = await newSession(mcp);
      } catch (e: any) {
        // A broken plugin server must not take the agent down with it.
        if (!mcp.length || /auth/i.test(String(e?.message)) || !this.child) throw e;
        this.log(`MCP 서버와 함께 세션을 만들지 못해서 MCP 없이 시작해: ${e?.message ?? e}`);
        sess = await newSession([]);
      }
    } catch (e: any) {
      if (/auth/i.test(String(e?.message))) {
        throw new Error(`${this.profile.name}: 로그인이 필요해. 터미널에서 해당 CLI로 먼저 로그인해 줘. (${e.message})`);
      }
      throw e;
    }
    this.sessionId = sess.sessionId;
    this.session = sess;
    await this.applyModel();
    await this.applyMode();
  }

  private async applyModel(): Promise<void> {
    const want = this.profile.model?.trim();
    if (!want || !this.rpc || !this.sessionId) return;
    try {
      const models: any[] = this.session?.models?.availableModels ?? [];
      if (models.some((m) => m.modelId === want)) {
        await this.rpc.request('session/set_model', { sessionId: this.sessionId, modelId: want }, 30000);
        this.log(`모델: ${want}`);
        return;
      }
      const opt = (this.session?.configOptions ?? []).find((o: any) => o.id === 'model');
      if (opt && (opt.options ?? []).some((o: any) => o.value === want)) {
        await this.rpc.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: want }, 30000);
        this.log(`모델: ${want}`);
        return;
      }
      this.log(`모델 "${want}"을 이 에이전트가 지원하지 않아서 기본 모델을 써`);
    } catch (e: any) {
      this.log(`모델 설정 실패: ${e.message}`);
    }
  }

  private async applyMode(): Promise<void> {
    if (!this.rpc || !this.sessionId) return;
    const want = this.profile.modes?.[this.role];
    if (!want || want === this.appliedMode) return;
    const available: any[] = this.session?.modes?.availableModes ?? [];
    if (available.length && !available.some((m) => m.id === want)) {
      this.log(`모드 "${want}"가 없어서 건너뛰어 (가능: ${available.map((m) => m.id).join(', ')})`);
      return;
    }
    try {
      await this.rpc.request('session/set_mode', { sessionId: this.sessionId, modeId: want }, 30000);
      this.appliedMode = want;
      this.log(`모드: ${want} (역할 ${this.role})`);
    } catch (e: any) {
      this.log(`모드 설정 실패: ${e.message}`);
    }
  }

  async setRole(role: Role): Promise<void> {
    this.role = role;
    if (this.sessionId) await this.applyMode();
  }

  async prompt(text: string, ev: DriverEvents): Promise<{ stopReason: string }> {
    await this.start();
    await this.applyMode();
    if (!this.rpc || !this.sessionId) throw new Error('세션이 없어');
    this.busy = true;
    this.events = ev;
    this.tools.clear();
    try {
      const r: any = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
      return { stopReason: r?.stopReason ?? 'end_turn' };
    } finally {
      this.busy = false;
      this.events = undefined;
    }
  }

  async cancel(): Promise<void> {
    if (this.rpc && this.sessionId && this.busy) {
      try {
        this.rpc.notify('session/cancel', { sessionId: this.sessionId });
      } catch {
        /* ignore */
      }
    }
  }

  private async kill(): Promise<void> {
    const pid = this.child?.pid;
    this.child = undefined;
    await killTree(pid);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.cancel();
    await this.kill();
  }

  private async onRequest(method: string, params: any): Promise<any> {
    if (method === 'session/request_permission') {
      const ev = this.events;
      const options = (params?.options ?? []).map((o: any) => ({ optionId: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? '') }));
      if (!ev) {
        const reject = options.find((o: any) => o.kind.startsWith('reject'));
        return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
      }
      const tc = params?.toolCall ?? {};
      const raw = tc.rawInput ?? tc.args;
      const choice = await ev.onPermission({
        title: String(tc.title ?? tc.name ?? '도구 실행'),
        kind: tc.kind,
        detail: raw ? formatRawInput(raw) : undefined,
        options,
        mcpServer: mcpServerOf(tc),
      });
      return choice ? { outcome: { outcome: 'selected', optionId: choice } } : { outcome: { outcome: 'cancelled' } };
    }
    const err: any = new Error(`지원하지 않는 요청: ${method}`);
    err.code = -32601;
    throw err;
  }

  private onNotification(method: string, params: any): void {
    if (method !== 'session/update') return;
    const u = params?.update;
    if (!u) return;
    const ev = this.events;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && ev) ev.onText(u.content.text);
        break;
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && ev?.onThought) ev.onThought(u.content.text);
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '');
        const prev = this.tools.get(id);
        const next: ToolEvent = {
          id,
          title: String(u.title ?? prev?.title ?? u.name ?? '도구'),
          kind: u.kind ?? prev?.kind,
          status: String(u.status ?? prev?.status ?? 'pending'),
          mcpServer: mcpServerOf(u) ?? prev?.mcpServer,
        };
        this.tools.set(id, next);
        ev?.onTool(next);
        break;
      }
      case 'current_mode_update':
        this.appliedMode = u.currentModeId;
        break;
      default:
        break;
    }
  }
}

/**
 * The MCP server a tool call belongs to. Claude's adapter puts it in _meta.claudeCode.mcpServer (and names tools
 * mcp__<server>__<tool>); agy calls MCP tools through call_mcp_tool with rawInput.ServerName.
 */
export function mcpServerOf(tc: any): string | undefined {
  const fromMeta = tc?._meta?.claudeCode?.mcpServer?.name;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  const toolName = tc?._meta?.claudeCode?.toolName ?? tc?.name;
  const m = typeof toolName === 'string' ? /^mcp__([^_].*?)__/.exec(toolName) : null;
  if (m) return m[1];
  const sn = tc?.rawInput?.ServerName ?? tc?.args?.ServerName;
  return typeof sn === 'string' && sn ? sn : undefined;
}

/** Shows a tool's raw input readably: multi-line strings keep real line breaks instead of JSON escapes. */
export function formatRawInput(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return JSON.stringify(raw, null, 2).slice(0, 4000);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') parts.push(v.includes('\n') ? `${k}:\n${v}` : `${k}: ${v}`);
    else parts.push(`${k}: ${JSON.stringify(v)}`);
  }
  const text = parts.join('\n');
  return text.length > 4000 ? text.slice(0, 4000) + '\n…' : text;
}
