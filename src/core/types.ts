// Shared types for the AgentIDE core. No Electron imports here: core must run headless.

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
  /** ACP: executable. Special values: "$node" (Node runtime), "$claude-acp" (bundled Claude ACP adapter). %VAR% is expanded. */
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
  /** Anthropic API only: output_config.effort. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Free-form note shown in the UI (e.g. "미검증"). Not sent to the agent. */
  note?: string;
  /** Instructions sent to this agent only. */
  instructions?: string;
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
}

export type MessageKind = 'text' | 'system' | 'error';

export interface ChatMessage {
  id: string;
  ts: number;
  /** "user", "system" or an agent id. */
  author: string;
  kind: MessageKind;
  text: string;
  thought?: string;
  tools?: ToolEvent[];
  streaming?: boolean;
  taskId?: string;
  /** System messages are hidden from agents unless shared (e.g. task results). */
  share?: boolean;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequestInfo {
  id: string;
  agentId: string;
  taskId?: string;
  title: string;
  kind?: string;
  detail?: string;
  options: PermissionOption[];
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'merged' | 'discarded';

export interface TaskInfo {
  id: string;
  agentId: string;
  title: string;
  status: TaskStatus;
  branch: string;
  worktree: string;
  baseCommit: string;
  createdAt: number;
  createdBy: string;
  description: string;
  summary?: string;
  error?: string;
  diffStat?: string;
}

export interface RoomSettings {
  mode: RoomMode;
  leaderId?: string;
  /** Chat mode: agents allowed to edit files. */
  executorIds: string[];
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  /** Max agent turns triggered by one user message. */
  maxHops: number;
  maxConcurrentTasks: number;
}

export interface RoomSnapshot {
  projectDir: string;
  settings: RoomSettings;
  messages: ChatMessage[];
  tasks: TaskInfo[];
  permissions: PermissionRequestInfo[];
  activeAgentId?: string;
  queue: string[];
  isGitRepo: boolean;
}

export type RoomEvent =
  | { type: 'message'; message: ChatMessage }
  | { type: 'messages-reset'; messages: ChatMessage[] }
  | { type: 'tasks'; tasks: TaskInfo[] }
  | { type: 'permissions'; permissions: PermissionRequestInfo[] }
  | { type: 'status'; activeAgentId?: string; queue: string[] }
  | { type: 'settings'; settings: RoomSettings }
  | { type: 'agent-log'; agentId: string; line: string };

export interface PermissionAsk {
  title: string;
  kind?: string;
  detail?: string;
  options: PermissionOption[];
}

export interface DriverEvents {
  onText(chunk: string): void;
  onThought?(chunk: string): void;
  onTool(ev: ToolEvent): void;
  /** Resolve with the chosen optionId, or null to cancel. */
  onPermission(req: PermissionAsk): Promise<string | null>;
}

export interface AgentDriver {
  readonly profile: AgentProfile;
  readonly cwd: string;
  start(): Promise<void>;
  setRole(role: Role): Promise<void>;
  prompt(text: string, ev: DriverEvents): Promise<{ stopReason: string }>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
  isBusy(): boolean;
}

export const DEFAULT_SETTINGS: RoomSettings = {
  mode: 'chat',
  executorIds: [],
  autoApproveEdits: true,
  autoApproveCommands: false,
  maxHops: 8,
  maxConcurrentTasks: 2,
};
