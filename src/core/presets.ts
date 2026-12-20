import type { AgentProfile } from './types';

const CLAUDE_NOTE = 'Claude Code가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 Claude 계정이나 Anthropic Console로 로그인해 주세요.';
const AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치해야 해요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
/** The note 0.6.0 to 0.6.2 saved for the Gemini CLI that came with the app (removed in 0.6.3). */
const GEMINI_CLI_NOTE = 'Gemini CLI가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
/** The agy note 0.6.0 and 0.6.1 saved, before the app could log agy in. */
const OLD_AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치하고 구글 로그인을 해 두어야 해요.';
export const AGY_COMMAND = '%LOCALAPPDATA%\\agy\\bin\\agy.exe';

/**
 * The agents a new config starts with, and what 기본 목록 복원 brings back: Claude Code, which comes with the app
 * (through its ACP adapter), and Gemini, which is Antigravity CLI (agy), installed apart. Each logs in from the agent
 * editor's 로그인, with the methods the agent itself lists.
 */
export const DEFAULT_PROFILES: AgentProfile[] = [
  {
    id: 'claude',
    name: 'Claude',
    color: '#d97757',
    enabled: true,
    driver: 'acp',
    command: '$claude-acp',
    args: [],
    modes: { advisor: 'plan', leader: 'default', worker: 'acceptEdits' },
    model: '',
    note: CLAUDE_NOTE,
  },
  {
    id: 'gemini',
    name: 'Gemini',
    color: '#4285f4',
    enabled: true,
    driver: 'acp',
    command: AGY_COMMAND,
    args: ['acp'],
    modes: { advisor: 'plan', leader: 'default', worker: 'accept-edits' },
    model: 'gemini-4-neon-high',
    note: AGY_NOTE,
  },
];

/** More agents to pick from in 에이전트 추가. None is in a new config; earlier versions saved them, switched off. */
export const EXTRA_PRESETS: AgentProfile[] = [
  {
    id: 'codex',
    name: 'Codex',
    color: '#10a37f',
    enabled: false,
    driver: 'acp',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    modes: { advisor: 'read-only', leader: 'auto', worker: 'auto' },
    model: '',
    note: '미검증. codex CLI 로그인이 필요해요.',
  },
  {
    id: 'gpt',
    name: 'GPT (API)',
    color: '#19c37d',
    enabled: false,
    driver: 'api',
    apiFormat: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: '',
    apiKeyRef: 'openai',
    note: '미검증. OpenAI API 키와 모델 이름이 필요해요.',
  },
  {
    id: 'gemini-api',
    name: 'Gemini (API)',
    color: '#8ab4f8',
    enabled: false,
    driver: 'api',
    apiFormat: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: '',
    apiKeyRef: 'gemini',
    note: '미검증. Google AI Studio API 키와 모델 이름이 필요해요.',
  },
  {
    id: 'claude-api',
    name: 'Claude (API)',
    color: '#e8a17f',
    enabled: false,
    driver: 'api',
    apiFormat: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-5-5',
    apiKeyRef: 'anthropic',
    maxTokens: 16000,
    effort: 'high',
    note: '미검증. Anthropic API 키가 필요해요(토큰당 과금).',
  },
  {
    id: 'local',
    name: 'Local (Ollama)',
    color: '#9b8afb',
    enabled: false,
    driver: 'api',
    apiFormat: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    model: '',
    apiKeyRef: '',
    note: '미검증. Ollama나 LM Studio를 켜고 모델 이름을 넣으세요.',
  },
];

/** Every preset 에이전트 추가 offers. */
export const ALL_PRESETS: AgentProfile[] = [...DEFAULT_PROFILES, ...EXTRA_PRESETS];

/**
 * Default notes that earlier versions saved into config.json, by profile id, and what each becomes. A Gemini profile
 * saved before 0.6.0 still runs agy, so its old notes become the agy note. A note the user wrote stays.
 */
const NOTE_UPDATES: Record<string, Record<string, string>> = {
  claude: { 'Claude 구독 로그인(claude CLI)을 써. ACP 어댑터 내장.': CLAUDE_NOTE, 'Claude 구독 로그인(claude CLI)을 써요. ACP 어댑터 내장.': CLAUDE_NOTE },
  gemini: { 'Antigravity CLI(agy) 구글 로그인을 써.': AGY_NOTE, 'Antigravity CLI(agy) 구글 로그인을 써요.': AGY_NOTE, [OLD_AGY_NOTE]: AGY_NOTE },
  antigravity: { [OLD_AGY_NOTE]: AGY_NOTE },
  codex: { '미검증. codex CLI 로그인이 필요해.': '미검증. codex CLI 로그인이 필요해요.' },
  gpt: { '미검증. OpenAI API 키와 모델 이름이 필요해.': '미검증. OpenAI API 키와 모델 이름이 필요해요.' },
  'gemini-api': { '미검증. Google AI Studio API 키와 모델 이름이 필요해.': '미검증. Google AI Studio API 키와 모델 이름이 필요해요.' },
  'claude-api': { '미검증. Anthropic API 키가 필요해(토큰당 과금).': '미검증. Anthropic API 키가 필요해요(토큰당 과금).' },
  local: { '미검증. Ollama나 LM Studio를 켜고 모델 이름을 넣어.': '미검증. Ollama나 LM Studio를 켜고 모델 이름을 넣으세요.' },
};

/** A saved profile that still has an earlier version's default note gets today's wording. */
export function refreshDefaultNote(p: AgentProfile): AgentProfile {
  const next = p.note !== undefined ? NOTE_UPDATES[p.id]?.[p.note] : undefined;
  return next ? { ...p, note: next } : p;
}

/**
 * One-time changes to saved profiles, by name. A config records the ones it has had, so each runs once: gemini-agy
 * (0.6.2, Gemini back on agy) and no-gemini-cli (0.6.3, the bundled Gemini CLI removed). One pass does both.
 */
export const PROFILE_UPGRADES = ['gemini-agy', 'no-gemini-cli'] as const;

/**
 * Saved profiles as this version reads them. Note wording is refreshed every time; dropGeminiCli runs once per config,
 * the first time 0.6.3 or later reads it, so a choice the user makes after that stays. changed says the config should
 * be written.
 */
export function upgradeSavedProfiles(list: AgentProfile[], done: string[] | undefined): { profiles: AgentProfile[]; done: string[]; changed: boolean } {
  const had = done ?? [];
  const missing = PROFILE_UPGRADES.filter((u) => !had.includes(u));
  if (!missing.length) return { profiles: list.map(refreshDefaultNote), done: had, changed: false };
  return { profiles: dropGeminiCli(list.map(refreshDefaultNote)), done: [...had, ...missing], changed: true };
}

const sameArgs = (a: string[] | undefined, b: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b);
const plain = (p: AgentProfile) => !p.instructions && (!p.env || !Object.keys(p.env).length);

/** The Gemini CLI agent exactly as 0.6.2 added it, switched off: nothing of the user's is in it. */
const untouchedGeminiCli = (p: AgentProfile) =>
  p.id === 'gemini-cli' && !p.enabled && p.command === '$gemini-cli' && sameArgs(p.args, ['--acp']) && !p.model && p.name === 'Gemini CLI' && p.color === '#5c9bf8' && (p.note === undefined || p.note === GEMINI_CLI_NOTE) && plain(p);

/** The Gemini (Antigravity) agent exactly as 0.6.0 and 0.6.1 added it, switched off. */
const untouchedAntigravity = (p: AgentProfile) =>
  p.id === 'antigravity' && !p.enabled && p.driver === 'acp' && p.command === AGY_COMMAND && sameArgs(p.args, ['acp']) && p.model === 'gemini-4-neon-high' && p.name === 'Gemini (Antigravity)' && p.color === '#5c9bf8' && (p.note === undefined || p.note === OLD_AGY_NOTE || p.note === AGY_NOTE) && plain(p);

/**
 * The bundled Gemini CLI is gone (0.6.3), so no saved profile can run it. Every profile on $gemini-cli runs agy instead,
 * keeping its name, colour, on/off, instructions, environment and any note the user wrote; its mode names and model
 * become agy's, since the Gemini CLI ones mean nothing to agy. The Gemini CLI agent 0.6.2 added, untouched and off, is
 * dropped rather than becoming a second agy; so is the old Gemini (Antigravity) agent, untouched and off, once Gemini
 * runs agy. Anything else stays. This file is in the UI bundle too, so it reads no files.
 */
export function dropGeminiCli(list: AgentProfile[]): AgentProfile[] {
  const agy = DEFAULT_PROFILES.find((d) => d.id === 'gemini')!;
  const out = list
    .filter((p) => !untouchedGeminiCli(p))
    .map((p) =>
      p.driver === 'acp' && p.command === '$gemini-cli'
        ? { ...p, command: agy.command, args: [...(agy.args ?? [])], modes: { ...agy.modes }, model: agy.model, note: p.note === GEMINI_CLI_NOTE ? AGY_NOTE : p.note }
        : p,
    );
  const geminiIsAgy = out.some((p) => p.id === 'gemini' && p.command === AGY_COMMAND);
  return geminiIsAgy ? out.filter((p) => !untouchedAntigravity(p)) : out;
}
