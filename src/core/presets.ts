import type { AgentProfile } from './types';

/** Default agent profiles. Only claude and gemini have been verified on this machine. */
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
    note: 'Claude 구독 로그인(claude CLI)을 써요. ACP 어댑터 내장.',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    color: '#4285f4',
    enabled: true,
    driver: 'acp',
    command: '%LOCALAPPDATA%\\agy\\bin\\agy.exe',
    args: ['acp'],
    modes: { advisor: 'plan', leader: 'default', worker: 'accept-edits' },
    model: 'gemini-4-neon-high',
    note: 'Antigravity CLI(agy) 구글 로그인을 써요.',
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

/** The default notes as versions before 0.3.4 saved them into config.json, by profile id. */
const OLD_NOTES: Record<string, string> = {
  claude: 'Claude 구독 로그인(claude CLI)을 써. ACP 어댑터 내장.',
  gemini: 'Antigravity CLI(agy) 구글 로그인을 써.',
  codex: '미검증. codex CLI 로그인이 필요해.',
  gpt: '미검증. OpenAI API 키와 모델 이름이 필요해.',
  'gemini-api': '미검증. Google AI Studio API 키와 모델 이름이 필요해.',
  'claude-api': '미검증. Anthropic API 키가 필요해(토큰당 과금).',
  local: '미검증. Ollama나 LM Studio를 켜고 모델 이름을 넣어.',
};

/** A saved profile that still has an earlier version's default note gets today's wording; a note the user wrote stays. */
export function refreshDefaultNote(p: AgentProfile): AgentProfile {
  const d = DEFAULT_PROFILES.find((x) => x.id === p.id);
  return d && p.note !== undefined && p.note === OLD_NOTES[p.id] ? { ...p, note: d.note } : p;
}
