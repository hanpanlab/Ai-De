import type { AgentProfile } from './types';

const CLAUDE_NOTE = 'Claude Code가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 Claude 계정이나 Anthropic Console로 로그인해 주세요.';
const GEMINI_NOTE = 'Gemini CLI가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
const AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치하고 구글 로그인을 해 두어야 해요.';

/** Default agent profiles. Claude and Gemini come with the app (Claude Code through its ACP adapter, Gemini CLI); each
 * logs in from the agent editor's 로그인, with the methods the agent itself lists. */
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
    command: '$gemini-cli',
    args: ['--acp'],
    // Gemini CLI has plan unless its settings turn plan mode off (general.plan.enabled: false); then an advisor turn is
    // not sent, and the message says to pick another advisor mode.
    modes: { advisor: 'plan', leader: 'default', worker: 'autoEdit' },
    model: '',
    note: GEMINI_NOTE,
  },
  {
    id: 'antigravity',
    name: 'Gemini (Antigravity)',
    color: '#5c9bf8',
    enabled: false,
    driver: 'acp',
    command: '%LOCALAPPDATA%\\agy\\bin\\agy.exe',
    args: ['acp'],
    modes: { advisor: 'plan', leader: 'default', worker: 'accept-edits' },
    model: 'gemini-4-neon-high',
    note: AGY_NOTE,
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
 * Default notes that earlier versions saved into config.json, by profile id, and what each becomes. A saved Gemini
 * profile still runs agy, so its old notes become the agy note, not the new Gemini CLI one. A note the user wrote stays.
 */
const NOTE_UPDATES: Record<string, Record<string, string>> = {
  claude: { 'Claude 구독 로그인(claude CLI)을 써. ACP 어댑터 내장.': CLAUDE_NOTE, 'Claude 구독 로그인(claude CLI)을 써요. ACP 어댑터 내장.': CLAUDE_NOTE },
  gemini: { 'Antigravity CLI(agy) 구글 로그인을 써.': AGY_NOTE, 'Antigravity CLI(agy) 구글 로그인을 써요.': AGY_NOTE },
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
