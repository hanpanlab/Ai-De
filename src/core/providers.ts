// The AIs the app offers to connect, and how each connects: through its maker's own agent program (logged in with the
// user's account), with an API key, or through a server on this computer. The guide and the AI 연결 window show this
// list. It is in the UI bundle too, so it reads no files.
import { DEFAULT_PROFILES } from './presets';
import type { AgentProfile } from './types';

/** An agent program that does not come with the app and is installed when its AI is connected. */
export type ToolId = 'agy' | 'codex' | 'grok' | 'kimi';

export interface Tool {
  name: string;
  /** Who makes it and where it comes from, said before it is installed. */
  from: string;
  /** Said when it is worth knowing. */
  size?: string;
  /** npm: the package and its command. Missing for agy, which has its maker's own installer. */
  npm?: { pkg: string; bin: string };
  /** The arguments of its own login command, run in a terminal: for one that lists no login over ACP that opens a browser. */
  login?: string[];
  /** Runs its commands with the bash.exe beside the git on PATH. */
  bash?: boolean;
}

export const TOOLS: Record<ToolId, Tool> = {
  agy: { name: 'Antigravity CLI', from: 'Google의 공식 설치 프로그램(antigravity.google)' },
  codex: { name: 'Codex', from: 'npm의 공식 패키지(@agentclientprotocol/codex-acp, @openai/codex)', size: '약 500MB', npm: { pkg: '@agentclientprotocol/codex-acp', bin: 'codex-acp' } },
  grok: { name: 'Grok Build', from: 'npm의 공식 패키지(@xai-official/grok)', size: '약 250MB', npm: { pkg: '@xai-official/grok', bin: 'grok' }, login: ['login'] },
  kimi: { name: 'Kimi Code', from: 'npm의 공식 패키지(@moonshot-ai/kimi-code)', size: '약 60MB', npm: { pkg: '@moonshot-ai/kimi-code', bin: 'kimi' }, login: ['login'], bash: true },
};

/** The commands that run an installed tool, as a profile names them. */
export const TOOL_COMMANDS: Record<string, ToolId> = { $codex: 'codex', $grok: 'grok', $kimi: 'kimi' };

type Connection = Pick<AgentProfile, 'driver'> & Partial<Pick<AgentProfile, 'command' | 'args' | 'modes' | 'model' | 'apiFormat' | 'baseUrl' | 'apiKeyRef' | 'maxTokens' | 'effort' | 'note'>>;

export interface Way {
  kind: 'cli' | 'api' | 'local';
  /** The button that picks this way. */
  label: string;
  /** What it connects through, told before anything is installed or logged in. */
  about: string;
  tool?: ToolId;
  /** Where to make an API key. */
  keyUrl?: string;
  /** Which of the models the API lists to start with, best first; the newest version of the first that matches. */
  prefer?: RegExp[];
  connection: Connection;
}

export interface Provider {
  id: string;
  name: string;
  color: string;
  /** One line under the name. */
  hint: string;
  /** Agents saved by earlier versions that are this AI too. */
  also?: string[];
  /** Behind 더 보기. */
  more?: boolean;
  ways: Way[];
}

const claude = DEFAULT_PROFILES.find((p) => p.id === 'claude')!;
const gemini = DEFAULT_PROFILES.find((p) => p.id === 'gemini')!;
const connectionOf = (p: AgentProfile): Connection => ({ driver: p.driver, command: p.command, args: p.args, modes: p.modes, model: p.model, note: p.note });

const PAID = '쓴 만큼 요금이 나와요.';
const api = (o: { about: string; keyUrl: string; ref: string; prefer: RegExp[]; baseUrl: string } & Partial<Connection>): Way => {
  const { about, keyUrl, ref, prefer, baseUrl, ...rest } = o;
  return { kind: 'api', label: 'API 키로 연결', about: `${about} ${PAID}`, keyUrl, prefer, connection: { driver: 'api', apiFormat: 'openai', baseUrl, apiKeyRef: ref, model: '', ...rest } };
};

export const PROVIDERS: Provider[] = [
  {
    id: 'claude',
    name: 'Claude',
    color: '#d97757',
    hint: 'Anthropic · Claude 계정이나 API 키',
    also: ['claude-api'],
    ways: [
      {
        kind: 'cli',
        label: 'Claude 계정으로 연결',
        about: 'Claude Code로 연결돼요. 앱에 들어 있어서 따로 설치하지 않아요. Claude 유료 플랜이나 Anthropic Console 계정이 필요해요.',
        connection: connectionOf(claude),
      },
      api({
        about: 'Anthropic API에 바로 연결돼요.',
        keyUrl: 'https://platform.claude.com/settings/keys',
        ref: 'anthropic',
        prefer: [/^claude-opus-5-5$/, /^claude-opus-/, /^claude-/],
        baseUrl: 'https://api.anthropic.com',
        apiFormat: 'anthropic',
        maxTokens: 16000,
        effort: 'high',
      }),
    ],
  },
  {
    id: 'gpt',
    name: 'GPT',
    color: '#10a37f',
    hint: 'OpenAI · ChatGPT 계정이나 API 키',
    also: ['codex'],
    ways: [
      {
        kind: 'cli',
        label: 'ChatGPT 계정으로 연결',
        about: 'OpenAI의 Codex로 연결돼요. ChatGPT 계정으로 로그인해요.',
        tool: 'codex',
        connection: { driver: 'acp', command: '$codex', args: [], modes: { advisor: 'read-only', leader: 'workspace-write', worker: 'workspace-write' }, model: '', note: 'OpenAI의 Codex로 연결돼 있어요.' },
      },
      api({ about: 'OpenAI API에 바로 연결돼요.', keyUrl: 'https://platform.openai.com/api-keys', ref: 'openai', prefer: [/^gpt-\d+(\.\d+)?$/, /^gpt-\d/], baseUrl: 'https://api.openai.com/v1' }),
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    color: '#4285f4',
    hint: 'Google · Google 계정이나 API 키',
    also: ['gemini-api', 'antigravity'],
    ways: [
      {
        kind: 'cli',
        label: 'Google 계정으로 연결',
        about: 'Google의 Antigravity CLI(agy)로 연결돼요. Google 계정으로 로그인해요.',
        tool: 'agy',
        connection: connectionOf(gemini),
      },
      api({
        about: 'Google AI Studio의 API에 바로 연결돼요.',
        keyUrl: 'https://aistudio.google.com/apikey',
        ref: 'gemini',
        prefer: [/^gemini-\d+(\.\d+)?-pro$/, /^gemini-\d+(\.\d+)?-flash$/, /^gemini-\d/],
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      }),
    ],
  },
  {
    id: 'grok',
    name: 'Grok',
    color: '#b8bcc8',
    hint: 'xAI · Grok 계정이나 API 키',
    ways: [
      {
        kind: 'cli',
        label: 'Grok 계정으로 연결',
        about: 'xAI의 Grok Build로 연결돼요. Grok 계정으로 로그인해요.',
        tool: 'grok',
        // It offers its modes (plan, default) only when started in plan mode. Set for each role, they also win over a
        // "never ask" in the user's own Grok settings, with which an advisor could edit files.
        connection: { driver: 'acp', command: '$grok', args: ['--permission-mode', 'plan', 'agent', 'stdio'], modes: { advisor: 'plan', leader: 'default', worker: 'default' }, model: '', note: 'xAI의 Grok Build로 연결돼 있어요.' },
      },
      api({ about: 'xAI API에 바로 연결돼요.', keyUrl: 'https://console.x.ai', ref: 'xai', prefer: [/^grok-\d+(\.\d+)?$/, /^grok-\d/], baseUrl: 'https://api.x.ai/v1' }),
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    color: '#4d6bfe',
    hint: 'DeepSeek · API 키',
    ways: [
      api({
        about: 'DeepSeek API에 바로 연결돼요.',
        keyUrl: 'https://platform.deepseek.com/api_keys',
        ref: 'deepseek',
        prefer: [/^deepseek-flash$/, /^deepseek-v[\d.]+-pro$/, /^deepseek-/],
        baseUrl: 'https://api.deepseek.com',
      }),
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    color: '#8f7bff',
    hint: 'Moonshot AI · API 키나 Kimi 계정',
    ways: [
      api({ about: 'Moonshot AI의 API에 바로 연결돼요.', keyUrl: 'https://platform.kimi.ai/console/api-keys', ref: 'moonshot', prefer: [/^kimi-k\d+(\.\d+)?$/, /^kimi-/], baseUrl: 'https://api.moonshot.ai/v1' }),
      {
        kind: 'cli',
        label: 'Kimi 계정으로 연결',
        about: 'Moonshot AI의 Kimi Code로 연결돼요. Kimi 계정으로 로그인해요.',
        tool: 'kimi',
        // Set for each role: without a mode it starts in the one of the user's own Kimi settings, maybe one that never asks.
        connection: { driver: 'acp', command: '$kimi', args: ['acp'], modes: { advisor: 'plan', leader: 'default', worker: 'default' }, model: '', note: 'Moonshot AI의 Kimi Code로 연결돼 있어요.' },
      },
    ],
  },
  {
    id: 'local',
    name: '로컬 AI',
    color: '#e0a93b',
    hint: '내 컴퓨터의 Ollama나 LM Studio',
    ways: [
      {
        kind: 'local',
        label: '내 컴퓨터의 AI로 연결',
        about: '내 컴퓨터에서 도는 Ollama나 LM Studio의 모델을 써요. 계정도 요금도 없어요.',
        connection: { driver: 'api', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyRef: '', model: '' },
      },
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    color: '#fa520f',
    hint: 'Mistral AI · API 키',
    more: true,
    ways: [api({ about: 'Mistral API에 바로 연결돼요.', keyUrl: 'https://console.mistral.ai/api-keys', ref: 'mistral', prefer: [/^mistral-large-latest$/, /^mistral-medium-latest$/, /-latest$/], baseUrl: 'https://api.mistral.ai/v1' })],
  },
  {
    id: 'qwen',
    name: 'Qwen',
    color: '#7a5cff',
    hint: 'Alibaba Cloud · API 키',
    more: true,
    ways: [
      api({
        about: 'Alibaba Cloud Model Studio(해외 리전)의 API에 바로 연결돼요.',
        keyUrl: 'https://modelstudio.console.alibabacloud.com/',
        ref: 'qwen',
        prefer: [/^qwen\d+(\.\d+)?-max$/, /^qwen-max$/, /^qwen.*(plus|coder)/, /^qwen/],
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      }),
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    color: '#94a3b8',
    hint: '키 하나로 여러 회사의 모델',
    more: true,
    ways: [api({ about: 'OpenRouter를 거쳐 여러 회사의 모델을 써요.', keyUrl: 'https://openrouter.ai/settings/keys', ref: 'openrouter', prefer: [/^openrouter\/auto$/], baseUrl: 'https://openrouter.ai/api/v1' })],
  },
];

const trimUrl = (u: string | undefined) => (u ?? '').trim().replace(/\/+$/, '').toLowerCase();
const LOCAL_URL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

/** Whether an agent is connected this way already (its name, model, instructions and the like may be the user's own). */
export function usesWay(p: AgentProfile, w: Way): boolean {
  if (w.kind === 'local') return p.driver === 'api' && LOCAL_URL.test(p.baseUrl ?? '');
  if (w.kind === 'api') return p.driver === 'api' && trimUrl(p.baseUrl) === trimUrl(w.connection.baseUrl);
  if (p.driver !== 'acp') return false;
  if (p.command === w.connection.command) return true;
  // agy found on PATH, or named another way.
  return w.tool === 'agy' && /(^|[\\/])agy(\.exe)?$/i.test(p.command ?? '');
}

/** Which AI an agent is, by what it connects through; undefined for one of the user's own making. */
export const providerOf = (p: AgentProfile): Provider | undefined => PROVIDERS.find((v) => v.ways.some((w) => usesWay(p, w)));

/** The user's agent for this AI: one that is on, else the one under its name. */
export function agentOf(profiles: AgentProfile[], v: Provider): AgentProfile | undefined {
  const ids = [v.id, ...(v.also ?? [])];
  return ids.map((id) => profiles.find((p) => p.id === id && p.enabled)).find(Boolean) ?? profiles.find((p) => p.id === v.id);
}

/**
 * The profile that connecting makes: the AI's agent as it is when it already connects this way, only switched on; else
 * the same agent (name, colour, instructions) connected the new way; or a new one.
 */
export function connectedProfile(profiles: AgentProfile[], v: Provider, w: Way, pick: { model?: string; baseUrl?: string } = {}): AgentProfile {
  const old = agentOf(profiles, v);
  const same = !!old && usesWay(old, w);
  const c = structuredClone(w.connection);
  const base: AgentProfile = same
    ? { ...old, enabled: true }
    : { id: old?.id ?? v.id, name: old?.name ?? v.name, color: old?.color ?? v.color, enabled: true, ...(old?.instructions ? { instructions: old.instructions } : {}), ...c };
  if (pick.baseUrl) base.baseUrl = pick.baseUrl;
  if (pick.model !== undefined) base.model = pick.model;
  return base;
}

/** The profiles with this one in its place, or at the end. */
export function withProfile(profiles: AgentProfile[], p: AgentProfile): AgentProfile[] {
  return profiles.some((x) => x.id === p.id) ? profiles.map((x) => (x.id === p.id ? p : x)) : [...profiles, p];
}

/** Models that don't chat: an API lists them with the others. */
const NOT_CHAT = /embed|whisper|tts|speech|image|imagine|dall-e|sora|video|moderation|realtime|audio|transcri|rerank|ocr|guard|aqa|instruct-0/i;
export const chatModels = (ids: string[]): string[] => ids.filter((id) => !NOT_CHAT.test(id));

/** The newest first: by the numbers in the name, then the shorter name (gpt-6 before gpt-6-mini). */
function newestFirst(a: string, b: string): number {
  const nums = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d) return d;
  }
  return a.length - b.length;
}

/** The model to start with, out of those the API lists; undefined when none is known to fit, and the user picks. */
export function recommendModel(ids: string[], prefer: RegExp[] = []): string | undefined {
  const chat = chatModels(ids);
  for (const re of prefer) {
    const hit = chat.filter((id) => re.test(id)).sort(newestFirst)[0];
    if (hit) return hit;
  }
  return undefined;
}

/** Servers on this computer that speak the OpenAI format, at the address each uses unless told otherwise. */
export const LOCAL_SERVERS = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', site: 'https://ollama.com/download' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', site: 'https://lmstudio.ai/download' },
];
