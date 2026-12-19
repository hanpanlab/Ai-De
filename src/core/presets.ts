import type { AgentProfile } from './types';

const CLAUDE_NOTE = 'Claude Code가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 Claude 계정이나 Anthropic Console로 로그인해 주세요.';
const GEMINI_CLI_NOTE = 'Gemini CLI가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
const AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치해야 해요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
/** The agy note 0.6.0 and 0.6.1 saved, before the app could log agy in. */
const OLD_AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치하고 구글 로그인을 해 두어야 해요.';
export const AGY_COMMAND = '%LOCALAPPDATA%\\agy\\bin\\agy.exe';

/** Default agent profiles. Claude Code comes with the app (through its ACP adapter). Gemini is Antigravity CLI (agy),
 * installed apart; the Gemini CLI that also ships with the app is an agent of its own, off by default. Each logs in
 * from the agent editor's 로그인, with the methods the agent itself lists. */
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
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    color: '#5c9bf8',
    enabled: false,
    driver: 'acp',
    command: '$gemini-cli',
    args: ['--acp'],
    // Gemini CLI has plan unless its settings turn plan mode off (general.plan.enabled: false); then an advisor turn is
    // not sent, and the message says to pick another advisor mode.
    modes: { advisor: 'plan', leader: 'default', worker: 'autoEdit' },
    model: '',
    note: GEMINI_CLI_NOTE,
  },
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

/** One-time changes to saved profiles, by name. A config records the ones it has had, so each runs once. */
export const PROFILE_UPGRADES = ['gemini-agy'] as const;

/**
 * Saved profiles as this version reads them. Note wording is refreshed every time; the Gemini move (migrateProfiles)
 * runs once per config, the first time 0.6.2 or later reads it, whether or not agy is there then: a later switch back to
 * the Gemini CLI stays, and installing agy later moves nothing. changed says the config should be written.
 */
export function upgradeSavedProfiles(list: AgentProfile[], done: string[] | undefined, agyInstalled: boolean): { profiles: AgentProfile[]; done: string[]; changed: boolean } {
  const had = done ?? [];
  if (had.includes('gemini-agy')) return { profiles: list.map(refreshDefaultNote), done: had, changed: false };
  return { profiles: migrateProfiles(list, agyInstalled), done: [...had, 'gemini-agy'], changed: true };
}

const preset = (id: string) => structuredClone(DEFAULT_PROFILES.find((d) => d.id === id)!);
const sameArgs = (a: string[] | undefined, b: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b);

/**
 * Saved profiles as this version reads them: today's note wording, and the Gemini switch of 0.6.2. In 0.6.0 and 0.6.1
 * the Gemini agent ran the Gemini CLI that ships with the app and Antigravity CLI was a separate, switched-off agent.
 * Now Gemini is agy again. A Gemini profile still on that default (the bundled CLI with no model picked) moves to agy,
 * keeping its name, colour, on/off, instructions and environment, but only when agy is installed: a PC without it keeps
 * the Gemini CLI it had. Once Gemini runs agy, an untouched, switched-off Gemini (Antigravity) profile becomes the Gemini
 * CLI agent, so the list has each way once. Anything the user changed stays as it is. Nothing here writes: the next
 * save stores it. agyInstalled comes from the server (this file is in the UI bundle too, with no file system).
 */
export function migrateProfiles(list: AgentProfile[], agyInstalled: boolean): AgentProfile[] {
  let out = list.map(refreshDefaultNote).map((p) => {
    if (!agyInstalled || p.id !== 'gemini' || p.driver !== 'acp' || p.command !== '$gemini-cli' || !sameArgs(p.args, ['--acp']) || p.model) return p;
    const agy = preset('gemini');
    return { ...p, command: agy.command, args: agy.args, modes: agy.modes, model: agy.model, note: p.note === GEMINI_CLI_NOTE ? AGY_NOTE : p.note };
  });
  const geminiIsAgy = out.some((p) => p.id === 'gemini' && p.command === AGY_COMMAND);
  if (geminiIsAgy && !out.some((p) => p.id === 'gemini-cli')) {
    out = out.map((p) =>
      p.id === 'antigravity' && !p.enabled && p.driver === 'acp' && p.command === AGY_COMMAND && sameArgs(p.args, ['acp']) && p.model === 'gemini-4-neon-high' && p.name === 'Gemini (Antigravity)' && p.color === '#5c9bf8' && (p.note === undefined || p.note === OLD_AGY_NOTE || p.note === AGY_NOTE) && !p.instructions && !p.env
        ? preset('gemini-cli')
        : p,
    );
  }
  return out;
}
