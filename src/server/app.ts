// Application state behind the HTTP API: config, current project room, terminals, logs.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises as fsp, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpDriver } from '../core/acp-driver';
import { ApiDriver } from '../core/api-driver';
import * as G from '../core/git';
import { DEFAULT_PROFILES } from '../core/presets';
import { killTree, which } from '../core/proc';
import { Room } from '../core/room';
import type { AgentProfile, RoomEvent, RoomSettings } from '../core/types';
import { SecretStore } from './secrets';

export interface AppConfig {
  profiles: AgentProfile[];
  lastProject?: string;
  recentProjects: string[];
}

export type Broadcast = (ev: Record<string, unknown>) => void;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class App {
  readonly dataDir: string;
  private configFile: string;
  config: AppConfig;
  room?: Room;
  readonly secrets: SecretStore;
  private terms = new Map<string, ChildProcess>();
  private logs = new Map<string, string[]>();

  constructor(dataDir: string, private broadcast: Broadcast) {
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
    this.configFile = path.join(dataDir, 'config.json');
    this.secrets = new SecretStore(path.join(dataDir, 'secrets.json'));
    this.config = this.loadConfig();
  }

  private loadConfig(): AppConfig {
    try {
      const c = JSON.parse(readFileSync(this.configFile, 'utf8')) as AppConfig;
      if (Array.isArray(c.profiles) && c.profiles.length) return { ...c, recentProjects: c.recentProjects ?? [] };
    } catch {
      /* first run */
    }
    return { profiles: structuredClone(DEFAULT_PROFILES), recentProjects: [] };
  }

  private saveConfig(): void {
    writeFileSync(this.configFile, JSON.stringify(this.config, null, 2), 'utf8');
  }

  private hash(dir: string): string {
    return createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
  }

  state() {
    return {
      config: this.config,
      secretNames: this.secrets.names(),
      room: this.room?.snapshot(),
      dataDir: this.dataDir,
    };
  }

  // ---------------------------------------------------------------- project / room

  async openProject(dir: string): Promise<void> {
    const abs = path.resolve(dir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`폴더가 없어: ${abs}`);
    if (this.room) {
      await this.room.dispose();
      this.room = undefined;
    }
    const h = this.hash(abs);
    const roomFile = path.join(this.dataDir, 'rooms', `${h}.json`);
    let saved: any = {};
    try {
      saved = JSON.parse(readFileSync(roomFile, 'utf8'));
    } catch {
      /* new room */
    }
    const room = new Room({
      projectDir: abs,
      profiles: this.config.profiles,
      settings: saved.settings,
      messages: saved.messages,
      tasks: saved.tasks,
      worktreeRoot: path.join(this.dataDir, 'worktrees', h),
      createDriver: (profile, cwd, log) =>
        profile.driver === 'api' ? new ApiDriver(profile, cwd, (name) => this.secrets.get(name), log) : new AcpDriver(profile, cwd, log),
      onEvent: (ev: RoomEvent) => {
        if (ev.type === 'agent-log') this.pushLog(ev.agentId, ev.line);
        this.broadcast({ type: 'room', ev });
      },
      persist: (data) => {
        try {
          writeFileSync(roomFile, JSON.stringify({ projectDir: abs, ...data }), 'utf8');
        } catch {
          /* disk full or locked: keep running */
        }
      },
    });
    await room.init();
    this.room = room;
    this.config.lastProject = abs;
    this.config.recentProjects = [abs, ...this.config.recentProjects.filter((p) => p.toLowerCase() !== abs.toLowerCase())].slice(0, 10);
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  requireRoom(): Room {
    if (!this.room) throw new Error('먼저 프로젝트 폴더를 열어 줘');
    return this.room;
  }

  pickFolder(): Promise<string | null> {
    const script =
      'Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; ' +
      "$f.Description = 'AgentIDE: 프로젝트 폴더를 골라 줘'; $f.ShowNewFolderButton = $true; " +
      '$o = New-Object System.Windows.Forms.Form; $o.TopMost = $true; $o.ShowInTaskbar = $false; ' +
      "if ($f.ShowDialog($o) -eq 'OK') { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($f.SelectedPath))) }";
    return new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', script], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString('ascii')));
      child.on('close', () => resolve(out.trim() ? Buffer.from(out.trim(), 'base64').toString('utf8') : null));
      child.on('error', () => resolve(null));
    });
  }

  // ---------------------------------------------------------------- agents & settings

  async saveProfiles(profiles: AgentProfile[]): Promise<void> {
    const ids = new Set<string>();
    for (const p of profiles) {
      if (!ID_RE.test(p.id)) throw new Error(`호출 이름 "${p.id}"은 영어 소문자, 숫자, -, _ 로만 32자 이내여야 해`);
      if (p.id === 'user' || p.id === 'system' || p.id === 'all') throw new Error(`"${p.id}"는 예약된 이름이야`);
      if (ids.has(p.id)) throw new Error(`호출 이름 "${p.id}"이 중복이야`);
      ids.add(p.id);
      if (p.driver === 'acp' && !p.command?.trim()) throw new Error(`${p.name}: 실행 명령이 비어 있어`);
    }
    this.config.profiles = profiles;
    this.saveConfig();
    await this.room?.updateProfiles(profiles);
    this.broadcast({ type: 'state', state: this.state() });
  }

  async resetProfiles(): Promise<void> {
    await this.saveProfiles(structuredClone(DEFAULT_PROFILES));
  }

  updateSettings(patch: Partial<RoomSettings>): RoomSettings {
    return this.requireRoom().updateSettings(patch);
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

  private projectPath(rel: string | undefined): string {
    const room = this.requireRoom();
    const abs = path.resolve(room.projectDir, rel || '.');
    const r = path.relative(room.projectDir, abs);
    if (r.startsWith('..') || path.isAbsolute(r)) throw new Error('프로젝트 밖 경로야');
    return abs;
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

  async readFile(rel: string): Promise<{ text: string; truncated: boolean; binary: boolean; size: number }> {
    const abs = this.projectPath(rel);
    const st = await fsp.stat(abs);
    const fh = await fsp.open(abs, 'r');
    try {
      const len = Math.min(st.size, 200_000);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      const binary = buf.subarray(0, 8000).includes(0);
      return { text: binary ? '' : buf.toString('utf8'), truncated: st.size > len, binary, size: st.size };
    } finally {
      await fh.close();
    }
  }

  reveal(rel: string): void {
    const abs = this.projectPath(rel);
    spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore' }).unref();
  }

  openInCode(rel: string): boolean {
    const abs = this.projectPath(rel);
    const code = which('code');
    if (!code) {
      this.reveal(rel);
      return false;
    }
    // code.cmd needs a shell; quote the path for cmd.exe.
    spawn(`"${code}"`, ['-g', `"${abs}"`], { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  }

  async gitDiff(): Promise<{ diff: string; status: string; isRepo: boolean }> {
    const room = this.requireRoom();
    const isRepo = await G.isGitRepo(room.projectDir);
    if (!isRepo) return { diff: '', status: '', isRepo };
    return { ...(await G.workingDiff(room.projectDir)), isRepo };
  }

  // ---------------------------------------------------------------- terminal (non-interactive command runner)

  runCommand(command: string): string {
    const room = this.requireRoom();
    const id = randomUUID().slice(0, 8);
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], {
      cwd: room.projectDir,
      windowsHide: true,
    });
    this.terms.set(id, child);
    this.broadcast({ type: 'term', id, command, data: '', started: true });
    const send = (d: Buffer) => this.broadcast({ type: 'term', id, data: d.toString('utf8') });
    child.stdout.on('data', send);
    child.stderr.on('data', send);
    child.on('close', (code) => {
      this.terms.delete(id);
      this.broadcast({ type: 'term', id, data: '', done: true, code });
    });
    child.on('error', (e) => this.broadcast({ type: 'term', id, data: `실행 실패: ${e.message}\n`, done: true, code: -1 }));
    return id;
  }

  killCommand(id: string): void {
    const c = this.terms.get(id);
    if (c) void killTree(c.pid);
  }

  async shutdown(): Promise<void> {
    for (const [, c] of this.terms) await killTree(c.pid);
    this.terms.clear();
    await this.room?.dispose();
  }
}
