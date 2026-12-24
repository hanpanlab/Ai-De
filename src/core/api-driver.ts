// API-connected agents: OpenAI-compatible (OpenAI, Gemini, Grok, DeepSeek, Kimi and others' APIs, Ollama, LM Studio)
// and Anthropic (official SDK).
import Anthropic from '@anthropic-ai/sdk';
import { describeCall, runTool, TOOL_DEFS, type ToolCtx } from './api-tools';
import { claudeEfforts, nearest } from './effort';
import { postJson } from './longpost';
import { cap, formatRawInput, MAX_INPUT, MAX_OUTPUT } from './tooldetail';
import { inShort, NotSentError, shortError, TooLongError, type AgentDriver, type AgentProfile, type DriverEvents, type PromptExtra, type PromptImage, type PromptResult, type Role } from './types';

const MAX_STEPS = 30;

/** Answers that say nothing about the message itself (no key, too many requests, a server that is down): it can go again as it is. */
const PASSING = new Set([401, 402, 403, 408, 409, 425, 429, 502, 503, 504, 529]);
const refuses = (status: unknown) => typeof status === 'number' && status >= 400 && !PASSING.has(status);
/** Of a message the API refused, this much stays in the history: its length may be what was refused. */
const REFUSED_KEEP = 8000;
/** Of what a tool gave back, this much stays when a turn has grown too long for the model. */
const TOOL_KEEP = 2000;

function apiError(message: string, status?: number): Error {
  return Object.assign(new Error(message), { status });
}

/** An API's refusal of more than the model can take; each says it in its own words. */
const tooLong = (status: unknown, text: string): boolean =>
  (status === 400 || status === 413 || status === 422) &&
  /context[ _-]?(length|window|size|limit)|prompt is too long|(input|request|prompt|messages?)[^.]{0,40}too (long|large)|too many (input )?tokens|(exceeds?|over|maximum)[^.]{0,60}(tokens?\b|context)|request_too_large|reduce the length/i.test(text);

/** What an API's refusal means for the user. Its own words, often JSON, are kept apart. */
function refusal(status: unknown, text: string): string {
  if (!status) return 'API에 연결하지 못했어요. 인터넷과 API 주소를 확인해 주세요';
  if (tooLong(status, text)) return `이 모델이 받기에는 글이 너무 길어요 (${status})`;
  if (status === 401 || (status === 400 && /api[ _-]?key/i.test(text))) return `API 키가 없거나 틀렸어요 (${status})`;
  if (status === 402 || /credit balance|insufficient[ _](quota|balance|funds|credits?)/i.test(text)) return `API에 남은 금액이 없어요 (${status})`;
  if (status === 403) return `이 API 키로는 할 수 없대요. 키의 권한을 확인해 주세요 (${status})`;
  if (status === 404) return `API에 이런 모델이나 주소가 없대요. AI 설정을 확인해 주세요 (${status})`;
  if (status === 429) return `API 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요 (${status})`;
  if (Number(status) >= 500) return `API 서버에 문제가 있어요. 잠시 뒤 다시 해 주세요 (${status})`;
  return `API가 요청을 거절했어요 (${status})`;
}

/** An API's own words without the key it was sent: some repeat it in their errors, which the conversation keeps. */
function hideKey(text: string, key: string | undefined): string {
  return key && key.length >= 8 ? text.split(key).join('(API 키)') : text;
}

function systemPrompt(cwd: string): string {
  // Kept constant for the whole session so the conversation prefix never changes (role goes in each user turn).
  return [
    'You are an AI coding agent inside Ai-De, a desktop IDE where a user and several AI agents share one chat room.',
    `Your working folder is: ${cwd}`,
    'Use the provided tools to inspect files. Writing files and running commands only work when your current role allows it; the role is stated in each message.',
    'Reply in the language the user writes in. Keep replies short and concrete.',
  ].join('\n');
}

function supportsServerFallback(model: string): boolean {
  return /^claude-(fable-5|opus-5|sonnet-5-[56])/.test(model);
}

const SUM_UP =
  '[Ai-De의 요청] 대화가 길어져서, 지금까지의 대화를 네 요약으로 바꾸려고 해. 이어서 일하는 데 필요한 것을 빠짐없이 적어: 사용자의 목표와 요구, 정한 것과 이유, 한 일과 바뀐 파일, 남은 일과 주의할 점. ' +
  '도구는 쓰지 말고 요약만 답해. 추측은 추측이라고 밝혀.';

/**
 * Anthropic's own address, where one field keeps the conversation so far for a few minutes: the next step of a turn then
 * reads it at a fraction of the price. Elsewhere it may be refused (Amazon Bedrock does), so it isn't sent there.
 */
function cachesConversation(baseURL: string): boolean {
  return /^https:\/\/api\.anthropic\.com(\/|$)/i.test(baseURL);
}

export class ApiDriver implements AgentDriver {
  private role: Role = 'advisor';
  private busy = false;
  private abort?: AbortController;
  private openaiHistory: any[] = [];
  private anthropicHistory: Anthropic.Beta.BetaMessageParam[] = [];
  private client?: Anthropic;
  /** The key and address the client was made with: a key saved or changed later makes a new one. */
  private clientFor?: string;
  /** Where this turn's message is in the history. */
  private turnAt = 0;
  /** Aborted when the role becomes advisor, which ends a command still running; a new one for the next leader. */
  private writes = new AbortController();
  /** See ToolCtx. */
  private seen = new Map<string, string>();

  constructor(
    public profile: AgentProfile,
    public readonly cwd: string,
    private getSecret: (ref: string) => Promise<string | undefined>,
    private log: (line: string) => void,
  ) {}

  isBusy(): boolean {
    return this.busy;
  }

  async start(): Promise<void> {
    if (!this.profile.model?.trim()) throw new Error(`${this.profile.name}: 모델 이름이 비어 있어요. AI 설정에서 넣어 주세요.`);
  }

  async setRole(role: Role): Promise<void> {
    this.role = role;
    if (role === 'advisor') this.writes.abort();
    else if (this.writes.signal.aborted) this.writes = new AbortController();
  }

  private async apiKey(): Promise<string | undefined> {
    const ref = this.profile.apiKeyRef?.trim();
    if (!ref) return undefined;
    if (ref.startsWith('env:')) return process.env[ref.slice(4)];
    return this.getSecret(ref);
  }

  private toolCtx(ev: DriverEvents, signal: AbortSignal): ToolCtx {
    const advisor = () => this.role === 'advisor';
    const writes = () => this.writes.signal;
    return {
      cwd: this.cwd,
      seen: this.seen,
      // Asked at each tool: the user may change the role while the agent answers.
      get canWrite() {
        return !advisor();
      },
      get writes() {
        return writes();
      },
      signal,
      ask: async (kind, title, detail, about) => {
        const choice = await ev.onPermission({
          title,
          kind,
          detail,
          ...(kind === 'execute' ? { command: detail, about } : {}),
          options: [
            { optionId: 'allow', name: '허용', kind: 'allow_once' },
            { optionId: 'deny', name: '거부', kind: 'reject_once' },
          ],
        });
        return choice === 'allow';
      },
    };
  }

  /** Whether attached images go to the model: the model must take images, which OpenAI-compatible local models often don't. */
  private imagesOn(): boolean {
    return this.profile.sendImages ?? this.profile.apiFormat === 'anthropic';
  }

  async prompt(text: string, ev: DriverEvents, extra?: PromptExtra): Promise<PromptResult> {
    if (this.busy) throw new NotSentError(`${this.profile.name}은(는) 이미 다른 요청을 처리하는 중이에요`);
    this.busy = true;
    this.abort = new AbortController();
    const images = this.imagesOn() ? (extra?.images ?? []) : [];
    const claude = this.profile.apiFormat === 'anthropic';
    const history = this.history();
    this.turnAt = history.length;
    const did: string[] = [];
    const told: DriverEvents = {
      ...ev,
      onTool: (t, d) => {
        if (t.status === 'completed' && (t.kind === 'edit' || t.kind === 'execute')) did.push(t.title);
        ev.onTool(t, d);
      },
    };
    try {
      await this.start();
      const r = claude ? await this.runAnthropic(text, told, this.abort.signal, images) : await this.runOpenAI(text, told, this.abort.signal, images);
      if (r.stopReason === 'cancelled') closeTurn(history, this.turnAt, '사용자가 여기서 중단했어');
      return r;
    } catch (e: any) {
      if (this.abort.signal.aborted) {
        closeTurn(history, this.turnAt, '사용자가 여기서 중단했어');
        return { stopReason: 'cancelled' };
      }
      const why = `오류로 끝내지 못했어: ${String(e?.message ?? e).slice(0, 300)}${did.length ? `. 그 전에 한 일: ${did.slice(-20).join(', ')}` : ''}`;
      closeTurn(history, this.turnAt, why, refuses(e?.status) ? { text, pictures: images.length } : undefined);
      throw e;
    } finally {
      this.busy = false;
      this.abort = undefined;
    }
  }

  /** Also in the middle of an answer, when the room asks: it waits for the end of it by itself. */
  canCompact(): boolean {
    return this.history().length > 0;
  }

  /** The model sums up the conversation so far, and only that is kept of it: not half of it, nor a refusal. */
  async compact(onForgot?: () => void): Promise<boolean> {
    if (this.busy || !this.canCompact()) throw new Error('지금은 줄일 수 없어요');
    const history = this.history();
    const role = this.role;
    // Copied: a request that is too long takes the oldest part out of the history itself.
    const was = structuredClone(history);
    let said = '';
    let done = false;
    let forgot = false;
    // At once, not awaited: from here to the prompt nothing else may begin on this history.
    void this.setRole('advisor');
    try {
      const r = await this.prompt(SUM_UP, { onText: (c) => (said += c), onTool: () => undefined, onForgot: () => (forgot = true), onPermission: async () => null });
      if (r.stopReason === 'cancelled') return false;
      if (r.stopReason === 'max_tokens') throw new Error('요약이 출력 한도에 닿아 잘렸어요. AI 설정에서 최대 출력 토큰을 늘려 주세요.');
      if (r.stopReason === 'refusal') throw new Error('모델이 요약을 거절했어요.');
      if (r.stopReason === 'max_steps') throw new Error('모델이 요약 대신 도구만 불렀어요.');
      if (!said.trim()) throw new Error('요약이 비어 있어요');
      done = true;
    } finally {
      // Not done: the request goes, and what was there stays.
      if (!done) history.splice(0, history.length, ...was);
      await this.setRole(role);
    }
    history.splice(0, history.length, { role: 'user', content: `[지금까지의 대화를 네가 요약한 것. 길어서 이것만 남겼어]\n\n${said.trim()}` }, { role: 'assistant', content: '알겠어. 이 요약에 이어서 할게.' });
    if (forgot) onForgot?.();
    return true;
  }

  private history(): any[] {
    return this.profile.apiFormat === 'anthropic' ? this.anthropicHistory : this.openaiHistory;
  }

  /**
   * Makes room in a conversation that has outgrown the model: the older half of the earlier turns goes, then, when this
   * turn alone is too long, what its tools gave back is cut. False when nothing is left to take out.
   */
  private shorten(ev: DriverEvents): boolean {
    const history = this.history();
    const size = (m: any) => JSON.stringify(m).length;
    if (this.turnAt > 0) {
      const all = history.slice(0, this.turnAt).reduce((n, m) => n + size(m), 0);
      let cut = 0;
      for (let gone = 0; cut < this.turnAt; ) {
        gone += size(history[cut++]);
        if (gone * 2 >= all && startsTurn(history[cut])) break;
      }
      history.splice(0, cut);
      this.turnAt -= cut;
      // Thinking holds only in the conversation it came from, which this no longer is.
      history.forEach(dropThinking);
      const note = '(이 앞의 대화는 길어서 뺐어)';
      const first = history[0];
      if (typeof first.content === 'string') first.content = first.content.startsWith(note) ? first.content : `${note}\n${first.content}`;
      else if (first.content[0]?.text !== note) first.content.unshift({ type: 'text', text: note });
      ev.onForgot?.();
      return true;
    }
    const cap = (text: unknown) => (typeof text === 'string' && text.length > TOOL_KEEP ? `${text.slice(0, TOOL_KEEP)}\n…(뒤는 길어서 뺐어. 필요하면 나눠서 다시 읽어)` : undefined);
    let any = false;
    for (const m of history) {
      if (any) dropThinking(m);
      const at = m.role === 'tool' ? [m] : m.role === 'user' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'tool_result') : [];
      for (const x of at) {
        const short = cap(x.content);
        if (short === undefined) continue;
        x.content = short;
        any = true;
      }
    }
    return any;
  }

  // ------------------------------------------------------------ OpenAI-compatible (chat completions)

  private async runOpenAI(text: string, ev: DriverEvents, signal: AbortSignal, images: PromptImage[] = []): Promise<{ stopReason: string }> {
    let turnIn = 0;
    let turnOut = 0;
    const base = (this.profile.baseUrl ?? '').replace(/\/+$/, '');
    if (!base) throw new Error(`${this.profile.name}: API 주소(baseUrl)가 비어 있어요`);
    const key = await this.apiKey();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const tools = TOOL_DEFS.map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } }));
    this.openaiHistory.push({
      role: 'user',
      content: images.length ? [{ type: 'text', text }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] : text,
    });
    this.turnAt = this.openaiHistory.length - 1;
    const ctx = this.toolCtx(ev, signal);
    for (let step = 0; step < MAX_STEPS; step++) {
      const body = (): any => ({
        model: this.profile.model,
        messages: [{ role: 'system', content: systemPrompt(this.cwd) }, ...this.openaiHistory],
        tools,
        ...(this.profile.maxTokens ? { max_tokens: this.profile.maxTokens } : {}),
      });
      let res = await postJson(`${base}/chat/completions`, headers, body(), signal);
      // Pictures an earlier model took may be what this one refuses: once more without the old ones.
      if (refuses(res.status) && dropPictures(this.openaiHistory, this.turnAt)) res = await postJson(`${base}/chat/completions`, headers, body(), signal);
      while (tooLong(res.status, res.text) && this.shorten(ev)) res = await postJson(`${base}/chat/completions`, headers, body(), signal);
      if (res.status < 200 || res.status > 299) {
        const words = hideKey(res.text, key).slice(0, 1500);
        const said = `API 오류 ${res.status}: ${words.slice(0, 500)}`;
        throw inShort(tooLong(res.status, res.text) ? Object.assign(new TooLongError(said), { status: res.status }) : apiError(said, res.status), refusal(res.status, res.text), words);
      }
      let data: any;
      try {
        data = JSON.parse(res.text);
      } catch {
        throw shortError('API가 알 수 없는 답을 보냈어요.', hideKey(res.text, key).trim().slice(0, 1500) || '(빈 답)');
      }
      if (data?.usage) {
        turnIn += Number(data.usage.prompt_tokens ?? 0);
        turnOut += Number(data.usage.completion_tokens ?? 0);
        ev.onUsage?.({ used: Number(data.usage.total_tokens ?? 0) || undefined, input: turnIn, output: turnOut });
      }
      const choice = data?.choices?.[0];
      const m = choice?.message ?? {};
      const calls: any[] = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      // No text is only allowed beside tool calls.
      const assistant: any = { role: 'assistant', content: m.content ?? (calls.length ? null : '') };
      if (calls.length) assistant.tool_calls = calls;
      // A model that thinks between tool calls wants its thinking back with them: DeepSeek refuses the next request
      // without it. Sent as it came; an API that gives none gets none.
      for (const k of ['reasoning_content', 'reasoning_details']) if (m[k]) assistant[k] = m[k];
      this.openaiHistory.push(assistant);
      if (typeof m.content === 'string' && m.content) ev.onText(m.content + (calls.length ? '\n' : ''));
      const cut = choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter';
      // Cut off or refused with a tool call in it: the call is not run, but the API wants a result for each.
      if (cut) for (const tc of calls) this.openaiHistory.push({ role: 'tool', tool_call_id: tc.id, content: '답이 끝까지 오지 않아서 실행하지 않았어' });
      if (cut || !calls.length) {
        if (choice?.finish_reason === 'length') {
          ev.onText('\n(출력 한도에 닿아 잘렸어요)');
          return { stopReason: 'max_tokens' };
        }
        if (choice?.finish_reason === 'content_filter') {
          ev.onText('\n(모델이 요청을 거절했어요)');
          return { stopReason: 'refusal' };
        }
        return { stopReason: choice?.finish_reason ?? 'stop' };
      }
      for (const tc of calls) {
        let args: any = {};
        let result;
        try {
          args = JSON.parse(tc.function?.arguments || '{}');
        } catch {
          result = { ok: false, output: '도구 인자 JSON을 해석하지 못했어' };
        }
        const name = String(tc.function?.name ?? '');
        const def = TOOL_DEFS.find((d) => d.name === name);
        const toolEv = { id: String(tc.id), title: describeCall(name, args), kind: def?.kind, status: 'in_progress', hasDetail: true };
        const input = formatRawInput(args, MAX_INPUT);
        ev.onTool(toolEv, { input });
        if (!result) result = signal.aborted ? { ok: false, output: '취소됨' } : await runTool(name, args, ctx);
        ev.onTool({ ...toolEv, status: result.ok ? 'completed' : 'failed' }, { input, output: cap(String(result.output ?? ''), MAX_OUTPUT) });
        this.openaiHistory.push({ role: 'tool', tool_call_id: tc.id, content: result.output });
      }
      if (signal.aborted) return { stopReason: 'cancelled' };
    }
    ev.onText('\n(도구 호출 횟수 한도에 닿아 멈췄어요)');
    return { stopReason: 'max_steps' };
  }

  // ------------------------------------------------------------ Anthropic Messages API (official SDK)

  private async runAnthropic(text: string, ev: DriverEvents, signal: AbortSignal, images: PromptImage[] = []): Promise<{ stopReason: string }> {
    let turnIn = 0;
    let turnOut = 0;
    const key = await this.apiKey();
    const baseURL = this.profile.baseUrl?.trim() || undefined;
    // The key is read every turn (the OpenAI path does the same): one entered after a failed first turn is used now.
    const clientFor = JSON.stringify([key ?? null, baseURL ?? null]);
    if (!this.client || this.clientFor !== clientFor) {
      this.client = new Anthropic({ apiKey: key ?? null, baseURL });
      this.clientFor = clientFor;
    }
    const model = this.profile.model!.trim();
    const tools: Anthropic.Beta.BetaTool[] = TOOL_DEFS.map((d) => ({ name: d.name, description: d.description, input_schema: d.parameters as Anthropic.Beta.BetaTool.InputSchema }));
    this.anthropicHistory.push({
      role: 'user',
      content: images.length
        ? [
            { type: 'text', text },
            ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: i.data } })),
          ]
        : text,
    });
    const ctx = this.toolCtx(ev, signal);
    for (let step = 0; step < MAX_STEPS; step++) {
      const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
        model,
        max_tokens: this.profile.maxTokens ?? 16000,
        system: systemPrompt(this.cwd),
        messages: this.anthropicHistory,
        tools,
      };
      const effort = /claude/.test(model) ? nearest(this.profile.effort, claudeEfforts(model)) : this.profile.effort;
      if (effort) params.output_config = { effort: effort as Anthropic.Beta.BetaOutputConfig['effort'] };
      if (cachesConversation(this.client.baseURL)) params.cache_control = { type: 'ephemeral' };
      if (supportsServerFallback(model)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      let resp: Anthropic.Beta.BetaMessage;
      try {
        // Streamed, though shown whole: an answer that takes over five minutes would otherwise be cut off as no answer.
        resp = await this.client.beta.messages.stream(params, { signal }).finalMessage();
      } catch (e) {
        const long = e instanceof Anthropic.APIError && tooLong(e.status, e.message);
        if (long && this.shorten(ev)) {
          step--;
          continue;
        }
        const inWords = <E extends Error>(err: E, x: { status?: unknown; message: string }) => inShort(err, `${this.profile.name}: ${refusal(x.status, x.message)}`, hideKey(x.message, key));
        if (long) throw inWords(Object.assign(new TooLongError(`${this.profile.name}: API 오류 ${e.status} ${hideKey(e.message, key)}`), { status: e.status }), e);
        if (e instanceof Anthropic.AuthenticationError) throw apiError(`${this.profile.name}: API 키가 없거나 틀렸어요`, e.status);
        if (e instanceof Anthropic.RateLimitError) throw apiError(`${this.profile.name}: 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요.`, e.status);
        if (e instanceof Anthropic.APIError) throw inWords(apiError(`${this.profile.name}: API 오류 ${e.status ?? ''} ${hideKey(e.message, key)}`, e.status), e);
        throw e;
      }
      if (resp.usage) {
        const u = resp.usage;
        const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        turnIn += inTok;
        turnOut += u.output_tokens ?? 0;
        ev.onUsage?.({ used: inTok + (u.output_tokens ?? 0), input: turnIn, output: turnOut });
      }
      // Append the full content (thinking/fallback blocks included) so history stays append-only.
      // An answer with nothing in it (a refusal) is not taken back as it is.
      const content = resp.content.length ? (resp.content as Anthropic.Beta.BetaContentBlockParam[]) : '(답이 없었어)';
      this.anthropicHistory.push({ role: 'assistant', content });
      const toolUses: Anthropic.Beta.BetaToolUseBlock[] = [];
      for (const block of resp.content) {
        if (block.type === 'text') ev.onText(block.text);
        else if (block.type === 'tool_use') toolUses.push(block);
        else if (block.type === 'fallback') this.log(`${block.from.model} → ${block.to.model} (fallback)`);
      }
      // Cut off or refused with a tool call in it: the call is not run, but the API wants a result for each.
      if ((resp.stop_reason === 'refusal' || resp.stop_reason === 'max_tokens') && toolUses.length) {
        const unrun = toolUses.map((tu) => ({ type: 'tool_result' as const, tool_use_id: tu.id, content: '답이 끝까지 오지 않아서 실행하지 않았어', is_error: true }));
        this.anthropicHistory.push({ role: 'user', content: unrun });
      }
      if (resp.stop_reason === 'refusal') {
        ev.onText(`\n(모델이 요청을 거절했어요${resp.stop_details?.category ? `: ${resp.stop_details.category}` : ''})`);
        return { stopReason: 'refusal' };
      }
      if (resp.stop_reason === 'max_tokens') {
        ev.onText('\n(출력 한도에 닿아 잘렸어요)');
        return { stopReason: 'max_tokens' };
      }
      if (resp.stop_reason !== 'tool_use' || !toolUses.length) return { stopReason: resp.stop_reason ?? 'end_turn' };
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const def = TOOL_DEFS.find((d) => d.name === tu.name);
        const toolEv = { id: tu.id, title: describeCall(tu.name, tu.input), kind: def?.kind, status: 'in_progress', hasDetail: true };
        const input = formatRawInput(tu.input, MAX_INPUT);
        ev.onTool(toolEv, { input });
        const r = signal.aborted ? { ok: false, output: '취소됨' } : await runTool(tu.name, tu.input, ctx);
        ev.onTool({ ...toolEv, status: r.ok ? 'completed' : 'failed' }, { input, output: cap(String(r.output ?? ''), MAX_OUTPUT) });
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: r.output, is_error: !r.ok });
      }
      // All results go back in one user message.
      this.anthropicHistory.push({ role: 'user', content: results });
      if (signal.aborted) return { stopReason: 'cancelled' };
    }
    ev.onText('\n(도구 호출 횟수 한도에 닿아 멈췄어요)');
    return { stopReason: 'max_steps' };
  }

  /** The next request uses the new model; the conversation so far stays. */
  async setModel(model: string | undefined, effort?: string): Promise<boolean> {
    if (!model?.trim()) return false;
    this.profile = { ...this.profile, model: model.trim(), effort };
    return true;
  }

  async cancel(): Promise<void> {
    this.abort?.abort();
  }

  async dispose(): Promise<void> {
    await this.cancel();
  }
}

/**
 * What a turn leaves in the history goes along with every later message, so one that did not end well is closed first:
 * the API gets an answer after the last message (some refuse a new one right after tool results), and a turn it refused
 * stays only as text, without the picture that may have been the reason, or the end of a very long message.
 */
function closeTurn(history: any[], mark: number, why: string, refused?: { text: string; pictures: number }): void {
  if (history.length <= mark) return;
  if (refused) {
    const text = refused.text.length > REFUSED_KEEP ? `${refused.text.slice(0, REFUSED_KEEP)}\n…(뒤는 길어서 뺐어)` : refused.text;
    history.length = mark;
    history.push({ role: 'user', content: text + (refused.pictures ? `\n(같이 보낸 그림 ${refused.pictures}장은 API가 받지 않아서 뺐어)` : '') });
  } else if (history.at(-1).role === 'assistant') return;
  history.push({ role: 'assistant', content: `(${why})` });
}

function dropThinking(m: any): void {
  if (m.role !== 'assistant' || !Array.isArray(m.content)) return;
  const rest = m.content.filter((b: any) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
  m.content = rest.length ? rest : '(답이 없었어)';
}

/** A user's message, not what tools gave back. */
const startsTurn = (m: any): boolean => m?.role === 'user' && (!Array.isArray(m.content) || m.content.some((b: any) => b.type !== 'tool_result'));

/** Takes the pictures out of the messages before `end`; false when there were none. */
function dropPictures(history: any[], end: number): boolean {
  let any = false;
  for (const m of history.slice(0, end)) {
    if (!Array.isArray(m.content) || !m.content.some((x: any) => x.type === 'image_url')) continue;
    any = true;
    m.content = `${m.content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n')}\n(같이 보냈던 그림은 뺐어)`;
  }
  return any;
}

/** The models an API offers, as a connection check: lists models, runs no completion (no usage). */
export async function listApiModels(profile: AgentProfile, key: string | undefined, signal?: AbortSignal): Promise<string[]> {
  if (profile.apiFormat === 'anthropic') {
    const client = new Anthropic({ apiKey: key ?? null, baseURL: profile.baseUrl?.trim() || undefined });
    const out: string[] = [];
    try {
      for await (const m of client.models.list({ limit: 100 }, { signal })) {
        out.push(m.id);
        if (out.length >= 300) break;
      }
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error('API 키가 없거나 틀렸어요');
      if (e instanceof Anthropic.APIError) throw shortError(refusal(e.status, e.message), hideKey(e.message, key));
      throw e;
    }
    return out;
  }
  const base = (profile.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('API 주소(baseUrl)가 비어 있어요');
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const get = (url: string) =>
    fetch(url, { headers, signal }).catch((e: any) => {
      if (signal?.aborted) throw e;
      throw new Error(`API 주소에 연결하지 못했어요 (${e?.cause?.code ?? e?.message ?? e})`);
    });
  // OpenRouter lists its models to anyone, so the key is asked about on its own.
  if (/^https:\/\/openrouter\.ai\//i.test(base) && (await get(`${base}/key`)).status === 401) throw new Error('API 키가 없거나 틀렸어요 (401)');
  const res = await get(`${base}/models`);
  if (!res.ok) {
    const text = hideKey(await res.text(), key).slice(0, 1500);
    // Gemini and Grok answer a wrong key with 400.
    if (res.status === 401 || res.status === 403 || (res.status === 400 && /api[ _-]?key/i.test(text))) throw new Error(`API 키가 없거나 틀렸어요 (${res.status})`);
    throw shortError(refusal(res.status, text), text);
  }
  const data: any = await res.json();
  const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return list.map((m) => String(m?.id ?? m?.name ?? '')).filter(Boolean).map((id) => id.replace(/^models\//, ''));
}
