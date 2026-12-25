// Application state behind the HTTP API: config, current project room, terminals, logs.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AcpDriver, type LoginMethod } from '../core/acp-driver';
import { ApiDriver, listApiModels } from '../core/api-driver';
import { Checkpoints } from '../core/checkpoints';
import { ProjectFolder } from '../core/folder';
import * as G from '../core/git';
import { programsKey, repoPrograms } from '../core/gittrust';
import { REDO_LIMITS } from '../core/jobs';
import { leftOf, nowOf, type SessionNow } from '../core/now';
import { findText, type FoundText } from '../core/findtext';
import { decodeCp949 } from '../core/textfile';
import { isGitName, leaves, realInside, realOrSelf, within } from '../core/paths';
import { PROFILE_UPGRADES, upgradeSavedProfiles } from '../core/presets';
import { killTree, nodeRuntime, onEnded, programPath, resolveCommand, run, runtimeDir, setToolsDir, startApart, which } from '../core/proc';
import { TOOL_COMMANDS, TOOLS, type ToolId } from '../core/providers';
import { modelChoices, type ModelEntry } from '../core/effort';
import { agentBy, withoutTwins } from '../core/twins';
import { BRIDGE_SERVER, Room, taskDir } from '../core/room';
import { envCheck, gitIdentity, initRepo, leadsOut, risky, setGitIdentity, type EnvItem, type WindowInfo } from './envcheck';
import { castOf, MAX_ATTACHMENTS, MAX_FIND, shortError, toldError, type AgentProfile, type Attachment, type Cast, type ChatMessage, type PrStatus, type RoomEvent, type RoomSettings, type StartSetup, type TaskInfo, type ToolDetail } from '../core/types';
import { acpMcpServers, BROWSER_MANIFEST, EXAMPLE_MANIFEST, expandCommand, loadPlugins, MANIFEST, pluginFingerprint, pluginInfo, type LoadedPlugin } from './plugins';
import { readJsonFile, writeFileAtomic } from './files';
import { listFolders, warmFolders, type FolderListing } from './folders';
import { parseRegistry, REGISTRY_URL, type RegistryEntry } from '../core/acp-registry';
import { commitContext, commitFiles, createBranch, createPr, gitStatus, prForBranch, prStatus, push } from './gitops';
import { GitHub, githubStatus } from './github';
import type { LastCrash } from './lastrun';
import type { AppLog } from './log';
import { SecretStore } from './secrets';
import { psCall, Terminals } from './terminals';
import { findLocalServers, Tools } from './tools';

/** How long a connection check may take (Claude's first start can be slow). */
const CHECK_LIMIT_MS = 90_000;

/** The promise, or an error when it takes longer than ms. */
/** All that a message says, the folded part too. */
const wordsOf = (m: ChatMessage): string => (m.detail ? `${m.text}\n${m.detail}` : m.text);

/** Text as it is, in Markdown: the fence is longer than any in it. */
function fenced(text: string): string[] {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((x) => x.length + 1)));
  return [fence, ...text.split('\n'), fence];
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(msg)), ms)));
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
const SAVE_FAILED = '대화와 프로젝트 설정을 디스크에 저장하지 못했어요. 지금 앱을 닫으면 그 뒤의 내용이 사라질 수 있으니, 디스크에 남은 공간과 데이터 폴더의 권한을 확인해 주세요. 저장이 다시 되면 이 알림은 사라져요.';
const ATTACHMENT_RE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
const MAX_ATTACHMENT = 3_600_000;
const MIME_OF_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** The image type, judged by the file's first bytes. */
function imageKind(b: Buffer): { ext: string; mime: string } | undefined {
  if (b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return undefined;
}

export interface AppConfig {
  profiles: AgentProfile[];
  lastProject?: string;
  recentProjects: string[];
  /** The first-run guide was closed once, so it no longer opens by itself (its 안내 button still opens it). */
  guideSeen?: boolean;
  /** Closing the last app window leaves the app running behind an icon by the clock. Missing: yes. */
  keepRunning?: boolean;
  /** Instructions for every agent in every project. */
  instructions?: string;
  /** Plugin on/off by key ("global:id" or "project:<hash>:id"). Missing: global on, project off. */
  plugins?: Record<string, boolean>;
  /** Project plugin key → its files' fingerprint when it was turned on; a plugin whose files changed is off again. */
  pluginApprovals?: Record<string, string>;
  /**
   * Folder (lower case) → the programs its repository's settings start, as the user agreed to them (gittrust's key).
   * "before": opened by a version that never asked, so those programs have run already; taken as they are.
   */
  trustedRepos?: Record<string, string>;
  /** Models each agent offered when it last started or was checked, for the model picker. */
  modelLists?: Record<string, ModelEntry[]>;
  /** One-time profile changes this config has had (PROFILE_UPGRADES), so each runs once. */
  upgrades?: string[];
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  count: number;
  /** The user renamed it, so don't auto-title from the first message. */
  titled?: boolean;
  /** Who takes part in it, and as what. Missing until it was open once: as in the conversation before it. */
  cast?: Partial<Cast>;
  /** What goes on in it. Here, what was left open when it was closed; the windows get what is so now (see listOf). */
  now?: SessionNow;
  /** The session whose summary it began with. */
  from?: string;
  /** When an AI last ended an answer in it, and when the user last had it before their eyes: later than that, the answer is new to them. */
  answered?: number;
  seen?: number;
}

/** Per-project data: tasks and room settings (but for a session's cast) are shared by all sessions; each session keeps its own transcript. */
interface ProjectData {
  projectDir: string;
  settings?: Partial<RoomSettings>;
  tasks?: TaskInfo[];
  activeSession?: string;
  sessions: SessionMeta[];
  /** Saved ways to start this project; `autoSetup` is applied whenever the project opens. */
  setups?: StartSetup[];
  autoSetup?: string;
}

const SETUP_TABS = ['diff', 'tasks', 'file', 'preview', 'term', 'logs'];
const SETUP_KEYS = ['mode', 'leaderId', 'executorIds', 'listenerIds', 'autoApproveEdits', 'autoApproveCommands', 'autoReview', 'reviewerId', 'maxConcurrentTasks', 'maxHops', 'taskApproval', 'redoLimit'] as const;

/** A preview address the window will open (the same rule as its address bar): http(s) on this computer. */
function previewAddress(raw: string): string {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error('미리보기 주소 형식이 이상해요');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('미리보기 주소는 http:// 나 https:// 여야 해요');
  const h = u.hostname.toLowerCase();
  if (h !== 'localhost' && h !== '127.0.0.1' && !h.endsWith('.localhost')) throw new Error('미리보기는 이 컴퓨터에서 도는 개발 서버(localhost, 127.0.0.1) 주소만 돼요');
  if (u.href.length > 500) throw new Error('미리보기 주소가 너무 길어요');
  return u.href;
}

const PROJECT_INSTRUCTIONS_FILE = 'AI-DE.md';
/** The most of it the agents get, and that is changed in the app. */
const INSTRUCTIONS_MAX = 100_000;
/** The file viewer reads this much; bigger files are read-only in the app. */
const READ_LIMIT = 200_000;
const NEW_SESSION_TITLE = '새 대화';
const TIDY_MS = 5 * 60 * 1000;
/** How often the sessions nobody looks at are asked whether they are done. */
const WATCH_MS = 2000;
/**
 * A session that is done stays open for a while, so that its agents still know the conversation when the user comes back
 * to answer: this long, and no more than this many, since each keeps its agents' programs in memory.
 */
const KEEP_IDLE_MS = 10 * 60 * 1000;
const KEEP_IDLE = 3;

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The session used last first. */
const sorted = (list: SessionMeta[]): SessionMeta[] => [...list].sort((a, b) => b.updatedAt - a.updatedAt);

export type Broadcast = (ev: Record<string, unknown>) => void;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

interface OpenProject {
  dir: string;
  hash: string;
  data: ProjectData;
  checkpoints: Checkpoints;
  /** What its sessions share while they are open. */
  folder: ProjectFolder;
  /** The global plugins and its own. */
  plugins: LoadedPlugin[];
  /** Its open sessions by id: the one in the window, those where something still runs, and some that have just ended. */
  rooms: Map<string, Room>;
}

export class App {
  readonly dataDir: string;
  private configFile: string;
  config: AppConfig;
  /** The session in the window, and its project. Others may be open beside them (OpenProject.rooms). */
  room?: Room;
  private project?: OpenProject;
  /** The projects with an open session, by hash. */
  private projects = new Map<string, OpenProject>();
  /** Where agents' ask_agent calls go: set by the server once it listens. */
  bridge?: { url: string; token: (session: string, agentId: string) => string; script: string };
  private projectInsCache = new Map<string, { mtimeMs: number; text: string }>();
  private globalPlugins: LoadedPlugin[] = [];
  readonly pluginDir: string;
  readonly secrets: SecretStore;
  private terms = new Map<string, ChildProcess>();
  private logs = new Map<string, string[]>();
  /** gh calls for a PR's status still running, by project and address: windows asking at once share one. */
  private prAsks = new Map<string, Promise<PrStatus>>();
  /** Problems the user should know about (a broken settings file was set aside), shown until dismissed. */
  private warnings: string[] = [];
  /** Project and conversation files whose last save failed. */
  private unsaved = new Set<string>();
  private tidying?: NodeJS.Timeout;

  /** How the last run ended, when it didn't end as it should; set by the server's start-up. */
  lastCrash?: LastCrash;

  constructor(
    dataDir: string,
    private broadcast: Broadcast,
    private log?: AppLog,
  ) {
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
    this.configFile = path.join(dataDir, 'config.json');
    this.secrets = new SecretStore(path.join(dataDir, 'secrets.json'), (moved) =>
      this.warn(`저장된 API 키 파일을 읽지 못해서 ${path.basename(moved)}(으)로 옮겨 뒀어요. API 키를 다시 입력해 주세요.`),
    );
    this.config = this.loadConfig();
    this.pluginDir = path.join(dataDir, 'plugins');
    mkdirSync(this.pluginDir, { recursive: true });
    this.reloadPlugins();
    this.ptys = new Terminals(dataDir, broadcast);
    // Next to the installed app, so uninstalling it removes them too; with the data in a run from source.
    const rt = process.env.AI_DE_DATA_DIR ? undefined : runtimeDir();
    const toolsDir = rt ? path.join(path.dirname(rt), 'tools') : path.join(dataDir, 'tools');
    setToolsDir(toolsDir);
    this.tools = new Tools(toolsDir, (info) => broadcast({ type: 'install', info, tools: this.tools.list() }));
    void this.tools.sweep();
    void this.lookTools();
    this.github = new GitHub((login) => broadcast({ type: 'github', login: login ?? null }));
    setTimeout(warmFolders, 3000).unref();
  }

  readonly ptys: Terminals;
  readonly tools: Tools;
  readonly github: GitHub;

  /** A terminal in the project folder. */
  /** A terminal in the project, or in a task's folder; `dev` types the project's dev server command there. */
  async openTerminal(shell: string, cols: number, rows: number, taskId?: string, dev = false) {
    const room = this.requireRoom();
    if (!taskId) return this.ptys.open(room.projectDir, shell, cols, rows);
    const t = this.taskFolder(taskId);
    const command = dev ? room.snapshot().settings.hooks?.dev : undefined;
    if (dev && !command) throw new Error('개발 서버 명령이 없어요. 작업 탭의 「작업 준비·병합 설정」에 적어 주세요.');
    // Every task terminal knows its task, as the task's commands do. The dev command is written for PowerShell, like them.
    return this.ptys.open(taskDir(t), dev ? 'powershell' : shell, cols, rows, { label: `작업 #${t.id}${dev ? ' 개발 서버' : ''}`, command, taskId: t.id, env: room.taskEnv(t.id) });
  }

  /** How this run's window was opened; set by the server's start-up. */
  windowInfo: () => WindowInfo = () => ({ host: false });

  // ---------------------------------------------------------------- environment check

  envCheck(inAppWindow: boolean): Promise<EnvItem[]> {
    return envCheck({
      dataDir: this.dataDir,
      projectDir: this.room?.projectDir,
      terminalHost: () => this.ptys.hostExe(),
      shells: this.ptys.shells().map((x) => x.name),
      window: this.windowInfo(),
      inAppWindow,
    });
  }

  envGitIdentity(name: string, email: string): Promise<void> {
    return setGitIdentity(name, email);
  }

  /** git's global user.name and user.email, the ones the guide sets (a project may set its own); null without git. */
  envGitUser(): Promise<{ name: string; email: string } | null> {
    return gitIdentity(this.room?.projectDir ?? os.homedir());
  }

  keepsRunning(): boolean {
    return this.config.keepRunning !== false;
  }

  setKeepRunning(on: boolean): void {
    this.config.keepRunning = on;
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  guideSeen(): void {
    if (this.config.guideSeen) return;
    this.config.guideSeen = true;
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  async envGitInit(): Promise<{ initialized: boolean; committed: boolean; files: number; risky: string[] }> {
    const room = this.requireRoom();
    const rooms = this.rooms(this.project);
    if (rooms.some((r) => r.isBusy())) throw new Error('AI가 응답 중이거나 작업이 돌고 있어요. 끝난 뒤에 해 주세요.');
    const r = await initRepo(room.projectDir);
    for (const x of rooms) await x.recheckGit();
    this.broadcast({ type: 'state', state: this.state() });
    return r;
  }

  githubStatus = githubStatus;
  findLocalServers = () => findLocalServers();

  async terminalInfo() {
    return { available: !!(await this.ptys.hostExe()), shells: this.ptys.shells(), terms: this.ptys.list() };
  }

  private loadConfig(): AppConfig {
    const r = readJsonFile<AppConfig>(this.configFile, (c) => !!c && typeof c === 'object' && Array.isArray(c.profiles));
    if (r.moved) {
      this.warn(
        `설정 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 두고 기본 설정으로 시작했어요. AI 설정과 전체 지침을 확인해 주세요. 옛 파일은 ${path.dirname(r.moved)}에 있어요.`,
      );
    }
    const c = r.value;
    if (c) {
      const up = upgradeSavedProfiles(c.profiles, c.upgrades);
      const next: AppConfig = { ...c, profiles: up.profiles, upgrades: up.done, recentProjects: c.recentProjects ?? [] };
      next.trustedRepos ??= Object.fromEntries(next.recentProjects.map((p) => [p.toLowerCase(), 'before']));
      // Written now so a one-time change is not run again on a later start that saves nothing.
      if (up.changed) writeFileAtomic(this.configFile, JSON.stringify(next, null, 2));
      return next;
    }
    // No agents yet: the guide or the AI 추가하기 window adds each one as it is connected.
    return { profiles: [], recentProjects: [], trustedRepos: {}, upgrades: [...PROFILE_UPGRADES] };
  }

  private saveConfig(): void {
    writeFileAtomic(this.configFile, JSON.stringify(this.config, null, 2));
  }

  /** A notice at the top of every window, until it is dismissed. */
  /**
   * A line for the log without the names of sessions and tasks, which are the beginning of what the user wrote. The log goes
   * into problem reports, and those are public.
   */
  withoutTitles(text: string): string {
    if (!text.includes('「')) return text;
    const titles = new Set<string>();
    for (const p of this.projects.values()) {
      for (const s of p.data.sessions) titles.add(s.title);
      for (const x of p.data.tasks ?? []) titles.add(x.title).add(x.job?.title ?? '');
      for (const s of p.data.settings?.schedules ?? []) titles.add(s.name);
    }
    for (const list of this.closedLists.values()) for (const s of list) titles.add(s.title);
    return text.replace(/「([^「」]+)」/g, (all, name: string) => (titles.has(name) || titles.has(name.replace(/( \(이어서\))+$/, '')) ? '「…」' : all));
  }

  warn(text: string): void {
    if (this.warnings.includes(text)) return;
    this.log?.add('주의', text);
    this.warnings.push(text);
    // The constructor warns before the server sends anything; state() carries the list to windows that connect later.
    if (this.config) setImmediate(() => this.broadcast({ type: 'state', state: this.state() }));
  }

  dismissWarnings(): void {
    this.warnings = [];
    this.broadcast({ type: 'state', state: this.state() });
  }

  private hash(dir: string): string {
    return createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
  }

  state() {
    return {
      config: this.config,
      secretNames: this.secrets.names(),
      room: this.room?.snapshot(),
      sessions: this.sessionsState(),
      plugins: this.plugins.map(pluginInfo),
      pluginDir: this.pluginDir,
      dataDir: this.dataDir,
      warnings: this.warnings,
      // Not the log lines it holds: the report window asks for those.
      lastCrash: this.lastCrash && { at: this.lastCrash.at, why: this.lastCrash.why, seen: this.lastCrash.seen },
      tools: this.tools.list(),
      installs: this.tools.installs(),
      github: this.github.current,
    };
  }

  /** The open sessions of a project, or of all. */
  private rooms(of?: OpenProject): Room[] {
    return (of ? [of] : [...this.projects.values()]).flatMap((p) => [...p.rooms.values()]);
  }

  /** A project's sessions with what goes on in each, the one used last first. The window knows its own one better. */
  private listOf(p: OpenProject): SessionMeta[] {
    return sorted(p.data.sessions).map((x) => {
      const room = p.rooms.get(x.id);
      if (!room) return x;
      const more = { now: undefined, summarizing: this.summarizing.has(room) };
      return room === this.room ? { ...x, ...more } : { ...x, ...more, now: nowOf(room.snapshot()), busy: room.turnRunning() ? 'turn' : room.isBusy() ? 'work' : undefined };
    });
  }

  /** The sessions of projects that aren't open, as they were last saved. Only this program writes them. */
  private closedLists = new Map<string, SessionMeta[]>();

  /**
   * The other folders used lately, with their sessions. Only the app's own data is read: the folders may be on a disk that
   * is slow, or gone.
   */
  private otherFolders(): { dir: string; list: SessionMeta[] }[] {
    const seen = new Set([this.project?.hash]);
    const out: { dir: string; list: SessionMeta[] }[] = [];
    for (const dir of [...this.config.recentProjects, ...[...this.projects.values()].map((p) => p.dir)]) {
      const h = this.hash(dir);
      if (seen.has(h)) continue;
      seen.add(h);
      const open = this.projects.get(h);
      let list = open ? this.listOf(open) : this.closedLists.get(h);
      if (!list) {
        try {
          const saved = JSON.parse(readFileSync(path.join(this.projectDataDir(h), 'project.json'), 'utf8')).sessions;
          list = Array.isArray(saved) ? sorted(saved) : [];
        } catch {
          list = [];
        }
        this.closedLists.set(h, list);
      }
      if (list.length) out.push({ dir, list });
    }
    return out;
  }

  private sessionsState() {
    if (!this.project) return undefined;
    return { activeId: this.project.data.activeSession, list: this.listOf(this.project), others: this.otherFolders() };
  }

  private tellSessions(): void {
    clearTimeout(this.telling);
    this.telling = undefined;
    // Between two sessions: the windows get all of it once the next one is there.
    if (!this.room) return;
    this.broadcast({ type: 'sessions', sessions: this.sessionsState() });
  }

  private telling?: NodeJS.Timeout;
  /** Something changed in a session that isn't in the window: the map and the lists show it, a few times a second at most. */
  private tellSoon(): void {
    this.telling ??= setTimeout(() => this.tellSessions(), 300);
  }

  // ---------------------------------------------------------------- project / room

  private opening: Promise<unknown> = Promise.resolve();
  /** Changes of project or conversation, one at a time: each closes the open room and starts another. */
  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opening.then(fn, fn);
    this.opening = run.catch(() => undefined);
    return run;
  }

  /**
   * `trustGit`: the user was shown the programs the folder's git settings start, and opens it all the same. `session`:
   * the one to open there, instead of the one open last.
   */
  openProject(dir: string, trustGit = false, session?: string): Promise<void> {
    return this.inTurn(() => this.openProjectNow(dir, trustGit, session));
  }

  /** What the user was last asked about: folder (lower case) → the programs named there. */
  private askedRepos = new Map<string, string>();

  /** Asks before the first git command in a folder whose own git settings would start a program. */
  private async checkGitPrograms(abs: string, trustGit: boolean): Promise<void> {
    const id = abs.toLowerCase();
    const known = (this.config.trustedRepos ??= {});
    const list = await repoPrograms(abs);
    if (!list.length) {
      // Nothing there now: what turns up later is asked about.
      if (known[id]) {
        delete known[id];
        this.saveConfig();
      }
      return;
    }
    const key = programsKey(list);
    if (known[id] === key) return;
    if (known[id] !== 'before' && !(trustGit && this.askedRepos.get(id) === key)) {
      this.askedRepos.set(id, key);
      const lines = list.slice(0, 6).map((p) => `· ${p.key} = ${p.value.replace(/\s+/g, ' ').slice(0, 160)}`);
      throw Object.assign(
        new Error(
          `이 폴더의 git 설정에는 폴더를 열기만 해도 실행되는 프로그램이 들어 있어요.\n${lines.join('\n')}${list.length > 6 ? `\n· 외 ${list.length - 6}개` : ''}\n\n` +
            '직접 설정했거나 믿는 폴더일 때만 여세요. 모르는 사람에게 받은 폴더라면 열지 마세요.',
        ),
        { code: 'GIT_PROGRAMS' },
      );
    }
    known[id] = key;
    this.saveConfig();
  }

  private async openProjectNow(dir: string, trustGit: boolean, session?: string): Promise<void> {
    const abs = path.resolve(dir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`폴더가 없어요: ${abs}`);
    await this.checkGitPrograms(abs, trustGit);
    const h = this.hash(abs);
    // The same folder by another path (a junction): its sessions would not know of the changes made in these.
    const real = realOrSelf(abs).toLowerCase();
    const twin = [...this.projects.values()].find((p) => p.hash !== h && realOrSelf(p.dir).toLowerCase() === real);
    if (twin && this.rooms(twin).some((r) => r.isBusy())) throw new Error(`이 폴더는 「${twin.dir}」로도 열려 있고, 거기서 AI가 일하는 중이에요. 끝난 뒤에 열어 주세요.`);
    const was = this.project;
    const at = this.room?.id;
    this.leave();
    let running: OpenProject | undefined;
    try {
      // Opened once more, it is read from its files again, as after a start.
      if (was?.hash === h) await this.closeDone(was);
      running = this.projects.get(h);
      this.project = running ?? this.loadProject(abs, h);
      this.projects.set(h, this.project);
      const { sessions, activeSession } = this.project.data;
      const sid = [session, activeSession].find((id) => sessions.some((x) => x.id === id)) ?? sessions[0]?.id ?? this.addSession(this.project).id;
      await this.enter(sid);
    } catch (e) {
      // The window stays where it was, if that is still open.
      if (!running && this.project !== was) this.projects.delete(h);
      this.room = at ? was?.rooms.get(at) : undefined;
      this.project = this.room && was;
      if (!this.room) this.broadcast({ type: 'state', state: this.state() });
      throw e;
    }
    // What runs in the one before goes on. The rest lets go of its folder: the user may want to move or delete it.
    if (was && was.hash !== h) await this.closeDone(was);
    // Lets go of old checkpoints while nothing runs. Not right away: the user is about to begin.
    clearInterval(this.tidying);
    this.tidying = setInterval(() => {
      if (!this.busy()) void this.project?.checkpoints.clean().catch((e) => console.error('되돌리기 기록을 정리하지 못했어요:', e?.message ?? e));
    }, TIDY_MS).unref();
    const data = this.project.data;
    this.config.lastProject = abs;
    this.config.recentProjects = [abs, ...this.config.recentProjects.filter((p) => p.toLowerCase() !== abs.toLowerCase())].slice(0, 10);
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
    // One that was open all the while has begun already.
    const auto = !running && data.setups?.find((x) => x.id === data.autoSetup);
    if (auto) await this.applySetup(auto.id).catch((e) => this.warn(`시작 구성 「${auto.name}」을 적용하지 못했어요: ${e?.message ?? e}`));
  }

  private loadProject(dir: string, hash: string): OpenProject {
    const data = this.loadProjectData(dir, hash);
    const folder = new ProjectFolder(data.tasks);
    data.tasks = folder.tasks;
    const at = realOrSelf(dir).toLowerCase();
    folder.kin = () => {
      const near = (p: OpenProject): boolean => {
        const other = realOrSelf(p.dir).toLowerCase();
        return within(at, other) || within(other, at);
      };
      return this.projects.size > 1 ? [...this.projects.values()].filter((p) => p.folder !== folder && near(p)).map((p) => p.folder) : [];
    };
    return { dir, hash, data, folder, checkpoints: new Checkpoints(dir, path.join(this.dataDir, 'checkpoints', `${hash}.git`)), plugins: this.pluginsFor({ dir, hash }), rooms: new Map() };
  }

  /** Closes the sessions of a project that have nothing to do, and the project with the last one. */
  private async closeDone(p: OpenProject): Promise<void> {
    for (const [id, room] of [...p.rooms]) if (room !== this.room && !room.isBusy() && this.isSaved(p, room)) await this.closeRoom(p, id);
    if (!p.rooms.size) await this.closeProject(p);
  }

  /** Whether all of a session is on disk. While that can't be (disk full), it stays open, and it is tried again. */
  private isSaved(p: OpenProject, room: Room): boolean {
    room.flush();
    return ![...this.unsaved].some((f) => within(this.projectDataDir(p.hash), f));
  }

  private async closeProject(p: OpenProject): Promise<void> {
    await p.checkpoints.stopCleaning();
    this.projects.delete(p.hash);
    this.closedLists.set(p.hash, sorted(p.data.sessions));
    // Its files are not written again.
    for (const f of this.unsaved) if (within(this.projectDataDir(p.hash), f)) this.unsaved.delete(f);
  }

  /** The session in the window gives its place to another. It stays open: see closeIdle. */
  private leave(): void {
    const room = this.room;
    this.room = undefined;
    if (!room) return;
    room.flush();
    this.idleSince.set(room, Date.now());
    this.watching ??= setInterval(() => this.lookIdle(), WATCH_MS).unref();
  }

  /** The session goes into the window, as it runs already or from its file. */
  private async enter(sessionId: string): Promise<void> {
    const proj = this.project!;
    this.room = proj.rooms.get(sessionId) ?? (await this.startRoom(proj, sessionId));
    proj.data.activeSession = sessionId;
    this.saveProjectData();
  }

  private watching?: NodeJS.Timeout;
  /** Since when a session that isn't in the window has had nothing to do. */
  private idleSince = new WeakMap<Room, number>();
  private looking = false;

  private lookIdle(): void {
    if (this.looking) return;
    this.looking = true;
    void this.inTurn(() => this.closeIdle())
      .catch((e) => console.error('끝난 세션을 닫지 못했어요:', e?.message ?? e))
      .finally(() => (this.looking = false));
  }

  /** Closes the sessions nobody looks at that have been done for a while, or are more than are kept. */
  private async closeIdle(): Promise<void> {
    const now = Date.now();
    const idle: { p: OpenProject; id: string; since: number }[] = [];
    let others = 0;
    for (const p of this.projects.values())
      for (const [id, room] of p.rooms) {
        if (room === this.room) continue;
        others++;
        if (room.isBusy()) this.idleSince.delete(room);
        else {
          const since = this.idleSince.get(room) ?? now;
          this.idleSince.set(room, since);
          idle.push({ p, id, since });
        }
      }
    idle.sort((a, b) => b.since - a.since);
    const over = idle.filter((x, i) => (i >= KEEP_IDLE || now - x.since > KEEP_IDLE_MS) && this.isSaved(x.p, x.p.rooms.get(x.id)!));
    for (const { p, id } of over) {
      await this.closeRoom(p, id);
      if (p !== this.project && !p.rooms.size) await this.closeProject(p);
    }
    if (over.length) this.tellSessions();
    if (others > over.length) return;
    clearInterval(this.watching);
    this.watching = undefined;
  }

  /** Ends a session's agents and saves it. What waits for the user is remembered with it. */
  private async closeRoom(p: OpenProject, id: string): Promise<void> {
    const room = p.rooms.get(id);
    if (!room) return;
    const meta = p.data.sessions.find((x) => x.id === id);
    if (meta) meta.now = leftOf(nowOf(room.snapshot()));
    p.rooms.delete(id);
    await room.dispose();
    this.unsaved.delete(this.sessionFile(id, p.hash));
  }

  // ---------------------------------------------------------------- start setups

  setups(): { list: StartSetup[]; autoId?: string } {
    const data = this.requireProject().data;
    return { list: data.setups ?? [], autoId: data.autoSetup };
  }

  private requireProject(): OpenProject {
    if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    return this.project;
  }

  /** A setup from the window, checked field by field. */
  private cleanSetup(raw: any): StartSetup {
    const name = String(raw?.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error('시작 구성 이름을 적어 주세요');
    const ids = new Set(this.config.profiles.map((p) => p.id));
    const shells = new Set(this.ptys.shells().map((x) => x.id));
    const out: StartSetup = { id: typeof raw?.id === 'string' && /^[a-z0-9]{1,16}$/.test(raw.id) ? raw.id : randomUUID().slice(0, 8), name, terminals: [] };
    // None picked means the agents stay as they are, not all of them off.
    if (Array.isArray(raw?.agents)) {
      const on = raw.agents.map(String).filter((id: string) => ids.has(id));
      if (on.length) out.agents = on;
    }
    if (raw?.settings && typeof raw.settings === 'object') {
      const st: Record<string, unknown> = {};
      for (const k of SETUP_KEYS) if (raw.settings[k] !== undefined) st[k] = raw.settings[k];
      if (st.mode !== undefined && !['chat', 'lead', 'parallel'].includes(String(st.mode))) delete st.mode;
      for (const k of ['autoApproveEdits', 'autoApproveCommands', 'autoReview', 'taskApproval']) if (st[k] !== undefined) st[k] = !!st[k];
      for (const k of ['maxConcurrentTasks', 'maxHops']) if (st[k] !== undefined) st[k] = Math.max(1, Math.min(k === 'maxHops' ? 50 : 8, Math.round(Number(st[k]) || 1)));
      if (!REDO_LIMITS.includes(st.redoLimit as number)) delete st.redoLimit;
      for (const k of ['leaderId', 'reviewerId']) if (st[k] !== undefined && (typeof st[k] !== 'string' || !ids.has(st[k] as string))) delete st[k];
      for (const k of ['executorIds', 'listenerIds']) if (st[k] !== undefined) st[k] = Array.isArray(st[k]) ? (st[k] as unknown[]).map(String).filter((id) => ids.has(id)) : [];
      out.settings = st as StartSetup['settings'];
    }
    if (Array.isArray(raw?.terminals))
      out.terminals = raw.terminals
        .slice(0, 6)
        .map((t: any) => ({ shell: shells.has(String(t?.shell)) ? String(t.shell) : 'powershell', command: String(t?.command ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000) }));
    const url = String(raw?.previewUrl ?? '').trim();
    if (url) out.previewUrl = previewAddress(url);
    if (SETUP_TABS.includes(raw?.tab)) out.tab = raw.tab;
    return out;
  }

  saveSetup(raw: unknown): StartSetup {
    const proj = this.requireProject();
    const s = this.cleanSetup(raw);
    const list = proj.data.setups ?? [];
    const at = list.findIndex((x) => x.id === s.id);
    if (at < 0 && list.length >= 20) throw new Error('시작 구성은 20개까지 저장할 수 있어요');
    proj.data.setups = at < 0 ? [...list, s] : list.map((x) => (x.id === s.id ? s : x));
    this.saveProjectData();
    return s;
  }

  deleteSetup(id: string): void {
    const proj = this.requireProject();
    proj.data.setups = (proj.data.setups ?? []).filter((x) => x.id !== id);
    if (proj.data.autoSetup === id) proj.data.autoSetup = undefined;
    this.saveProjectData();
  }

  setAutoSetup(id: string | undefined): void {
    const proj = this.requireProject();
    if (id && !proj.data.setups?.some((x) => x.id === id)) throw new Error('없는 시작 구성이에요');
    proj.data.autoSetup = id || undefined;
    this.saveProjectData();
  }

  /** Switches agents, room settings, opens the terminals (one already running the same command is left alone). */
  async applySetup(id: string): Promise<{ opened: number; kept: number; failed: string[] }> {
    if (this.applying) throw new Error('시작 구성을 적용하는 중이에요');
    this.applying = true;
    try {
      return await this.applySetupNow(id);
    } finally {
      this.applying = false;
    }
  }

  private applying = false;

  private async applySetupNow(id: string): Promise<{ opened: number; kept: number; failed: string[] }> {
    const proj = this.requireProject();
    const room = this.requireRoom();
    const s = proj.data.setups?.find((x) => x.id === id);
    if (!s) throw new Error('없는 시작 구성이에요');
    if (room.isBusy()) throw new Error('AI가 응답 중이거나 병렬 작업이 돌고 있어요. 끝나거나 중단한 뒤에 적용해 주세요.');
    const failed: string[] = [];
    const before = room.snapshot().settings;
    // Agents removed since the setup was saved are skipped; with none of its agents left, the members stay as they are.
    const known = new Set(this.config.profiles.map((p) => p.id));
    const on = new Set((s.agents ?? []).filter((x) => known.has(x)));
    if (s.agents?.length && !on.size) failed.push('AI: 저장된 AI가 이제 없어서 AI는 그대로 뒀어요');
    else if (on.size) {
      const gone = s.agents!.filter((x) => !known.has(x));
      if (gone.length) failed.push(`AI: 이제 없는 ${gone.join(', ')}은 빼고 적용했어요`);
      // One more of an AI can't be named in a setup: it stays where its AI does.
      await this.setMembers([...on, ...(before.twins ?? []).map((t) => t.id)]);
    }
    if (s.settings && Object.keys(s.settings).length) {
      // Saved before there was listening: it says who edits, so nobody was only listening.
      const next = { ...(s.settings.executorIds ? { listenerIds: [] } : {}), ...s.settings };
      for (const k of ['executorIds', 'listenerIds'] as const) if (next[k]) next[k] = [...next[k], ...(before[k] ?? []).filter((id) => room.isTwin(id))];
      room.updateSettings(next);
    }
    let opened = 0;
    let kept = 0;
    // Windows paths: the same folder may come back in another case.
    const here = path.resolve(room.projectDir).toLowerCase();
    const running = this.ptys.list().map((t) => t.info).filter((t) => t.alive && !t.taskId && path.resolve(t.cwd).toLowerCase() === here);
    for (const t of s.terminals) {
      const same = running.findIndex((r) => r.shell === t.shell && (r.command ?? '') === t.command);
      if (same >= 0) {
        running.splice(same, 1);
        kept++;
        continue;
      }
      // One that can't open (eight already) doesn't stop the rest, nor the preview and tab.
      try {
        await this.ptys.open(room.projectDir, t.shell, 80, 24, { command: t.command || undefined });
        opened++;
      } catch (e: any) {
        failed.push(`${t.command.split('\n')[0] || t.shell}: ${e?.message ?? e}`);
      }
    }
    // An address saved before the check below existed is dropped here rather than ignored by the window.
    let previewUrl: string | undefined;
    try {
      previewUrl = s.previewUrl ? previewAddress(s.previewUrl) : undefined;
    } catch (e: any) {
      failed.push(`미리보기: ${e?.message ?? e}`);
    }
    this.broadcast({ type: 'setup-applied', projectDir: room.projectDir, name: s.name, previewUrl, tab: s.tab });
    if (failed.length) this.warn(`시작 구성 「${s.name}」 중 일부를 적용하지 못했어요: ${failed.join(' / ')}`);
    return { opened, kept, failed };
  }

  private projectDataDir(h: string): string {
    return path.join(this.dataDir, 'rooms', h);
  }

  private sessionFile(id: string, hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'sessions', `${id}.json`);
  }

  /** Images users attached to messages in this project. */
  private attachmentsDir(hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'attachments');
  }

  /**
   * Saves an image the user is about to send. The server names the file; the type comes from the bytes. `shown`: the folder
   * it was put into the message in, which may have left the window while a large one was on its way.
   */
  addAttachment(name: string, data: string, shown?: string): Attachment {
    const proj = shown ? [...this.projects.values()].find((p) => p.dir === shown) : this.project;
    if (!proj) throw new Error(shown ? '그사이 프로젝트를 바꿔서 이미지를 붙이지 못했어요. 다시 붙여 주세요.' : '먼저 프로젝트 폴더를 열어 주세요');
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new Error('이미지가 비어 있어요');
    if (buf.length > MAX_ATTACHMENT) throw new Error(`이미지가 너무 커요 (최대 ${Math.round(MAX_ATTACHMENT / 1e6)}MB)`);
    const kind = imageKind(buf);
    if (!kind) throw new Error('PNG, JPEG, GIF, WebP 이미지만 첨부할 수 있어요');
    const dir = this.attachmentsDir(proj.hash);
    mkdirSync(dir, { recursive: true });
    const id = `${randomUUID()}.${kind.ext}`;
    writeFileSync(path.join(dir, id), buf);
    return { id, name: String(name || `image.${kind.ext}`).slice(0, 120), mime: kind.mime, size: buf.length };
  }

  /** An image a tool gave back (a browser's screenshot): kept beside the attachments, named by the server. */
  private saveToolImage(hash: string, data: string): { id: string; mime: string } | undefined {
    if (data.length > MAX_ATTACHMENT * 1.4) return undefined;
    const buf = Buffer.from(data, 'base64');
    const kind = buf.length && buf.length <= MAX_ATTACHMENT ? imageKind(buf) : undefined;
    if (!kind) return undefined;
    const dir = this.attachmentsDir(hash);
    mkdirSync(dir, { recursive: true });
    const id = `${randomUUID()}.${kind.ext}`;
    writeFileSync(path.join(dir, id), buf);
    return { id, mime: kind.mime };
  }

  /** An attachment taken off before sending. */
  removeAttachment(id: string): void {
    if (!this.project || !ATTACHMENT_RE.test(id)) return;
    // Only images no message holds: sent ones belong to the conversation.
    if (this.rooms(this.project).some((r) => r.snapshot().messages.some((m) => m.attachments?.some((a) => a.id === id)))) return;
    try {
      unlinkSync(path.join(this.attachmentsDir(), id));
    } catch {
      /* already gone */
    }
  }

  /** The file behind /att/<id>, for the window. */
  attachmentFile(id: string): { file: string; mime: string } | undefined {
    if (!this.project || !ATTACHMENT_RE.test(id)) return undefined;
    const file = path.join(this.attachmentsDir(), id);
    if (!existsSync(file)) return undefined;
    return { file, mime: MIME_OF_EXT[id.slice(id.lastIndexOf('.') + 1)] ?? 'application/octet-stream' };
  }

  /** The images tools gave back in a conversation (they go with it). */
  private toolImages(file: string): { id: string }[] {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const out: { id: string }[] = [];
    for (const line of text.split('\n')) {
      if (!line.includes('"images"')) continue;
      try {
        for (const d of Object.values(JSON.parse(line).d ?? {}) as ToolDetail[]) for (const i of d.images ?? []) out.push({ id: i.id });
      } catch {
        /* a broken line */
      }
    }
    return out;
  }

  /** Tool inputs and outputs of a conversation, one line per finished message. */
  private toolsFile(id: string, hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'sessions', `${id}.tools.jsonl`);
  }

  private readToolDetail(file: string, msgId: string, toolId: string): ToolDetail | undefined {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const lines = text.split('\n');
    const key = JSON.stringify(msgId);
    // The latest line for a message wins: a message saves again when it ends after an earlier save.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(key)) continue;
      try {
        const rec = JSON.parse(lines[i]);
        if (rec?.m === msgId && rec.d?.[toolId]) return rec.d[toolId] as ToolDetail;
      } catch {
        /* a torn line */
      }
    }
    return undefined;
  }

  private loadProjectData(abs: string, h: string): ProjectData {
    const dir = this.projectDataDir(h);
    mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    const file = path.join(dir, 'project.json');
    const r = readJsonFile<ProjectData>(file, (d) => !!d && typeof d === 'object' && Array.isArray(d.sessions));
    if (r.value) return this.withCasts(r.value);
    const data: ProjectData = { projectDir: abs, sessions: [] };
    if (r.moved) {
      // The conversations themselves are separate files: list them again.
      data.sessions = this.sessionsOnDisk(path.join(dir, 'sessions'));
      data.activeSession = data.sessions.at(-1)?.id;
      this.warn(
        `이 프로젝트의 대화 목록 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 뒀어요. 대화 ${data.sessions.length}개는 대화 파일에서 다시 찾았고, 대화방 설정(모드, 리더 등)과 작업 목록은 기본값으로 돌아갔어요.`,
      );
      writeFileAtomic(file, JSON.stringify(data, null, 2));
      return data;
    }
    // Migrate the old one-room-per-project file into the first session.
    const legacy = path.join(this.dataDir, 'rooms', `${h}.json`);
    if (existsSync(legacy)) {
      try {
        const old = JSON.parse(readFileSync(legacy, 'utf8'));
        const messages: ChatMessage[] = Array.isArray(old.messages) ? old.messages : [];
        const id = randomUUID().slice(0, 8);
        const first = messages.find((m) => m.author === 'user');
        const ts = messages.at(-1)?.ts ?? Date.now();
        data.settings = old.settings;
        data.tasks = old.tasks;
        data.sessions.push({ id, title: first ? this.titleFrom(first.text) : NEW_SESSION_TITLE, createdAt: messages[0]?.ts ?? ts, updatedAt: ts, count: messages.length });
        data.activeSession = id;
        writeFileAtomic(path.join(dir, 'sessions', `${id}.json`), JSON.stringify({ messages }));
        renameSync(legacy, legacy + '.migrated');
      } catch {
        /* unreadable legacy file: start fresh */
      }
    }
    writeFileAtomic(file, JSON.stringify(data, null, 2));
    return this.withCasts(data);
  }

  /**
   * Up to 0.9.2 the agents that were on took part in every conversation: those conversations keep them, so an agent that
   * joins one later doesn't turn up in all of them. A "작업 계획 승인" turned off back then says nothing about the plan of
   * a job the leader splits, which is shown unless the user turns that off.
   */
  private withCasts(data: ProjectData): ProjectData {
    if (!data.settings || data.settings.memberIds) return data;
    data.settings.memberIds = this.config.profiles.filter((p) => p.enabled).map((p) => p.id);
    delete data.settings.taskApproval;
    for (const s of data.sessions) s.cast ??= castOf(data.settings);
    return data;
  }

  /** The conversations found in a project's session files, oldest first (to rebuild a lost list). */
  private sessionsOnDisk(dir: string): SessionMeta[] {
    const out: SessionMeta[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^[\w-]+\.json$/.test(n));
    } catch {
      return out;
    }
    for (const n of names) {
      try {
        const messages: ChatMessage[] = JSON.parse(readFileSync(path.join(dir, n), 'utf8')).messages;
        if (!Array.isArray(messages)) continue;
        const first = messages.find((m) => m.author === 'user');
        const ts = messages.at(-1)?.ts ?? statSync(path.join(dir, n)).mtimeMs;
        out.push({ id: n.slice(0, -5), title: first ? this.titleFrom(first.text) : NEW_SESSION_TITLE, createdAt: messages[0]?.ts ?? ts, updatedAt: ts, count: messages.length });
      } catch {
        /* a broken conversation file is set aside when it is opened */
      }
    }
    return out.sort((a, b) => a.updatedAt - b.updatedAt);
  }

  private saveProjectData(p = this.project): void {
    if (p) this.saveRoomFile(path.join(this.projectDataDir(p.hash), 'project.json'), JSON.stringify(p.data, null, 2));
  }

  /**
   * Writes a project's or a conversation's file. The app keeps running when it can't (disk full, file locked), but says
   * so: once until saving works again (these files are written all the time), and the notice goes when it does.
   */
  private saveRoomFile(file: string, text: string): void {
    try {
      writeFileAtomic(file, text);
    } catch (e: any) {
      if (!this.unsaved.size) this.warn(SAVE_FAILED + ` (${path.basename(file)}: ${e?.code ?? e?.message ?? e})`);
      this.unsaved.add(file);
      return;
    }
    if (!this.unsaved.delete(file) || this.unsaved.size) return;
    const left = this.warnings.filter((w) => !w.startsWith(SAVE_FAILED));
    if (left.length === this.warnings.length) return;
    this.warnings = left;
    this.broadcast({ type: 'state', state: this.state() });
  }

  private titleFrom(text: string): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > 40 ? line.slice(0, 40) + '…' : line || NEW_SESSION_TITLE;
  }

  /** `first`: a note every agent reads, already in the new conversation, and the session it goes on from. */
  private addSession(proj: OpenProject, first?: { title: string; note: string; from: string }): SessionMeta {
    const now = Date.now();
    const meta: SessionMeta = { id: randomUUID().slice(0, 8), title: NEW_SESSION_TITLE, createdAt: now, updatedAt: now, count: 0 };
    if (first) {
      const note: ChatMessage = { id: randomUUID(), author: 'system', kind: 'system', text: first.note, share: true, ts: now };
      writeFileAtomic(this.sessionFile(meta.id, proj.hash), JSON.stringify({ messages: [note] }));
      // With who takes part in the one it goes on from.
      Object.assign(meta, { title: first.title, titled: true, count: 1, from: first.from, cast: proj.data.sessions.find((x) => x.id === first.from)?.cast });
    }
    proj.data.sessions.push(meta);
    this.saveProjectData(proj);
    return meta;
  }

  /** Opens a session from its file. */
  private async startRoom(proj: OpenProject, sessionId: string): Promise<Room> {
    const file = this.sessionFile(sessionId, proj.hash);
    const r = readJsonFile<{ messages: ChatMessage[] }>(file, (d) => !!d && typeof d === 'object' && Array.isArray(d.messages));
    const messages = r.value?.messages ?? [];
    if (r.moved) this.warn(`대화 기록 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 두고 빈 대화로 열었어요. 옛 파일은 ${path.dirname(r.moved)}에 있어요.`);
    const metaOf = () => proj.data.sessions.find((x) => x.id === sessionId);
    const cast = metaOf()?.cast;
    const room: Room = new Room({
      projectDir: proj.dir,
      sessionId,
      folder: proj.folder,
      title: () => metaOf()?.title ?? NEW_SESSION_TITLE,
      open: () => this.room === room,
      profiles: this.config.profiles,
      settings: cast ? { ...proj.data.settings, ...castOf(cast) } : proj.data.settings,
      messages,
      worktreeRoot: path.join(this.dataDir, 'worktrees', proj.hash),
      onDriverStarted: (id, driver) => {
        const models = driver.describe?.().models;
        if (models?.length) this.rememberModels(agentBy(this.config.profiles, id)?.of ?? id, models);
      },
      createDriver: (profile, cwd, log, ctx) =>
        profile.driver === 'api'
          ? new ApiDriver(profile, cwd, (name) => this.secrets.get(name), log)
          : new AcpDriver(profile, cwd, log, (httpOk) => {
              // Each session starts the plugins' MCP servers from their folders as they are now.
              this.recheckProjectPlugins(proj);
              return [
                ...acpMcpServers(proj.plugins, proj.dir, httpOk),
                // Parallel tasks run beside the room's turns, so only main-room sessions can ask other agents.
                ...(ctx?.taskId ? [] : this.bridgeServers(profile, `${proj.hash}/${sessionId}`)),
              ];
            }),
      checkpoints: proj.checkpoints,
      canAsk: (profile) => profile.driver !== 'api' && !!this.bridge,
      risky: (files) => files.filter((f) => risky(proj.dir, f)),
      leadsOut: (files) => leadsOut(proj.dir, files),
      onEvent: (ev: RoomEvent) => {
        if (ev.type === 'agent-log') {
          this.log?.agent(ev.agentId, ev.line);
          ev = { ...ev, line: ev.line.slice(0, 500) };
          this.pushLog(ev.agentId, ev.line);
          return this.broadcast({ type: 'room', ev });
        }
        // An answer that has ended; the message comes again when somebody reacts to it, and is no newer then.
        if (ev.type === 'message' && ev.message.doneTs && !ev.message.side && !ev.message.reacted) {
          const meta = metaOf();
          if (meta && ev.message.doneTs > (meta.answered ?? 0)) meta.answered = ev.message.doneTs;
        }
        if (this.room === room) return this.broadcast({ type: 'room', ev });
        // Of the others the windows only know what goes on there; how an answer grows doesn't change that.
        if (ev.type !== 'message-delta' && proj.rooms.has(sessionId)) this.tellSoon();
      },
      note: (kind, text) => this.log?.add(kind, text, 600),
      persist: (d) => this.persistSession(proj, sessionId, d),
      releaseFolder: (dir) => this.ptys.closeWithin(dir),
      instructions: (profile) => this.instructionsFor(profile, proj),
      saveToolDetails: (msgId, details) => {
        if (this.projects.get(proj.hash) !== proj) return;
        appendFileSync(this.toolsFile(sessionId, proj.hash), JSON.stringify({ m: msgId, d: details }) + '\n');
      },
      loadToolDetail: (msgId, toolId) => this.readToolDetail(this.toolsFile(sessionId, proj.hash), msgId, toolId),
      attachmentPath: (id) => (ATTACHMENT_RE.test(id) ? path.join(this.attachmentsDir(proj.hash), id) : undefined),
      saveImage: (data) => this.saveToolImage(proj.hash, data),
    });
    const meta = metaOf();
    if (meta) meta.now = undefined;
    proj.rooms.set(sessionId, room);
    try {
      await room.init();
    } catch (e) {
      proj.rooms.delete(sessionId);
      await room.dispose().catch(() => undefined);
      throw e;
    }
    return room;
  }

  /** Ai-De's own MCP server for one agent's session (ask_agent, list_agents, plan_tasks). */
  private bridgeServers(profile: AgentProfile, session: string): any[] {
    const b = this.bridge;
    if (!b || !existsSync(b.script)) return [];
    const rt = nodeRuntime();
    const env = [
      ...Object.entries(rt.env).map(([name, value]) => ({ name, value })),
      { name: 'AI_DE_BRIDGE_URL', value: b.url },
      { name: 'AI_DE_BRIDGE_TOKEN', value: b.token(session, profile.id) },
    ];
    return [{ name: BRIDGE_SERVER, command: rt.file, args: [b.script], env }];
  }

  /** A call from an agent's Ai-De MCP server. `session`: the one the agent is in, which need not be in the window. */
  async bridgeCall(tool: string, agentId: string, args: any, signal: AbortSignal, session: string): Promise<string> {
    const [hash, id] = session.split('/');
    const room = this.projects.get(hash)?.rooms.get(id);
    if (!room) throw new Error('이 대화방은 닫혀 있어');
    if (tool === 'list_agents') return room.listAgents(agentId);
    if (tool === 'plan_tasks') return room.planTasks(agentId, args);
    if (tool === 'ask_agent') return room.askAgent(agentId, String(args?.agent ?? ''), String(args?.question ?? ''), signal);
    throw new Error(`없는 도구야: ${tool}`);
  }

  /** Saves a room's state into the project it was opened for, never into whichever project is open now. */
  private persistSession(proj: OpenProject, sessionId: string, d: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void {
    if (this.projects.get(proj.hash) !== proj) return;
    this.saveRoomFile(this.sessionFile(sessionId, proj.hash), JSON.stringify({ messages: d.messages }));
    // A new session begins with who takes part in the one the user is in, or was in last.
    proj.data.settings = sessionId === proj.data.activeSession || !proj.data.settings ? withoutTwins(d.settings) : { ...d.settings, ...castOf(proj.data.settings) };
    const meta = proj.data.sessions.find((x) => x.id === sessionId);
    if (meta) {
      meta.cast = castOf(d.settings);
      const last = d.messages.at(-1)?.ts;
      if (d.messages.length !== meta.count && last) meta.updatedAt = last;
      meta.count = d.messages.length;
      if (!meta.titled && meta.title === NEW_SESSION_TITLE) {
        const first = d.messages.find((m) => m.author === 'user');
        if (first) meta.title = this.titleFrom(first.text);
      }
    }
    this.saveProjectData(proj);
    this.tellSessions();
  }

  // ---------------------------------------------------------------- sessions

  /** Another session of the open project goes into the window. What runs in the one before it goes on. */
  private async switchTo(sessionId: string): Promise<void> {
    const room = this.room;
    this.leave();
    try {
      await this.enter(sessionId);
    } catch (e) {
      this.room = room;
      throw e;
    }
    this.broadcast({ type: 'state', state: this.state() });
  }

  /** The user has the conversation before their eyes: what was answered in it is no news any more. */
  sawSession(id: string): void {
    const meta = this.project?.data.sessions.find((x) => x.id === id);
    if (!meta || (meta.answered ?? 0) <= (meta.seen ?? 0)) return;
    meta.seen = Date.now();
    this.saveProjectData();
    this.tellSessions();
  }

  /** `shown`: the folder the window had when it was asked for; another one may be opening. */
  newSession(shown?: string): Promise<string> {
    return this.inTurn(async () => {
      if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      if (shown && shown !== this.project.dir) throw new Error('그사이 다른 프로젝트가 열려서 새 세션을 만들지 않았어요. 한 번 더 눌러 주세요.');
      const { id } = this.addSession(this.project);
      await this.switchTo(id);
      return id;
    });
  }

  /** What a conversation shows: not what went on inside the parts of a job. */
  private sessionMessages(id: string): ChatMessage[] {
    const proj = this.project;
    if (!proj) return [];
    const all =
      proj.rooms.get(id)?.snapshot().messages ??
      readJsonFile<{ messages: ChatMessage[] }>(this.sessionFile(id), (d) => !!d && Array.isArray(d.messages)).value?.messages ??
      [];
    return all.filter((m) => !m.side);
  }

  /** A conversation as Markdown, for the user to keep or share. Thought processes are left out. */
  exportSession(id: string): { name: string; markdown: string } {
    const proj = this.project;
    const meta = proj?.data.sessions.find((x) => x.id === id);
    if (!proj || !meta) throw new Error('없는 대화예요');
    const nameOf = (id: string) => agentBy(this.config.profiles, id)?.name ?? id;
    const who = (a: string) => (a === 'user' ? '나' : a === 'system' ? 'Ai-De' : `${nameOf(a)} (@${a})`);
    const when = (ts: number) => new Date(ts).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
    const messages = this.sessionMessages(id);
    const lines: string[] = [`# ${meta.title}`, '', `- 프로젝트: \`${proj.dir}\``, `- 내보낸 때: ${when(Date.now())}`, `- 메시지: ${messages.length}개`, ''];
    for (const m of messages) {
      if (m.kind === 'system') {
        lines.push(`> **${who('system')}** · ${when(m.ts)}`, ...[...m.text.split('\n'), ...(m.detail ? fenced(m.detail) : [])].map((l) => `> ${l}`), '');
        continue;
      }
      const tags = [m.taskId ? `작업 #${m.taskId}` : '', m.review ? `@${m.review.authorId}의 변경 리뷰` : '', m.askedBy ? `@${m.askedBy}의 질문에 답` : '', m.kind === 'error' ? '오류' : ''].filter(Boolean);
      lines.push(`### ${who(m.author)} · ${when(m.ts)}${tags.length ? ` · ${tags.join(' · ')}` : ''}`, '');
      if (m.question) lines.push(`> 질문: ${m.question.replace(/\n/g, ' ')}`, '');
      if (m.reply) lines.push(`> ${who(m.reply.author)}에게 답장: ${m.reply.text.replace(/\s+/g, ' ')}`, '');
      if (m.plan?.length) lines.push(...m.plan.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`), '');
      lines.push(m.text || (m.reacted ? `${m.reacted.join(' ')} 로 반응했어요` : ''), '');
      if (m.detail) lines.push(...fenced(m.detail), '');
      if (m.job) lines.push(`*나눠 맡긴 일: ${m.job.title}*`, '', ...m.job.parts.map((p) => `- ${p.title} (${who(p.agentId)})${p.result ? `: ${p.result}` : ''}`), '');
      if (m.reactions?.length) lines.push(m.reactions.map((r) => `${r.emoji} ${r.by.map((x) => (x === 'user' ? '나' : nameOf(x))).join(', ')}`).join(' · '), '');
      if (m.attachments?.length) lines.push(...m.attachments.map((a) => `*(첨부 이미지: ${a.name})*`), '');
      if (m.tools?.length) lines.push(`<details><summary>도구 ${m.tools.length}개</summary>`, '', ...m.tools.map((t) => `- ${t.title}${t.status === 'failed' ? ' (실패)' : ''}`), '', '</details>', '');
      if (m.files?.changes?.length) lines.push(`*바뀐 파일: ${m.files.changes.map((c) => `\`${c.path}\``).join(', ')}*`, '');
    }
    const safe = meta.title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '대화';
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    return { name: `${safe} ${stamp}.md`, markdown: lines.join('\n') };
  }

  /**
   * Starts a new conversation from a summary of this one: an agent writes it (one read-only question, which uses that
   * agent's usage), and the new conversation begins with it as a notice every agent reads. The old one stays as is.
   */
  async summarizeToNew(agentId: string, room = this.requireRoom()): Promise<void> {
    const proj = [...this.projects.values()].find((p) => p.rooms.get(room.id) === room)!;
    if (this.summarizing.has(room)) throw new Error('이미 요약하는 중이에요');
    const oldTitle = room.title() || '이전 대화';
    if (!room.transcript(1000).trim()) throw new Error('요약할 대화가 없어요');
    // A message sent meanwhile would not be in the summary.
    this.summarizing.add(room);
    this.tellSessions();
    try {
      for (let most = 120_000; ; most /= 2) {
        try {
          return await this.summarizeWith(room, proj, agentId, oldTitle, room.transcript(most));
        } catch (e: any) {
          // Longer than this model takes in one message (a small one, often a local one): the newest part of it.
          if (!e?.tooLong || most < 10_000) throw e;
        }
      }
    } finally {
      this.summarizing.delete(room);
      this.tellSessions();
    }
  }

  private async summarizeWith(room: Room, proj: OpenProject, agentId: string, oldTitle: string, transcript: string): Promise<void> {
    const summary = await room.oneOff(
      agentId,
      '아래는 지금까지의 대화야. 이 대화를 새 대화에서 이어갈 수 있게 요약해 줘. 다음을 빠짐없이 담아:\n' +
        '1. 목표와 사용자가 정한 방향, 요구 사항\n2. 지금까지 한 일과 바뀐 파일\n3. 내린 결정과 그 이유\n4. 남은 일, 열린 질문, 주의할 점\n' +
        '사실만 쓰고 추측은 추측이라고 밝혀. 마크다운으로, 길어도 60줄 안쪽으로.\n\n[대화]\n' +
        transcript,
    );
    if (!summary.trim()) throw new Error('요약이 비어 있어요');
    // Closed meanwhile, with the project's data written for the last time.
    if (this.projects.get(proj.hash) !== proj) throw new Error('요약하는 사이에 프로젝트를 닫아서 요약을 넣지 못했어요');
    const meta = this.addSession(proj, {
      from: room.id,
      title: `${oldTitle.replace(/( \(이어서\))+$/, '')} (이어서)`.slice(0, 80),
      note: `[이전 대화 요약: ${oldTitle}]\n\n${summary.trim()}`,
    });
    this.tellSessions();
    await this.inTurn(async () => {
      if (this.room === room) return this.switchTo(meta.id);
      // The user has gone to another session meanwhile, and stays there.
      this.warn(`「${oldTitle}」을 이어받은 새 세션을 만들었어요: 「${meta.title}」`);
    });
  }

  /** These agents shorten what they remember of the conversation, which stays as it is. */
  async compact(agentIds: string[], room = this.requireRoom()): Promise<void> {
    if (this.summarizing.has(room)) throw new Error('대화를 요약하는 중이에요. 끝나거나 ■ 중단한 뒤에 다시 시도해 주세요.');
    await room.compact([...new Set(agentIds)]);
  }

  /** Messages of this project's conversations that contain the words, newest conversation first. */
  searchSessions(query: string): { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string }[] {
    const proj = this.project;
    const q = query.trim().toLowerCase();
    if (!proj || !q) return [];
    const out: { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string }[] = [];
    const sessions = [...proj.data.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const meta of sessions) {
      const messages = this.sessionMessages(meta.id);
      if (meta.title.toLowerCase().includes(q) && !messages.some((m) => wordsOf(m).toLowerCase().includes(q))) {
        out.push({ sessionId: meta.id, title: meta.title, messageId: '', author: '', ts: meta.updatedAt, snippet: '' });
      }
      for (const m of messages) {
        const words = wordsOf(m);
        const at = words.toLowerCase().indexOf(q);
        if (at < 0) continue;
        const from = Math.max(0, at - 40);
        const snippet = (from > 0 ? '…' : '') + words.slice(from, at + q.length + 80).replace(/\s+/g, ' ') + (at + q.length + 80 < words.length ? '…' : '');
        out.push({ sessionId: meta.id, title: meta.title, messageId: m.id, author: m.author, ts: m.ts, snippet });
        if (out.length >= 80) return out;
      }
    }
    return out;
  }

  switchSession(id: string): Promise<void> {
    return this.inTurn(async () => {
      const proj = this.project;
      if (!proj) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      if (!proj.data.sessions.some((x) => x.id === id)) throw new Error('없는 대화예요');
      if (proj.data.activeSession === id && this.room) return;
      await this.switchTo(id);
    });
  }

  renameSession(id: string, title: string): void {
    const meta = this.project?.data.sessions.find((x) => x.id === id);
    if (!meta) throw new Error('없는 대화예요');
    const t = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!t) throw new Error('이름이 비어 있어요');
    meta.title = t;
    meta.titled = true;
    this.saveProjectData();
    this.tellSessions();
  }

  deleteSession(id: string): Promise<void> {
    return this.inTurn(() => this.deleteSessionNow(id));
  }

  private async deleteSessionNow(id: string): Promise<void> {
    const proj = this.project;
    if (!proj) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    const idx = proj.data.sessions.findIndex((x) => x.id === id);
    if (idx < 0) throw new Error('없는 대화예요');
    const active = proj.data.activeSession === id;
    const room = proj.rooms.get(id);
    if (room?.isBusy()) throw new Error('이 세션에서 AI가 응답 중이거나 작업이 돌고 있어요. 끝나거나 중단한 뒤에 지울 수 있어요.');
    if (room) {
      await room.jobs.leave();
      if (active) this.room = undefined;
      await this.closeRoom(proj, id);
    }
    proj.data.sessions.splice(idx, 1);
    const old = readJsonFile<{ messages: ChatMessage[] }>(this.sessionFile(id), (d) => !!d && Array.isArray(d.messages)).value?.messages ?? [];
    // Tasks are the project's: those of a job whose card goes now are decided about in the 작업 tab.
    const jobs = new Set(old.flatMap((m) => (m.job ? [m.job.id] : [])));
    if (jobs.size) this.rooms(proj)[0]?.jobs.free(jobs);
    const atts: { id: string }[] = old.flatMap((m) => m.attachments ?? []);
    atts.push(...this.toolImages(this.toolsFile(id)));
    for (const a of atts) {
      if (!ATTACHMENT_RE.test(a.id)) continue;
      try {
        unlinkSync(path.join(this.attachmentsDir(), a.id));
      } catch {
        /* gone */
      }
    }
    for (const f of [this.sessionFile(id), this.toolsFile(id)]) {
      try {
        unlinkSync(f);
      } catch {
        /* never saved */
      }
    }
    this.saveProjectData();
    if (active) {
      const next = [...proj.data.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? this.addSession(proj);
      await this.enter(next.id);
    }
    this.broadcast({ type: 'state', state: this.state() });
  }

  // ---------------------------------------------------------------- instructions

  private projectInstructionsFile(p = this.project): string | undefined {
    return p ? path.join(p.dir, PROJECT_INSTRUCTIONS_FILE) : undefined;
  }

  private projectInstructions(p = this.project): string {
    const file = this.projectInstructionsFile(p);
    if (!file) return '';
    try {
      // A link that came with the project could hand any file of the user's to the agents.
      realInside(p!.dir, file);
      const st = statSync(file);
      const had = this.projectInsCache.get(file);
      if (had?.mtimeMs === st.mtimeMs) return had.text;
      const text = readFileSync(file, 'utf8').slice(0, INSTRUCTIONS_MAX).replace(/^\uFEFF/, '');
      this.projectInsCache.set(file, { mtimeMs: st.mtimeMs, text });
      return text;
    } catch {
      return '';
    }
  }

  /** Everything the user wants this agent to follow, as one block. Re-read each turn so edits reach running sessions. */
  instructionsFor(profile: AgentProfile, project = this.project): string {
    const parts: string[] = [];
    const g = this.config.instructions?.trim();
    if (g) parts.push(`## 전체 지침\n${g}`);
    const pj = this.projectInstructions(project).trim();
    if (pj) parts.push(`## 프로젝트 지침 (${PROJECT_INSTRUCTIONS_FILE})\n${pj}`);
    for (const extra of this.extraInstructions(project)) parts.push(extra);
    const own = profile.instructions?.trim();
    if (own) parts.push(`## 너(@${profile.id})에게만 주는 지침\n${own}`);
    if (!parts.length) return '';
    return `[사용자 지침] 아래 규칙을 따라. 단 역할 제한(자문은 수정 금지 등)이 먼저야.\n${parts.join('\n\n')}\n[지침 끝]`;
  }

  private extraInstructions(project?: OpenProject): string[] {
    return (project?.plugins ?? this.globalPlugins).filter((p) => p.enabled && p.instructions).map((p) => `## 플러그인 지침 (${p.manifest?.name || p.manifest?.id})\n${p.instructions}`);
  }

  getInstructions() {
    const file = this.projectInstructionsFile();
    return {
      global: this.config.instructions ?? '',
      project: this.projectInstructions(),
      projectFile: file,
      projectExists: !!file && existsSync(file),
      plugins: this.plugins.filter((p) => p.enabled && p.instructions).map((p) => ({ plugin: p.manifest?.name || p.key, text: p.instructions })),
    };
  }

  // ---------------------------------------------------------------- plugins

  /** Those of the open project, or the global ones. */
  get plugins(): LoadedPlugin[] {
    return this.project?.plugins ?? this.globalPlugins;
  }

  private pluginsFor(p?: { dir: string; hash: string }): LoadedPlugin[] {
    try {
      return loadPlugins({ globalDir: this.pluginDir, projectDir: p?.dir, projectHash: p?.hash, enabledMap: this.config.plugins ?? {}, approvals: this.config.pluginApprovals });
    } catch {
      return [];
    }
  }

  reloadPlugins(): void {
    this.globalPlugins = this.pluginsFor();
    for (const p of this.projects.values()) p.plugins = this.pluginsFor(p);
  }

  /** The agents of every open session start afresh, for tools that changed. False: some are at work, and go on with those they have. */
  private async restartAgents(of?: OpenProject): Promise<boolean | null> {
    const rooms = this.rooms(of);
    if (!rooms.length) return null;
    const done = await Promise.all(rooms.map((r) => r.restartAgents()));
    return done.every(Boolean);
  }

  refreshPlugins(): void {
    this.reloadPlugins();
    this.broadcast({ type: 'state', state: this.state() });
  }

  /**
   * A project plugin's files can change while the project is open (a pull, a branch switch): looked at again before an
   * agent session starts its MCP servers, so what runs is what the user turned on. A change turns the plugin off.
   */
  private recheckProjectPlugins(project: OpenProject): void {
    const approvals = this.config.pluginApprovals ?? {};
    if (project.plugins.some((p) => p.scope === 'project' && p.enabled && pluginFingerprint(p.dir, project.dir) !== approvals[p.key])) this.refreshPlugins();
  }

  private findPlugin(key: string): LoadedPlugin {
    const p = this.plugins.find((x) => x.key === key);
    if (!p) throw new Error('없는 플러그인이에요');
    return p;
  }

  /** Returns whether agent sessions were restarted to pick up MCP server changes (null: nothing to restart). */
  async togglePlugin(key: string, enabled: boolean): Promise<{ restarted: boolean | null }> {
    const p = this.findPlugin(key);
    if (enabled && !p.manifest) throw new Error(`이 플러그인은 켤 수 없어요: ${p.error}`);
    if (enabled && p.scope === 'project' && !p.fingerprint) throw new Error('플러그인 폴더에 파일이 너무 많아서(2만 개 넘음) 바뀐 곳을 확인할 수 없어요. 그래서 켜지 않아요.');
    this.config.plugins = { ...(this.config.plugins ?? {}), [key]: enabled };
    // A project plugin is on for these files only: ones changed later (a pull, a branch switch) ask again.
    if (p.scope === 'project') {
      const approvals = { ...(this.config.pluginApprovals ?? {}) };
      if (enabled && p.fingerprint) approvals[key] = p.fingerprint;
      else delete approvals[key];
      this.config.pluginApprovals = approvals;
    }
    this.saveConfig();
    this.reloadPlugins();
    let restarted: boolean | null = null;
    if (p.manifest?.mcpServers?.length) restarted = await this.restartAgents(p.scope === 'project' ? this.project : undefined);
    this.broadcast({ type: 'state', state: this.state() });
    return { restarted };
  }

  async installPlugin(src: string, overwrite: boolean): Promise<{ id: string }> {
    const from = path.resolve(src);
    let m: any;
    try {
      m = JSON.parse(readFileSync(path.join(from, MANIFEST), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error(`이 폴더에 ${MANIFEST}이 없거나 읽을 수 없어요`);
    }
    const id = String(m?.id ?? '');
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) throw new Error('매니페스트의 id가 잘못됐어요 (영어 소문자, 숫자, -, _)');
    const to = path.join(this.pluginDir, id);
    // Copying a folder that holds the plugin folder would copy into itself (another drive is never such a folder).
    if (path.relative(from, to) === '' || within(from, this.pluginDir)) throw new Error('앱의 플러그인 폴더가 들어 있는 폴더는 설치할 수 없어요');
    const had = existsSync(to);
    if (had && !overwrite) {
      const e: any = new Error(`"${id}" 플러그인이 이미 있어요`);
      e.code = 'EXISTS';
      throw e;
    }
    // Copied beside it first: a file that can't be read must not cost the user the one that works.
    const beside = path.join(this.dataDir, `plugin-${id}-${randomUUID().slice(0, 8)}`);
    const old = `${beside}-old`;
    try {
      await fsp.cp(from, beside, { recursive: true, filter: (s) => path.basename(s) !== '.git' && path.basename(s) !== 'node_modules' });
      if (had) await fsp.rename(to, old);
      await fsp.rename(beside, to).catch(async (e) => {
        if (had) await fsp.rename(old, to);
        throw e;
      });
    } catch (e: any) {
      await fsp.rm(beside, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`플러그인을 설치하지 못했어요. ${had ? '전에 있던 플러그인은 그대로예요. ' : ''}플러그인 폴더의 파일을 쓰는 프로그램이 있으면 닫고 다시 해 주세요: ${e?.message ?? e}`);
    }
    if (had) await fsp.rm(old, { recursive: true, force: true }).catch(() => undefined);
    this.reloadPlugins();
    // A new global plugin is on at once; give running agents its MCP servers.
    if (this.plugins.find((x) => x.key === `global:${id}`)?.manifest?.mcpServers?.length) await this.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
    return { id };
  }

  async removePlugin(key: string): Promise<void> {
    const p = this.findPlugin(key);
    if (p.scope !== 'global') throw new Error('프로젝트 플러그인은 프로젝트 폴더의 .ai-de/plugins 에서 지워 주세요. 여기서는 끌 수만 있어요.');
    await this.recycle(p.dir);
    if (this.config.plugins) delete this.config.plugins[key];
    if (this.config.pluginApprovals) delete this.config.pluginApprovals[key];
    this.saveConfig();
    this.reloadPlugins();
    if (p.enabled && p.manifest?.mcpServers?.length) await this.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
  }

  /** The browser-check plugin (Playwright's MCP server), made in the global plugin folder. */
  async createBrowserPlugin(): Promise<{ dir: string; restarted: boolean | null }> {
    const dir = path.join(this.pluginDir, BROWSER_MANIFEST.id);
    if (existsSync(dir)) throw new Error('브라우저 검증 플러그인이 이미 있어요');
    mkdirSync(path.join(dir, 'output'), { recursive: true });
    writeFileSync(path.join(dir, MANIFEST), JSON.stringify(BROWSER_MANIFEST, null, 2), 'utf8');
    this.reloadPlugins();
    // Agents get MCP servers when their session starts: idle ones start again now.
    const restarted = await this.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
    return { dir, restarted };
  }

  createExamplePlugin(): { dir: string } {
    const dir = path.join(this.pluginDir, EXAMPLE_MANIFEST.id);
    if (existsSync(dir)) throw new Error('example 플러그인이 이미 있어요');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, MANIFEST), JSON.stringify(EXAMPLE_MANIFEST, null, 2), 'utf8');
    this.refreshPlugins();
    return { dir };
  }

  openPluginDir(scope: 'global' | 'project'): Promise<void> {
    let dir = this.pluginDir;
    if (scope === 'project') {
      if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      dir = path.join(this.project.dir, '.ai-de', 'plugins');
      mkdirSync(dir, { recursive: true });
    }
    return startApart(programPath('explorer.exe'), [dir]);
  }

  /** Posts a user message, expanding a plugin command like "/review src" first. */
  retry(id: string, room = this.requireRoom()): void {
    if (this.summarizing.has(room)) throw new Error('대화를 요약하는 중이에요. 끝나거나 ■ 중단한 뒤에 다시 시도해 주세요.');
    room.retry(id);
  }

  post(text: string, ids: string[] = [], replyTo?: string, room = this.requireRoom()): void {
    if (this.summarizing.has(room)) throw new Error('대화를 요약하는 중이에요. 끝나거나 ■ 중단한 뒤에 보내 주세요.');
    if (ids.length > MAX_ATTACHMENTS) throw new Error(`이미지는 한 번에 ${MAX_ATTACHMENTS}장까지 보낼 수 있어요. 몇 장을 빼고 다시 보내 주세요.`);
    const atts: Attachment[] = [];
    for (const raw of ids) {
      const a = raw && typeof raw === 'object' ? (raw as any) : { id: raw };
      const id = String(a.id ?? '');
      const f = this.attachmentFile(id);
      if (!f) throw new Error('첨부한 이미지를 찾지 못했어요. 다시 첨부해 주세요.');
      atts.push({ id, name: String(a.name ?? id).slice(0, 120), mime: f.mime, size: statSync(f.file).size });
    }
    const ex = expandCommand(text, this.plugins, room.projectDir);
    room.postUser(ex ? `[/${ex.command}] ${ex.text}` : text, atts, replyTo);
  }

  /** `base`: the project's text as the window had it, to tell when someone else has changed the file since. */
  saveInstructions(patch: { global?: string; project?: string; base?: string }): void {
    const file = this.projectInstructionsFile();
    if (typeof patch.project === 'string') {
      if (!file) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      realInside(this.project!.dir, file, `${PROJECT_INSTRUCTIONS_FILE}가 프로젝트 밖을 가리키는 링크라서 여기서 저장하지 않아요`);
      if (existsSync(file) && statSync(file).size > INSTRUCTIONS_MAX) throw new Error(`${PROJECT_INSTRUCTIONS_FILE}가 100KB를 넘어서 여기서 저장할 수 없어요. 편집기에서 고쳐 주세요.`);
      const now = this.projectInstructions();
      if (typeof patch.base === 'string' && now !== patch.base && now !== patch.project)
        throw new Error(`이 창을 연 뒤에 ${PROJECT_INSTRUCTIONS_FILE}가 바뀌었어요(AI나 다른 편집기). 저장하지 않았어요. 한 번 더 저장하면 여기 글로 바꿔요.`);
    }
    if (typeof patch.global === 'string') {
      this.config.instructions = patch.global;
      this.saveConfig();
    }
    // Don't create an empty file in the user's project.
    if (typeof patch.project === 'string' && (patch.project.trim() || existsSync(file!))) writeFileSync(file!, patch.project, 'utf8');
    this.broadcast({ type: 'state', state: this.state() });
  }

  /** The session a request is for: the one its window showed, which may have left the window since and goes on. */
  roomOf(id?: string): Room {
    if (!id) return this.requireRoom();
    const room = this.rooms().find((r) => r.id === id);
    if (!room) throw new Error('그 세션은 닫혔어요. 다시 연 뒤에 해 주세요.');
    return room;
  }

  requireRoom(): Room {
    if (!this.room) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    return this.room;
  }

  /** The in-app folder picker: a folder's subfolders and the places to start from. */
  folders(dir?: string): Promise<FolderListing> {
    return listFolders(dir, this.config.recentProjects);
  }

  // ---------------------------------------------------------------- agents & settings

  /** `key`: an API key typed with them. It is saved first: a new address must never be used with the old key. */
  async saveProfiles(profiles: AgentProfile[], key?: { name: string; value: string }): Promise<void> {
    const ids = new Set<string>();
    for (const p of profiles) {
      if (!ID_RE.test(p.id)) throw new Error(`호출 이름 "${p.id}"은 영어 소문자, 숫자, -, _ 로만 32자 이내여야 해요`);
      if (p.id === 'user' || p.id === 'system' || p.id === 'all') throw new Error(`"${p.id}"는 예약된 이름이에요`);
      if (ids.has(p.id)) throw new Error(`호출 이름 "${p.id}"이 중복이에요`);
      ids.add(p.id);
      if (p.driver === 'acp' && !p.command?.trim()) throw new Error(`${p.name}: 실행 명령이 비어 있어요`);
    }
    const check = () => this.rooms().forEach((r) => r.checkProfiles(profiles));
    check();
    const was = { profiles: this.config.profiles, key: key && this.secrets.saved(key.name) };
    if (key) {
      let refused: unknown;
      // Locking the key takes a moment, and a turn may start meanwhile: with the new key it would go to the old address.
      const ok = () => {
        try {
          check();
        } catch (e) {
          throw (refused = e);
        }
      };
      await this.secrets.set(key.name, key.value, ok).catch((e: any) => {
        throw refused ?? new Error(`API 키를 저장하지 못해서 AI 설정도 바꾸지 않았어요: ${e?.message ?? e}`);
      });
    }
    try {
      check();
      this.config.profiles = profiles;
      this.saveConfig();
    } catch (e) {
      this.config.profiles = was.profiles;
      if (key) this.secrets.restore(key.name, was.key!);
      throw e;
    }
    await Promise.all(this.rooms().map((r) => r.updateProfiles(profiles)));
    this.broadcast({ type: 'state', state: this.state() });
  }

  private registry?: { at: number; src: string; list: RegistryEntry[] };

  /** The ACP registry's agents (fetched at most every 10 minutes). AI_DE_ACP_REGISTRY may name a local file instead. */
  async acpRegistry(force = false): Promise<RegistryEntry[]> {
    const src = process.env.AI_DE_ACP_REGISTRY || REGISTRY_URL;
    if (!force && this.registry && this.registry.src === src && Date.now() - this.registry.at < 600000) return this.registry.list;
    let body: string;
    if (/^https:\/\//.test(src)) {
      let r: Response;
      try {
        r = await fetch(src, { signal: AbortSignal.timeout(20000) });
      } catch (e: any) {
        throw new Error(`ACP 레지스트리를 받지 못했어요: ${e?.message ?? e}`);
      }
      if (!r.ok) throw new Error(`ACP 레지스트리를 받지 못했어요 (HTTP ${r.status})`);
      body = await r.text();
    } else body = readFileSync(src, 'utf8');
    if (body.length > 5_000_000) throw new Error('ACP 레지스트리가 너무 커요');
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error('ACP 레지스트리를 읽지 못했어요 (JSON이 아니에요)');
    }
    const list = parseRegistry(json);
    this.registry = { at: Date.now(), src, list };
    return list;
  }

  /**
   * Picks an agent's model (empty: the agent's default) and how hard it thinks (left out: as it was). A running session
   * switches when the agent allows it. The second one of an AI has its own, in the session it is in.
   */
  async setModel(id: string, model: string, effort?: string, session?: string): Promise<void> {
    const room = this.rooms().find((r) => r.id === session);
    if (room?.isTwin(id)) return room.setTwin(id, model, effort);
    const profiles = this.config.profiles.map((p) => (p.id === id ? { ...p, model: model.trim() || undefined, ...(effort === undefined ? {} : { effort: effort || undefined }) } : p));
    const p = profiles.find((x) => x.id === id);
    if (!p) throw new Error('없는 AI예요');
    if (p.driver === 'api' && !p.model) throw new Error('API로 연결한 AI는 모델을 골라야 해요');
    await this.saveProfiles(profiles);
  }

  private checks = new Map<string, (e: Error) => void>();
  /** Agents started only to look at them or to log them in: they are in no room that would end them. */
  private trials = new Set<AcpDriver>();

  private async trial<T>(profile: AgentProfile, use: (d: AcpDriver) => Promise<T>, log: (line: string) => void = () => undefined): Promise<T> {
    const driver = new AcpDriver(profile, this.checkDir(), log);
    this.trials.add(driver);
    try {
      return await use(driver);
    } finally {
      await driver.dispose();
      this.trials.delete(driver);
    }
  }
  /** The sessions a summary is being written of, for a new one (see summarizeToNew). */
  private summarizing = new Set<Room>();

  /** Looks again at which agent programs are on this PC: the user may have installed or updated one outside the app. */
  async lookTools(): Promise<void> {
    this.broadcast({ type: 'tools', tools: await this.tools.look() });
  }

  /** The login command of an agent program that has one of its own (Grok Build, Kimi Code). */
  private ownLogin(profile: AgentProfile): { name: string; args: string[] } | undefined {
    const t = Object.hasOwn(TOOL_COMMANDS, profile.command ?? '') ? TOOLS[TOOL_COMMANDS[profile.command!].id] : undefined;
    return t?.login && { name: t.name, args: t.login };
  }

  /** How an ACP agent can log in, as it lists it at initialize; no session, no prompt. */
  async agentLoginInfo(raw: any): Promise<{ agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string }> {
    const profile = this.acpProfile(raw);
    const own = this.ownLogin(profile);
    if (own) {
      resolveCommand(profile.command!); // says so when it isn't installed
      return { agent: own.name, methods: [{ id: 'own-login', name: `${own.name} 로그인`, description: '', kind: 'terminal' }] };
    }
    return this.trial(profile, (d) => withTimeout(d.loginInfo(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`));
  }

  /**
   * Logs an ACP agent in with one of the methods it listed. A terminal method runs its command in a terminal of this
   * project (the agent's own login asks and answers there); any other is the agent's authenticate, which may open the
   * browser and waits until the login ends. The app never sees a password or token. Only a terminal login needs an
   * open project (its terminal opens there). `loginId` lets cancelCheck stop it.
   */
  async agentLogin(raw: any, methodId: string, loginId = ''): Promise<{ terminal?: string; notYet?: string }> {
    const profile = this.acpProfile(raw);
    const own = methodId === 'own-login' ? this.ownLogin(profile) : undefined;
    if (own) {
      const room = this.requireRoom();
      const c = resolveCommand(profile.command!, own.args);
      const t = await this.ptys.open(room.projectDir, 'powershell', 100, 28, { label: `${profile.name} 로그인`, command: psCall(c.file, c.args), env: profile.env });
      return { terminal: t.id };
    }
    return this.trial(profile, (d) => this.loginWith(d, profile, methodId, loginId));
  }

  private async loginWith(driver: AcpDriver, profile: AgentProfile, methodId: string, loginId: string): Promise<{ terminal?: string; notYet?: string }> {
    // Stopped: the agent goes, and what was waiting for it ends.
    if (loginId) this.checks.set(loginId, () => void driver.dispose());
    try {
      const info = await withTimeout(driver.loginInfo(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`);
      const m = info.methods.find((x) => x.id === methodId);
      if (!m) throw new Error(`${profile.name}이(가) 알려 준 로그인 방법에 ${methodId}이(가) 없어요`);
      if (m.kind === 'terminal') {
        const room = this.requireRoom();
        const c = driver.terminalLogin(methodId);
        const t = await this.ptys.open(room.projectDir, 'powershell', 100, 28, { label: `${profile.name} 로그인`, command: psCall(c.file, c.args), env: c.env });
        return { terminal: t.id };
      }
      // A Google login in the browser takes a minute or two; past 4 minutes it is given up (the window says so).
      await driver.authenticate(methodId, 4 * 60000);
      // An agent may only record the choice (Gemini CLI's API key method does, with no key yet): a session says
      // whether the login really works. No prompt goes out.
      try {
        await withTimeout(driver.start(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 세션을 열지 못했어요`);
      } catch (e: any) {
        return { notYet: String(e?.message ?? e) };
      }
      return {};
    } finally {
      if (loginId) this.checks.delete(loginId);
    }
  }

  private acpProfile(raw: any): AgentProfile {
    if (!raw || typeof raw !== 'object' || raw.driver !== 'acp') throw new Error('CLI(ACP)로 연결하는 AI만 이렇게 로그인해요');
    return raw as AgentProfile;
  }

  private checkDir(): string {
    const dir = path.join(os.tmpdir(), 'ai-de-check');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Checks that an agent can start, from the editor's (maybe unsaved) settings: an ACP agent is started in a scratch
   * folder up to its session (no prompt, so no usage) and stopped; an API agent's model list is read.
   */
  async checkAgent(raw: any, apiKey: string, checkId: string): Promise<{ agent: string; models: { id: string; name: string }[]; currentModel?: string; modes: string[]; images: boolean; modelFound?: boolean; ms: number }> {
    if (!raw || typeof raw !== 'object' || (raw.driver !== 'acp' && raw.driver !== 'api')) throw new Error('AI 설정이 이상해요');
    const profile = raw as AgentProfile;
    const started = Date.now();
    let fail: (e: Error) => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => (fail = reject));
    stopped.catch(() => undefined);
    if (checkId) this.checks.set(checkId, fail);
    const limit = setTimeout(() => fail(new Error(`${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`)), CHECK_LIMIT_MS);
    const want = profile.model?.trim();
    try {
      if (profile.driver === 'api') {
        const ac = new AbortController();
        stopped.catch(() => ac.abort());
        const ref = profile.apiKeyRef?.trim();
        this.log?.learn(apiKey);
        // The key typed in belongs to a named key only: a connection without one, or with one from the environment, never gets it.
        const key = !ref ? undefined : ref.startsWith('env:') ? process.env[ref.slice(4)] : apiKey || (await this.secrets.get(ref));
        const ids = await Promise.race([listApiModels(profile, key, ac.signal), stopped]);
        const models = ids.map((id) => ({ id, name: id }));
        this.rememberModels(profile.id, models);
        return { agent: profile.apiFormat === 'anthropic' ? 'Anthropic API' : 'OpenAI 호환 API', models, modes: [], images: profile.sendImages ?? profile.apiFormat === 'anthropic', modelFound: want ? ids.includes(want) : undefined, ms: Date.now() - started };
      }
      const lines: string[] = [];
      const look = async (driver: AcpDriver) => {
        await Promise.race([driver.start(), stopped]);
        const info = driver.describe();
        this.rememberModels(profile.id, info.models);
        return { ...info, modelFound: want && info.models.length ? modelChoices(profile, info.models).some((c) => c.id === want || Object.values(c.at ?? {}).includes(want)) : undefined, ms: Date.now() - started };
      };
      return await this.trial(profile, look, (l) => lines.push(l.slice(0, 500))).catch((e: any) => {
        const tail = lines.filter((l) => !/^연결됨/.test(l)).slice(-6);
        const told = toldError(e);
        throw shortError(told.text, [told.detail, tail.length ? `최근 로그:\n${tail.join('\n')}` : ''].filter(Boolean).join('\n\n'));
      });
    } finally {
      clearTimeout(limit);
      if (checkId) this.checks.delete(checkId);
    }
  }

  cancelCheck(checkId: string): void {
    this.checks.get(checkId)?.(new Error('확인을 멈췄어요'));
  }

  /** Keeps an agent's model list for the picker. How hard a model can think is told only while it is in use: what was told before stays. */
  rememberModels(id: string, models: ModelEntry[]): void {
    if (!id || !models.length) return;
    const prev = this.config.modelLists?.[id];
    const next = models.slice(0, 300).map((m) => {
      const efforts = m.efforts ?? prev?.find((x) => x.id === m.id)?.efforts;
      return { id: m.id, name: m.name, ...(efforts ? { efforts } : {}) };
    });
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.config.modelLists = { ...(this.config.modelLists ?? {}), [id]: next };
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  updateSettings(patch: Partial<RoomSettings>, room = this.requireRoom()): RoomSettings {
    // Members come and go through setMembers and addTwin, which also see to their processes.
    const { memberIds: _, twins: _twins, ...rest } = patch;
    return room.updateSettings(rest);
  }

  /** Who takes part in the open conversation. One that was disconnected before is connected again, as it was. */
  async setMembers(ids: string[], connect = ids, room = this.requireRoom()): Promise<void> {
    if (this.config.profiles.some((p) => !p.enabled && connect.includes(p.id))) {
      await this.saveProfiles(this.config.profiles.map((p) => (connect.includes(p.id) ? { ...p, enabled: true } : p)));
    }
    await room.setMembers(ids);
  }

  /** One agent joins or leaves: by itself, so that two quick clicks don't undo each other. */
  async setMember(id: string, on: boolean, room = this.requireRoom()): Promise<void> {
    if (!this.config.profiles.some((p) => p.id === id) && !room.isTwin(id)) throw new Error('없는 AI예요');
    const now = room.snapshot().settings.memberIds.filter((x) => x !== id);
    // One the user has disconnected may still be on the list: only the one that joins is connected.
    await this.setMembers(on ? [...now, id] : now, on ? [id] : [], room);
  }

  /** What a problem report says about the settings and the open project: kinds and counts, no names or texts. */
  reportFacts() {
    const room = this.room?.snapshot();
    const tasks: Record<string, number> = {};
    for (const t of room?.tasks ?? []) tasks[t.status] = (tasks[t.status] ?? 0) + 1;
    return { profiles: this.config.profiles, settings: room?.settings, tasks, projects: [...new Set([...[...this.projects.values()].map((p) => p.dir), ...(this.config.recentProjects ?? [])])] };
  }

  private pushLog(agentId: string, line: string): void {
    const arr = this.logs.get(agentId) ?? [];
    arr.push(`${new Date().toLocaleTimeString()} ${line}`);
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    this.logs.set(agentId, arr);
  }

  agentLogs(agentId: string): string[] {
    return this.logs.get(agentId) ?? [];
  }

  // ---------------------------------------------------------------- files & git

  /** Who does something with a task: the session it is at work for, or else the one in the window, where it is then told. */
  taskRoom(id: string, room = this.requireRoom()): Room {
    const t = room.taskInfo(id);
    const going = t.status === 'running' || t.status === 'queued' || !!t.stage;
    return (going && t.session && this.project?.rooms.get(t.session)) || room;
  }

  /** A task whose folder is there to look into. */
  private taskFolder(id: string): TaskInfo {
    const t = this.requireRoom().taskInfo(id);
    if (t.status === 'queued' || t.status === 'merged' || t.status === 'discarded' || !existsSync(t.worktree)) throw new Error(`작업 #${t.id}의 작업 폴더가 없어요`);
    // A terminal opened now would hold the folder the discard is removing.
    if (t.discarding) throw new Error(`작업 #${t.id}을 폐기하는 중이에요`);
    return t;
  }

  /** A path inside a task's folder; a link inside it must not lead out either. */
  private taskPath(id: string, rel: string | undefined): { abs: string; root: string } {
    const root = this.taskFolder(id).worktree;
    const abs = path.resolve(root, rel || '.');
    if (leaves(path.relative(root, abs))) throw new Error('작업 폴더 밖 경로예요');
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new Error(`없어요: ${rel}`);
    }
    if (leaves(path.relative(realpathSync(root), real))) throw new Error('작업 폴더 밖을 가리키는 링크예요');
    return { abs, root };
  }

  async taskList(id: string, rel: string): Promise<{ name: string; rel: string; dir: boolean }[]> {
    const { abs, root } = this.taskPath(id, rel);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    return entries
      .filter((e) => e.name !== '.git')
      .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(root, path.join(abs, e.name)).replace(/\\/g, '/') }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async taskRead(id: string, rel: string) {
    return this.readAt(this.taskPath(id, rel).abs);
  }

  taskReveal(id: string, rel: string): Promise<void> {
    const { abs, root } = this.taskPath(id, rel);
    if (abs === root) return startApart(programPath('explorer.exe'), [abs]);
    return startApart(programPath('explorer.exe'), [`/select,"${abs}"`], { windowsVerbatimArguments: true });
  }

  private projectPath(rel: string | undefined, root = this.requireRoom().projectDir): string {
    const abs = path.resolve(root, rel || '.');
    const r = path.relative(root, abs);
    if (leaves(r)) throw new Error('프로젝트 밖 경로예요');
    // On disk too: a link or junction in the project must not open, change or delete files elsewhere.
    realInside(root, abs);
    return abs;
  }

  /**
   * The project's files for quick open: git's list (tracked and untracked, ignored ones left out) in a repository,
   * otherwise a walk that skips the usual build and package folders.
   */
  async listFiles(LIMIT = 20_000, signal?: AbortSignal): Promise<{ files: string[]; capped: boolean }> {
    const room = this.requireRoom();
    const r = await G.git(room.projectDir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 30000, undefined, signal);
    if (r.code === 0) {
      const files = [...new Set(r.stdout.split('\0').filter(Boolean))];
      return { files: files.slice(0, LIMIT), capped: files.length > LIMIT };
    }
    const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', 'target', '.venv', 'venv', '__pycache__', '.cache', 'Library', 'Temp', 'obj', 'bin']);
    const files: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (files.length >= LIMIT || signal?.aborted) return;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (files.length >= LIMIT) return;
        const r2 = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!SKIP.has(e.name)) await walk(path.join(dir, e.name), r2);
        } else if (e.isFile()) files.push(r2);
      }
    };
    await walk(room.projectDir, '');
    return { files, capped: files.length >= LIMIT };
  }

  private finding = new Map<string, AbortController>();
  /**
   * Finds a text in the files quick open lists, and in more of them: there the first few are enough to pick from. `who` is the box it was typed in: its next search calls this one off,
   * which then answers null. An empty one only does that, when the box is emptied or closed.
   */
  async searchFiles(query: string, who: string): Promise<FoundText | null> {
    const { projectDir } = this.requireRoom();
    this.finding.get(who)?.abort();
    if (!query.trim()) return { files: [], count: 0, big: 0 };
    const mine = new AbortController();
    this.finding.set(who, mine);
    try {
      const { files, capped } = await this.listFiles(200_000, mine.signal);
      // Unity has a .meta for every file: last, so that they don't take the time from the rest.
      const last = (f: string) => Number(f.endsWith('.meta'));
      files.sort((a, b) => last(a) - last(b) || (a < b ? -1 : 1));
      const r = await findText(projectDir, files, query.slice(0, MAX_FIND), mine.signal);
      if (!r) return null;
      return capped && !r.cut ? { ...r, cut: 'files' } : r;
    } finally {
      if (this.finding.get(who) === mine) this.finding.delete(who);
    }
  }

  async listDir(rel: string): Promise<{ name: string; rel: string; dir: boolean }[]> {
    const abs = this.projectPath(rel);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const room = this.requireRoom();
    return entries
      .filter((e) => e.name !== '.git')
      .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(room.projectDir, path.join(abs, e.name)).replace(/\\/g, '/') }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async readFile(rel: string) {
    return this.readAt(this.projectPath(rel));
  }

  private async readAt(abs: string): Promise<{
    text: string;
    truncated: boolean;
    binary: boolean;
    /** Not valid UTF-8 (CP949 and the like): shown read-only, decoded as CP949, since saving would replace its bytes. */
    legacy: boolean;
    size: number;
    mtimeMs: number;
    eol: 'crlf' | 'lf';
    bom: boolean;
  }> {
    const st = await fsp.stat(abs);
    const fh = await fsp.open(abs, 'r');
    try {
      const len = Math.min(st.size, READ_LIMIT);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      const truncated = st.size > len;
      const binary = buf.subarray(0, 8000).includes(0);
      const bom = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      const body = buf.subarray(bom ? 3 : 0);
      // A cut file may end inside a character, of at most four bytes.
      const legacy = !binary && ![0, 1, 2, 3].slice(0, truncated ? 4 : 1).some((n) => isUtf8(body.subarray(0, body.length - n)));
      const text = binary ? '' : legacy ? decodeCp949(body) : body.toString('utf8');
      // Editors work in LF; remember the file's line ending so saving doesn't rewrite every line.
      const crlf = (text.match(/\r\n/g) ?? []).length;
      const lf = (text.match(/\n/g) ?? []).length - crlf;
      return { text, truncated, binary, legacy, size: st.size, mtimeMs: st.mtimeMs, eol: crlf > lf ? 'crlf' : 'lf', bom };
    } finally {
      await fh.close();
    }
  }

  /** A project path the user may change: not the project root, nothing inside .git. */
  private editablePath(root: string, rel: string): string {
    const abs = this.projectPath(rel, root);
    const r = path.relative(root, abs);
    if (!r) throw new Error('프로젝트 폴더 자체는 바꿀 수 없어요');
    // By its real name too: GIT~1 (the 8.3 name), ".git." and ".git::$INDEX_ALLOCATION" all open .git.
    const realRel = path.relative(realInside(root, root), realInside(root, abs));
    if ([...r.split(/[\\/]/), ...realRel.split(/[\\/]/)].some(isGitName)) throw new Error('.git 폴더 안은 바꿀 수 없어요');
    return abs;
  }

  async writeFile(
    rel: string,
    text: string,
    opts: { baseMtime?: number; eol?: 'crlf' | 'lf'; bom?: boolean },
  ): Promise<{ mtimeMs: number; size: number }> {
    return this.changeFiles((root) => this.writeFileNow(root, rel, text, opts));
  }

  /** One at a time, and not while files are being put back. `root`: the project open now; another may be once its turn comes. */
  changeFiles<T>(fn: (root: string) => Promise<T>): Promise<T> {
    const { folder, projectDir } = this.requireRoom();
    return folder.changeFiles(() => fn(projectDir));
  }

  private async writeFileNow(root: string, rel: string, text: string, opts: { baseMtime?: number; eol?: 'crlf' | 'lf'; bom?: boolean }): Promise<{ mtimeMs: number; size: number }> {
    const abs = this.editablePath(root, rel);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) throw new Error('파일이 없어요. 다른 곳에서 지웠거나 이름이 바뀌었을 수 있어요.');
    if (!st.isFile()) throw new Error('파일이 아니에요');
    if (st.size > READ_LIMIT) throw new Error('200KB가 넘는 파일은 앱에서 저장할 수 없어요. VS Code로 열어 주세요.');
    if (typeof opts.baseMtime === 'number' && Math.abs(st.mtimeMs - opts.baseMtime) > 1) {
      const e: any = new Error('열어 둔 뒤에 디스크의 파일이 바뀌었어요 (AI가 고쳤을 수 있어요).');
      e.code = 'CONFLICT';
      throw e;
    }
    const old = await fsp.readFile(abs);
    if (old.subarray(0, 8000).includes(0)) throw new Error('바이너리 파일은 저장할 수 없어요');
    const oldBom = old.length >= 3 && old[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf;
    // Saving writes UTF-8: a CP949 file would have every Korean character replaced.
    if (!isUtf8(old.subarray(oldBom ? 3 : 0))) throw new Error('UTF-8이 아닌 파일(CP949 등)이라 앱에서 저장하면 글자가 깨져요. VS Code로 열어 주세요.');
    let out = text.replace(/\r\n/g, '\n');
    if (opts.eol === 'crlf') out = out.replace(/\n/g, '\r\n');
    try {
      await fsp.writeFile(abs, (opts.bom ? '\uFEFF' : '') + out, 'utf8');
    } catch (e: any) {
      // Cut short already when the disk turned out to be full: what was there goes back in, where it had room before.
      const whole = await fsp.writeFile(abs, old).then(() => true, () => false);
      throw shortError(`저장하지 못했어요. ${whole ? '파일은 그대로 있어요.' : '파일이 일부만 남았을 수 있으니, 여기 글을 다른 곳에 저장해 주세요.'}`, String(e?.message ?? e));
    }
    const after = await fsp.stat(abs);
    return { mtimeMs: after.mtimeMs, size: after.size };
  }

  async createEntry(root: string, rel: string, dir: boolean): Promise<{ rel: string }> {
    const abs = this.editablePath(root, rel);
    if (existsSync(abs)) throw new Error('같은 이름이 이미 있어요');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    if (dir) await fsp.mkdir(abs);
    else await fsp.writeFile(abs, '', { flag: 'wx' });
    return { rel: path.relative(root, abs).replace(/\\/g, '/') };
  }

  async renameEntry(root: string, from: string, to: string): Promise<{ rel: string }> {
    const src = this.editablePath(root, from);
    const dst = this.editablePath(root, to);
    if (!existsSync(src)) throw new Error('원래 파일이 없어요');
    // Windows paths are case-insensitive: allow a case-only rename of the same entry.
    if (existsSync(dst) && src.toLowerCase() !== dst.toLowerCase()) throw new Error('같은 이름이 이미 있어요');
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rename(src, dst);
    return { rel: path.relative(root, dst).replace(/\\/g, '/') };
  }

  /** Moves a file or folder to the Recycle Bin, so a mistaken delete can be undone from Windows. */
  async deleteEntry(root: string, rel: string): Promise<void> {
    const abs = this.editablePath(root, rel);
    if (!existsSync(abs)) throw new Error('이미 없어요');
    await this.recycle(abs);
  }

  private async recycle(abs: string): Promise<void> {
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) throw new Error('이미 없어요');
    const fn = st.isDirectory() ? 'DeleteDirectory' : 'DeleteFile';
    const script =
      'Add-Type -AssemblyName Microsoft.VisualBasic; ' +
      '$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AI_DE_DEL)); ' +
      // USB sticks and network folders have no bin: there "send to the bin" deletes for good, without a word.
      "$kind = ''; try { $kind = ([IO.DriveInfo][IO.Path]::GetPathRoot($p)).DriveType } catch {}; if ($kind -ne 'Fixed') { exit 3 }; " +
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${fn}($p, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        // The functions used here don't take the long form of a path (\\?\C:\x), which Node also knows it by.
        env: { ...process.env, AI_DE_DEL: Buffer.from(abs.replace(/^\\\\\?\\(?=[a-z]:\\)/i, ''), 'utf8').toString('base64') },
      });
      let err = '';
      child.stderr.on('data', (d) => (err += d.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0 && !existsSync(abs)) return resolve();
        reject(new Error(code === 3 ? '휴지통이 없는 드라이브(USB, 네트워크)라 지우면 되돌릴 수 없어서 지우지 않았어요. 지우려면 탐색기에서 지워 주세요.' : `휴지통으로 옮기지 못했어요. ${err.trim().slice(0, 300)}`));
      });
    });
  }

  reveal(rel: string): Promise<void> {
    const abs = this.projectPath(rel);
    // Explorer reads /select,"path" only with the quotes after the comma: Node would quote the whole argument when the
    // path has a space, and Explorer then opens Documents instead.
    return startApart(programPath('explorer.exe'), [`/select,"${abs}"`], { windowsVerbatimArguments: true });
  }

  async openInCode(rel: string): Promise<boolean> {
    const abs = this.projectPath(rel);
    const code = which('code');
    if (!code) {
      await this.reveal(rel);
      return false;
    }
    // code.cmd needs a shell; quote the path for cmd.exe.
    await startApart(`"${code}"`, ['-g', `"${abs}"`], { shell: true, windowsHide: true });
    return true;
  }

  async gitDiff(): Promise<{ diff: string; status: string; isRepo: boolean }> {
    return G.workingDiff(this.requireRoom().projectDir);
  }

  // ---------------------------------------------------------------- terminal (non-interactive command runner)

  // ---------------------------------------------------------------- git workflow

  /** The header and the changes tab ask at the same moment: one look answers both. Only one that hasn't begun: what it sees is never older than the question. */
  private nextStatus?: { dir: string; run: ReturnType<typeof gitStatus> };
  gitStatus() {
    const dir = this.requireRoom().projectDir;
    if (this.nextStatus?.dir === dir) return this.nextStatus.run;
    const next = {
      dir,
      run: new Promise((r) => setTimeout(r, 20)).then(() => {
        if (this.nextStatus === next) this.nextStatus = undefined;
        return gitStatus(dir);
      }),
    };
    this.nextStatus = next;
    return next.run;
  }

  /** Git changes the files agents work on: not while a turn runs. */
  private gitIdle(): Room {
    const room = this.requireRoom();
    if (room.turnRunning()) throw new Error('AI가 답하는 중이에요. 끝나거나 ■ 중단한 뒤에 해 주세요.');
    const other = room.folder.turning(room);
    if (other) throw new Error(`「${other.title()}」 세션에서 AI가 답하는 중이에요. 끝나거나 중단한 뒤에 해 주세요.`);
    return room;
  }

  /** The open project's folder. */
  get projectDir(): string | undefined {
    return this.room?.projectDir;
  }

  async gitCommit(message: string, paths: string[], branch?: string) {
    const room = this.gitIdle();
    const r = await commitFiles(room.projectDir, message, paths, branch);
    return r;
  }

  async gitBranch(name: string) {
    await createBranch(this.gitIdle().projectDir, name);
  }

  async gitPush(branch?: string) {
    return push(this.gitIdle().projectDir, branch);
  }

  async gitPr(opts: { title?: string; body?: string; draft?: boolean; branch?: string }) {
    return createPr(this.gitIdle().projectDir, opts);
  }

  /** Pushes a finished task's branch to origin and opens a pull request for it; the task and its folder stay. */
  async taskPr(id: string, draft = false): Promise<string> {
    const room = this.taskRoom(id);
    const t = room.beginPr(id);
    let url: string | undefined;
    try {
      const body =
        `${t.description}\n\n---\n` +
        (t.summary ? `AI 요약:\n${t.summary}\n\n` : '') +
        `Ai-De 병렬 작업 #${t.id} (@${t.agentId})에서 만들었어요.`;
      url = await prForBranch(room.projectDir, { branch: t.branch, base: t.baseBranch, baseCommit: t.baseCommit, title: t.title, body, draft });
      return url;
    } finally {
      room.endPr(id, url);
    }
  }

  /** gh asked about a task's pull request; one asked lately (or still being asked) is answered from that. */
  async taskPrStatus(id: string, force = false): Promise<PrStatus | undefined> {
    const room = this.requireRoom();
    const t = room.taskInfo(id);
    if (!t.prUrl) throw new Error('PR이 없는 작업이에요');
    if (t.pr && Date.now() - t.pr.at < (force ? 5000 : 120000)) return t.pr;
    const key = `${room.projectDir}|${t.prUrl}`;
    let run = this.prAsks.get(key);
    if (!run) {
      run = prStatus(room.projectDir, t.prUrl).finally(() => this.prAsks.delete(key));
      this.prAsks.set(key, run);
    }
    const pr = await run;
    room.setPrStatus(id, pr);
    return pr;
  }

  /** An agent's draft of a commit message for the chosen files. */
  async gitDraft(agentId: string, paths: string[]): Promise<string> {
    const room = this.requireRoom();
    const ctx = await commitContext(room.projectDir, paths);
    const text = await room.oneOff(
      agentId,
      '아래 변경에 맞는 git 커밋 메시지를 써 줘. 이 저장소의 최근 커밋 제목과 같은 언어와 형식을 따라. ' +
        '첫 줄은 72자 안쪽의 요약, 필요하면 빈 줄 뒤에 왜 바꿨는지 짧은 본문. 메시지만 출력하고 코드 블록이나 다른 말은 붙이지 마.\n\n' +
        ctx,
    );
    return text.replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
  }

  runCommand(command: string): string {
    const room = this.requireRoom();
    const id = randomUUID().slice(0, 8);
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], {
      cwd: room.projectDir,
      windowsHide: true,
    });
    this.terms.set(id, child);
    this.broadcast({ type: 'term', id, command, data: '', started: true });
    // A letter of several bytes may come in two pieces.
    for (const out of [child.stdout, child.stderr]) {
      const text = new StringDecoder('utf8');
      out.on('data', (d: Buffer) => this.broadcast({ type: 'term', id, data: text.write(d) }));
    }
    onEnded(child, (code, left) => {
      this.terms.delete(id);
      this.broadcast({ type: 'term', id, data: left ? '\n(이 명령이 켠 프로그램은 계속 돌고 있어요. 그 출력은 여기에 더 나오지 않아요)\n' : '', done: true, code });
    });
    child.on('error', (e) => this.broadcast({ type: 'term', id, data: `실행 실패: ${e.message}\n`, done: true, code: -1 }));
    return id;
  }

  killCommand(id: string): void {
    const c = this.terms.get(id);
    if (c) void killTree(c.pid);
  }

  /** A turn, a task, a task's command or a merge is under way, in any session. */
  busy(): boolean {
    return this.rooms().some((r) => r.isBusy());
  }

  /** The user's own commands a restart would end: in a terminal, or in the command tab. */
  async userCommands(): Promise<{ ids: string[]; names: string[] }> {
    const open = await this.ptys.running();
    const names = open.map((t) => t.title);
    return { ids: [...open.map((t) => this.ptys.commandId(t.id)), ...this.terms.keys()], names: this.terms.size ? [...names, `명령 탭 (${this.terms.size}개)`] : names };
  }

  /** What stops when the app ends, for the question before it does. */
  async work(): Promise<string[]> {
    const commands = (await this.userCommands()).names;
    return [...(this.busy() ? ['AI의 응답이나 작업'] : []), ...(commands.length ? [`터미널 명령(${commands.join(', ')})`] : [])];
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.ptys.closeAll(), this.tools.closeAll(), this.github.cancel(), ...[...this.trials].map((d) => d.dispose())]);
    for (const [, c] of this.terms) await killTree(c.pid);
    this.terms.clear();
    clearInterval(this.tidying);
    clearInterval(this.watching);
    this.watching = undefined;
    for (const p of [...this.projects.values()]) {
      await p.checkpoints.stopCleaning();
      await Promise.all([...p.rooms.keys()].map((id) => this.closeRoom(p, id)));
      this.projects.delete(p.hash);
    }
    clearTimeout(this.telling);
  }
}
