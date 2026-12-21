// What the app saves, takes back and sends: restores that would overwrite files never saved, two keys saved at once, a
// save that fails, the queued task of a deleted agent, a merge that can't be taken back or isn't the app's, edits made
// while a merge waits, conversations deleted at once, a plugin's links, pushes, and updates of a git copy. No AI calls and no network. Usage: npx tsx scripts/safety-test.ts [section…]   (needs git on PATH; Windows)
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Checkpoints } from '../src/core/checkpoints';
import * as G from '../src/core/git';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { Room } from '../src/core/room';
import type { AgentDriver, AgentProfile, DriverEvents, TaskInfo } from '../src/core/types';
import { App } from '../src/server/app';
import { push } from '../src/server/gitops';
import { pluginFingerprint } from '../src/server/plugins';
import { SecretStore } from '../src/server/secrets';
import { Updater } from '../src/server/updater';

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
// A folder of its own, so parts can run at once in processes of their own.
const base = mkdtempSync(path.join(os.tmpdir(), 'ai-de-safety-test-'));
// git's global settings go to a scratch file: push.default is set in it below.
const gitGlobal = path.join(base, 'gitconfig');
writeFileSync(gitGlobal, '[user]\n\tname = t\n\temail = t@example.com\n[core]\n\tautocrlf = false\n');
process.env.GIT_CONFIG_GLOBAL = gitGlobal;

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
function repo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(dir, f), text);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
}

/** One section; an error in it is a failure, and the others still run. */
async function section(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e: any) {
    check(false, `${name}: ran to the end`, String(e?.stack ?? e));
  }
}

/** Restores next to files the checkpoints never saved (over 20MB, or ignored): those are left alone, and said so. */
async function restores(): Promise<void> {
  const dir = path.join(base, 'restore', 'proj');
  mkdirSync(dir, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const cp = new Checkpoints(dir, path.join(base, 'restore', 'cp.git'));
  const big = Buffer.alloc(21 * 1024 * 1024, 'b');
  writeFileSync(at('data.bin'), 'small\n');
  writeFileSync(at('out.log'), 'old log\n');
  mkdirSync(at('pack'));
  writeFileSync(at('pack/a.txt'), 'a\n');
  writeFileSync(at('Readme.md'), 'r1\n');
  writeFileSync(at('gone.txt'), 'gone\n');
  const s1 = (await cp.snapshot('s1'))!;
  for (const f of ['data.bin', 'out.log', 'pack', 'gone.txt', 'Readme.md']) rmSync(at(f), { recursive: true });
  await cp.snapshot('s2');
  writeFileSync(at('data.bin'), big);
  writeFileSync(at('.gitignore'), '*.log\n');
  writeFileSync(at('out.log'), 'new log, ignored now\n');
  // A file where the checkpoint has a folder.
  writeFileSync(at('pack'), big);
  // The same file again under another spelling: saved, so it is put back as before.
  writeFileSync(at('README.md'), 'r2\n');
  const p = await cp.preview(s1);
  const why = (f: string) => p.kept.find((k) => k.path === f)?.why;
  check(why('data.bin') === 'unsaved' && why('out.log') === 'unsaved' && why('pack/a.txt') === 'unsaved', 'the preview keeps new files that were never saved', JSON.stringify(p));
  const r = await cp.restore(s1);
  check(readFileSync(at('data.bin')).equals(big), 'a new file over 20MB is not overwritten by a restore');
  check(readFileSync(at('out.log'), 'utf8') === 'new log, ignored now\n', 'nor is a new file the project ignores');
  check(existsSync(at('pack')) && readFileSync(at('pack')).equals(big), 'nor is one standing where the checkpoint has a folder');
  check(!r.errors.length && readFileSync(at('gone.txt'), 'utf8') === 'gone\n', 'the other files are put back', JSON.stringify(r.errors));
  check(readdirSync(dir).includes('Readme.md') && readFileSync(at('Readme.md'), 'utf8') === 'r1\n', 'a file renamed only in case is put back under its old name', readdirSync(dir).join(', '));
}

/** Files left out of the checkpoints for a while (over 20MB, a link, a repository of their own) and saved again since. */
async function leftOut(): Promise<void> {
  const dir = path.join(base, 'leftout', 'proj');
  const outside = path.join(base, 'leftout', 'outside');
  mkdirSync(path.join(dir, 'nested'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const text = (f: string) => (existsSync(at(f)) ? readFileSync(at(f), 'utf8') : undefined);
  const cp = new Checkpoints(dir, path.join(base, 'leftout', 'cp.git'));
  writeFileSync(at('a.txt'), 'a1\n');
  writeFileSync(at('data[1].bin'), Buffer.alloc(21 * 1024 * 1024, 'b'));
  writeFileSync(at('nested/n.txt'), 'n\n');
  git(at('nested'), 'init', '-q', '-b', 'main');
  writeFileSync(path.join(outside, 'o.txt'), 'outside\n');
  symlinkSync(outside, at('linked'), 'junction');
  const s1 = (await cp.snapshot('s1'))!;
  // Each becomes an ordinary file.
  writeFileSync(at('data[1].bin'), 'small 1\n');
  rmSync(at('nested/.git'), { recursive: true, force: true });
  rmSync(at('linked'));
  mkdirSync(at('linked'));
  writeFileSync(at('linked/o.txt'), 'inside\n');
  const s2 = (await cp.snapshot('s2'))!;
  writeFileSync(at('data[1].bin'), 'small 2\n');
  writeFileSync(at('nested/n.txt'), 'n2\n');
  writeFileSync(at('linked/o.txt'), 'inside 2\n');
  const r2 = await cp.restore(s2);
  check(text('data[1].bin') === 'small 1\n' && text('nested/n.txt') === 'n\n' && text('linked/o.txt') === 'inside\n', 'files left out for a while are saved again once they are ordinary ones, and put back', JSON.stringify(r2));
  // The first checkpoint doesn't have them, though they were there: their absence is no reason to delete them.
  const r1 = await cp.restore(s1);
  const unknown = r1.kept.filter((k) => k.why === 'unknown').map((k) => k.path).sort().join();
  check(unknown === 'data[1].bin,linked/o.txt,nested/n.txt' && text('data[1].bin') === 'small 1\n' && text('nested/n.txt') === 'n\n' && text('linked/o.txt') === 'inside\n', 'a restore to a checkpoint from before leaves them where they are', JSON.stringify(r1));
  check(readFileSync(path.join(outside, 'o.txt'), 'utf8') === 'outside\n', 'and what the link led to is untouched');

  // An ignored file stays; a folder of the same name must not be put over it.
  const dir2 = path.join(base, 'leftout', 'proj2');
  mkdirSync(path.join(dir2, 'config'), { recursive: true });
  const at2 = (f: string) => path.join(dir2, f);
  const cp2 = new Checkpoints(dir2, path.join(base, 'leftout', 'cp2.git'));
  writeFileSync(at2('.gitignore'), '/config\n!/config/\n');
  writeFileSync(at2('config/default.json'), '{}\n');
  const t1 = (await cp2.snapshot('t1'))!;
  rmSync(at2('.gitignore'));
  rmSync(at2('config'), { recursive: true });
  writeFileSync(at2('config'), 'the user\'s own\n');
  const r3 = await cp2.restore(t1);
  check(statSync(at2('config')).isFile() && readFileSync(at2('config'), 'utf8') === "the user's own\n" && r3.kept.some((k) => k.path === 'config'), 'a kept file is not replaced by a folder of its name', JSON.stringify(r3));
}

/** Files the user saves in the app while a restore runs: after it, not lost under it. */
async function restoreOrder(): Promise<void> {
  const dir = path.join(base, 'order', 'proj');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(base, 'order', 'data'), { recursive: true });
  const file = path.join(dir, 'a.txt');
  writeFileSync(file, 'old\n');
  const app = new App(path.join(base, 'order', 'data'), () => undefined);
  await app.openProject(dir);
  const room = app.requireRoom();
  const cp = (room as any).requireCheckpoints();
  const s1 = (await cp.snapshot('s1')) as string;
  writeFileSync(file, 'new\n');
  // The save comes right after the restore made its backup: written then, it would be in neither.
  const real = cp.snapshotInner.bind(cp);
  let saving: Promise<unknown> | undefined;
  cp.snapshotInner = async (label: string) => {
    const r = await real(label);
    saving ??= app.writeFile('a.txt', 'mine\n', { eol: 'lf' });
    await sleep(300);
    return r;
  };
  const restored = await room.checkpointRestore(s1);
  await saving;
  check(!!saving && restored.total === 1 && readFileSync(file, 'utf8') === 'mine\n', 'a file saved while a restore runs is written after it', JSON.stringify([restored, readFileSync(file, 'utf8')]));
  await app.shutdown();
}

/** Two conversations deleted at once, and an agent saved with a key that can't be kept. */
async function atOnce(): Promise<void> {
  const dir = path.join(base, 'once', 'proj');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(base, 'once', 'data'), { recursive: true });
  const app = new App(path.join(base, 'once', 'data'), () => undefined);
  await app.openProject(dir);
  await app.newSession();
  await app.newSession();
  const ids = () => app.state().sessions!.list.map((s) => s.id);
  const open = app.state().sessions!.activeId!;
  const [other, stays] = ids().filter((id) => id !== open);
  await Promise.all([app.deleteSession(open), app.deleteSession(other)]);
  check(ids().join() === stays && app.state().sessions!.activeId === stays, 'two conversations deleted at once: both go, the third stays', `${ids().join()} should be ${stays}`);
  await Promise.all([app.newSession(), app.newSession()]);
  check(ids().length === 3 && ids().includes(app.state().sessions!.activeId!), 'and two started at once are both there', ids().join());

  const before = JSON.stringify(app.config.profiles);
  const next = app.config.profiles.map((p, i) => (i ? p : { ...p, note: 'changed' }));
  const real = app.secrets.set;
  app.secrets.set = async () => {
    throw new Error('암호화하지 못했어요');
  };
  const e = await app.saveProfiles(next, { name: 'TEST', value: 'made-up' }).then(() => '', (x) => String(x.message));
  check(/API 키를 저장하지 못해서/.test(e) && JSON.stringify(app.config.profiles) === before, 'an agent whose key can not be saved stays as it was', e);
  app.secrets.set = real;
  await app.saveProfiles(next, { name: 'TEST', value: 'made-up' });
  check(app.config.profiles[0].note === 'changed' && app.secrets.names().includes('TEST'), 'and with a key that can, both are saved');
  await app.shutdown();
}

/** What a project plugin's links lead to is part of what turning it on approved. */
async function pluginLinks(): Promise<void> {
  const dir = path.join(base, 'links', 'plugin');
  const lib = path.join(base, 'links', 'lib');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(lib, 'deep'), { recursive: true });
  writeFileSync(path.join(dir, 'ai-de-plugin.json'), '{"id":"x"}');
  writeFileSync(path.join(lib, 'deep', 'server.js'), 'one');
  symlinkSync(lib, path.join(dir, 'lib'), 'junction');
  const one = pluginFingerprint(dir);
  check(!!one && pluginFingerprint(dir) === one, 'a plugin with a link has a fingerprint, the same each time');
  writeFileSync(path.join(lib, 'deep', 'server.js'), 'two');
  const two = pluginFingerprint(dir);
  check(!!two && two !== one, 'a file changed behind the link changes it');
  // A link back to the plugin itself would go round for ever.
  symlinkSync(dir, path.join(lib, 'back'), 'junction');
  const three = pluginFingerprint(dir);
  check(!!three && three !== two, 'a link that leads back is read once');
}

/** Keys encrypted at the same time all end up in the file. Made-up values. */
async function keys(): Promise<void> {
  const file = path.join(base, 'secrets.json');
  const store = new SecretStore(file);
  await store.set('ONE', 'value-1');
  await Promise.all([store.set('TWO', 'value-2'), store.set('THREE', 'value-3'), store.set('ONE', '')]);
  check(store.names().sort().join() === 'THREE,TWO', 'two keys saved and one deleted at once: all of it is in the file', store.names().join());
  const again = new SecretStore(file);
  check((await again.get('TWO')) === 'value-2' && (await again.get('THREE')) === 'value-3', 'and they read back');
  await Promise.all([store.set('TWO', 'first'), store.set('TWO', 'second')]);
  check((await new SecretStore(file).get('TWO')) === 'second' && (await store.get('TWO')) === 'second', 'the same key saved twice in a row keeps the later one');
}

/** A project file that can't be written: said once, and taken back when saving works again. */
async function saves(): Promise<void> {
  const dir = path.join(base, 'saves', 'proj');
  const data = path.join(base, 'saves', 'data');
  mkdirSync(dir, { recursive: true });
  mkdirSync(data, { recursive: true });
  const app = new App(data, () => undefined);
  await app.openProject(dir);
  const hash = readdirSync(path.join(data, 'rooms'))[0];
  const file = path.join(data, 'rooms', hash, 'project.json');
  const told = () => app.state().warnings.filter((w) => w.includes('저장하지 못')).length;
  check(existsSync(file) && told() === 0, 'a project that saves has no notice');
  chmodSync(file, 0o444);
  await app.updateSettings({ maxHops: 3 });
  await until(() => told() === 1, 'the notice', 10000).catch(() => undefined);
  check(told() === 1, 'a save that fails is shown', JSON.stringify(app.state().warnings));
  app.dismissWarnings();
  await app.updateSettings({ maxHops: 4 });
  await sleep(3000);
  check(told() === 0, 'a dismissed notice does not come back while saving keeps failing');
  chmodSync(file, 0o666);
  await app.updateSettings({ maxHops: 5 });
  await until(() => JSON.parse(readFileSync(file, 'utf8')).settings?.maxHops === 5, 'saved again', 10000);
  chmodSync(file, 0o444);
  await app.updateSettings({ maxHops: 6 });
  await until(() => told() === 1, 'the notice again', 10000).catch(() => undefined);
  check(told() === 1, 'failing again after it worked is shown again');
  chmodSync(file, 0o666);
  await app.updateSettings({ maxHops: 7 });
  await until(() => told() === 0, 'the notice goes', 10000).catch(() => undefined);
  check(told() === 0, 'the notice goes away once saving works', JSON.stringify(app.state().warnings));
  await app.shutdown();
}

const profiles: AgentProfile[] = [
  { ...DEFAULT_PROFILES[0], id: 'a', name: 'A', enabled: true },
  { ...DEFAULT_PROFILES[1], id: 'b', name: 'B', enabled: true },
];
/** A driver whose answer is what `work` does in its folder. */
function driver(profile: AgentProfile, cwd: string, work: (prompt: string, cwd: string) => Promise<string>): AgentDriver {
  return {
    profile,
    cwd,
    start: async () => undefined,
    setRole: async () => undefined,
    sessionKey: () => '1',
    prompt: async (text: string, ev: DriverEvents) => (ev.onText(await work(text, cwd)), { stopReason: 'end_turn' }),
    cancel: async () => undefined,
    dispose: async () => undefined,
    isBusy: () => false,
  } as unknown as AgentDriver;
}

/** Tasks still waiting for a slot when their agent is deleted: they end, and the room is not busy for ever. */
async function deletedAgent(): Promise<void> {
  const dir = path.join(base, 'deleted', 'proj');
  repo(dir, { 'shared.ts': 'base\n' });
  let open: (() => void) | undefined;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 },
    worktreeRoot: path.join(base, 'deleted', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        if (p.id === 'a') await new Promise<void>((r) => (open = r));
        else writeFileSync(path.join(cwd, 'shared.ts'), 'task\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const synced = (await room.createTask('b', '반영할 작업', 'user'))!;
  await until(() => synced.status === 'done', 'first task done');
  writeFileSync(path.join(dir, 'shared.ts'), 'project\n');
  git(dir, 'commit', '-qam', 'project moves');
  const blocker = (await room.createTask('a', '막기', 'user'))!;
  await until(() => !!open, 'blocker runs');
  await room.syncTask(synced.id);
  const waiting = (await room.createTask('b', '기다리는 작업', 'user'))!;
  check(synced.status === 'queued' && waiting.status === 'queued' && (await G.merging(synced.worktree)), 'a task and a sync wait for a slot');
  await room.updateProfiles([profiles[0]]);
  await until(() => waiting.status !== 'queued' && synced.status !== 'queued' && !synced.stage, 'they end', 8000).catch(() => undefined);
  const said = room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  check(waiting.status === 'failed' && /@b/.test(waiting.error ?? '') && said.some((m) => m.includes(waiting.id) && m.includes('목록에')), 'the waiting task of a deleted agent fails and says why', `${waiting.status}: ${waiting.error}`);
  check(synced.status === 'done' && !synced.followUp && !(await G.merging(synced.worktree)), 'its waiting sync is taken back; the task is done as before', `${synced.status} ${synced.note ?? ''}`);
  check(blocker.status === 'running', "another agent's running task goes on");
  open!();
  await until(() => blocker.status === 'done', 'blocker done');
  await until(() => !room.isBusy(), 'the room is free', 5000).catch(() => undefined);
  check(!room.isBusy(), 'the room is free again once the rest is done');
  await room.dispose();
}

/** A conflicting merge that git can't take back (here: a file changed right after the merge wrote it). */
async function stuckMerge(): Promise<void> {
  const dir = path.join(base, 'stuck', 'proj');
  repo(dir, { 'a.txt': 'base\n', 'b.txt': 'base\n' });
  git(dir, 'switch', '-qc', 'task');
  writeFileSync(path.join(dir, 'a.txt'), 'task\n');
  writeFileSync(path.join(dir, 'b.txt'), 'task\n');
  git(dir, 'commit', '-qam', 'task');
  git(dir, 'switch', '-q', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  git(dir, 'commit', '-qam', 'main');
  const hook = path.join(dir, '.git', 'hooks', 'post-index-change');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt)" = task ]; then echo touched >> b.txt; fi\n');
  const r = await G.mergeBranch(dir, 'task', 'merge task');
  check(!r.ok && !r.aborted && !!r.stuck && (await G.merging(dir)), 'a merge that could not be taken back is not called taken back', JSON.stringify(r).slice(0, 400));
  rmSync(hook);
  git(dir, 'reset', '-q', '--hard');

  // The same through a task's merge: the room says that the project is left mid-merge.
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a' },
    worktreeRoot: path.join(base, 'stuck', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        writeFileSync(path.join(cwd, 'a.txt'), 'agent\n');
        writeFileSync(path.join(cwd, 'b.txt'), 'task\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const t: TaskInfo = (await room.createTask('b', '충돌 작업', 'user'))!;
  await until(() => t.status === 'done', 'task done');
  writeFileSync(path.join(dir, 'a.txt'), 'main again\n');
  git(dir, 'commit', '-qam', 'main again');
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt 2>/dev/null)" = task ]; then echo touched >> b.txt; fi\n');
  const err = await room.mergeTask(t.id).then(() => '', (e) => String(e.message));
  const said = room.snapshot().messages.filter((m) => m.author === 'system').at(-1)!.text;
  check(!!err && said.includes('취소하지 못') && said.includes('git merge --abort') && !said.includes('병합 전 그대로'), 'the room says the project is left in the middle of a merge', said.slice(0, 300));
  check(t.status === 'done' && existsSync(t.worktree), 'the task and its folder are kept');
  await room.dispose();
}

/** A merge the user started in a terminal just before the app's own: git refuses the app's, and the user's is left alone. */
async function foreignMerge(): Promise<void> {
  if (process.platform !== 'win32') return;
  const dir = path.join(base, 'foreign', 'proj');
  const bin = path.join(base, 'foreign', 'bin');
  repo(dir, { 'a.txt': 'base\n' });
  git(dir, 'switch', '-qc', 'task');
  writeFileSync(path.join(dir, 'a.txt'), 'task\n');
  git(dir, 'commit', '-qam', 'task');
  git(dir, 'switch', '-q', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  git(dir, 'commit', '-qam', 'main');
  // The moment between the app's check and its merge, made exact: a git.exe that starts the user's merge right before it
  // passes the app's on to the real one.
  mkdirSync(bin, { recursive: true });
  const real = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const src = path.join(base, 'foreign', 'git.cs');
  writeFileSync(
    src,
    `using System; using System.Diagnostics; class P {
      static int Run(string args) { var i = new ProcessStartInfo(@"${real}", args); i.UseShellExecute = false; using (var p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; } }
      static int Main(string[] a) {
        bool merge = Array.IndexOf(a, "merge") >= 0 && string.Equals(Environment.CurrentDirectory, @"${dir}", StringComparison.OrdinalIgnoreCase);
        if (merge) System.IO.File.AppendAllText(@"${path.join(base, 'foreign', 'merges.txt')}", string.Join(" ", a) + "\\n");
        if (merge && Array.IndexOf(a, "--no-ff") >= 0) Run("merge task");
        string line = Environment.CommandLine; int at = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return Run(at < 0 ? "" : line.Substring(at).TrimStart());
      } }`,
  );
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', `/out:${path.join(bin, 'git.exe')}`, src], { stdio: 'ignore' });
  // Other sections run at once in this process, so PATH is theirs too: anywhere but here it only passes everything on.
  const was = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${was}`;
  let r: Awaited<ReturnType<typeof G.mergeBranch>>;
  try {
    r = await G.mergeBranch(dir, 'task', 'merge task');
  } finally {
    process.env.PATH = was;
  }
  const said = readFileSync(path.join(base, 'foreign', 'merges.txt'), 'utf8');
  check(!r.ok && !r.aborted && !r.stuck && (await G.merging(dir)) && !said.includes('--abort'), "the user's own merge is not taken back with the app's", `${JSON.stringify(r).slice(0, 300)} ${said}`);
  git(dir, 'merge', '--abort');
  const mine = await G.mergeBranch(dir, 'task', 'merge task');
  check(!mine.ok && mine.aborted && !(await G.merging(dir)), "while the app's own is", JSON.stringify(mine).slice(0, 300));
}

/** Edits made in a task's folder after the user agreed to merge it: asked about, never deleted with the folder. */
async function lateEdits(): Promise<void> {
  const dir = path.join(base, 'late', 'proj');
  repo(dir, { 'a.txt': 'base\n' });
  const go = path.join(base, 'late', 'go');
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', hooks: { copy: [], setup: '', check: '', dev: '', postMerge: `while (-not (Test-Path '${go}')) { Start-Sleep -Milliseconds 50 }` } },
    worktreeRoot: path.join(base, 'late', 'wt'),
    createDriver: (p, cwd) => driver(p, cwd, async (_prompt, at) => (writeFileSync(path.join(at, `${path.basename(at)}.txt`), 'task\n'), '했어요')),
    onEvent: () => undefined,
  });
  await room.init();
  const make = async (title: string) => {
    const t = (await room.createTask('b', title, 'user'))!;
    await until(() => t.status === 'done', `${title} done`);
    return t;
  };
  const said = () => room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  const first = await make('먼저');
  const second = await make('나중');
  await room.mergeTask(first.id);
  const merge = room.mergeTask(second.id).then(() => undefined, (e) => e);
  await until(() => !!second.waiting, 'the second merge waits');
  const edit = path.join(second.worktree, 'while-waiting.txt');
  writeFileSync(edit, 'mine\n');
  writeFileSync(go, '');
  const e1 = await merge;
  check(e1?.code === 'UNCOMMITTED' && /while-waiting/.test(e1.message) && second.status === 'done' && !second.stage && existsSync(edit), 'an edit made while the merge waited stops it, and the folder stays', String(e1?.message).slice(0, 200));
  await room.mergeTask(second.id, { dropUncommitted: true });
  check((second.status as string) === 'merged' && !existsSync(second.worktree) && existsSync(path.join(dir, `${second.id}.txt`)), 'merged anyway once the user lets it go');

  // During the check: what the check itself makes is no reason to stop, a change to the task's own file is.
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: "Set-Content report.txt 'made by the check'" } });
  const third = await make('확인');
  await room.mergeTask(third.id);
  check((third.status as string) === 'merged', 'a new file the check makes does not stop the merge');
  const fourth = await make('확인 중 수정');
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: `Add-Content '${fourth.id}.txt' 'edited'` } });
  const e4 = await room.mergeTask(fourth.id).then(() => undefined, (e) => e);
  check(e4?.code === 'UNCOMMITTED' && fourth.status === 'done' && /edited/.test(readFileSync(path.join(fourth.worktree, `${fourth.id}.txt`), 'utf8')), "a change to the task's own file while the check ran does", String(e4?.message).slice(0, 200));

  // While git merges: too late to stop, so the folder stays.
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: '' } });
  const fifth = await make('병합 중 수정');
  const hook = path.join(dir, '.git', 'hooks', 'post-merge');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho mine > "${fifth.worktree.replace(/\\/g, '/')}/while-merging.txt"\n`);
  await room.mergeTask(fifth.id);
  check((fifth.status as string) === 'merged' && existsSync(path.join(fifth.worktree, 'while-merging.txt')) && said().some((m) => m.includes('while-merging.txt') && m.includes('남겨 뒀어요')), 'an edit made while git merged keeps the folder, and the room says so', said().at(-1)?.slice(0, 200));
  rmSync(hook);

  // git can't say what is there: not merged as if there were nothing.
  const sixth = await make('읽을 수 없음');
  const link = path.join(sixth.worktree, '.git');
  const aside = path.join(base, 'late', 'git-link');
  renameSync(link, aside);
  writeFileSync(link, 'gitdir: nowhere\n');
  const e6 = await room.mergeTask(sixth.id).then(() => undefined, (e) => e);
  check(e6?.code === 'UNCOMMITTED' && /확인하지 못했어요/.test(e6.message) && sixth.status === 'done', 'when the folder can not be read the merge asks first', String(e6?.message).slice(0, 200));
  rmSync(link);
  renameSync(aside, link);
  await room.dispose();
}

/** The same in a task's folder: the task says so, and the merge is taken back before the folder is used again. */
async function leftMerge(): Promise<void> {
  const dir = path.join(base, 'left', 'proj');
  repo(dir, { 'a.txt': 'base\n', 'b.txt': 'base\n' });
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a' },
    worktreeRoot: path.join(base, 'left', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        writeFileSync(path.join(cwd, 'a.txt'), 'agent\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const t = (await room.createTask('b', '충돌 작업', 'user'))!;
  await until(() => t.status === 'done' && !room.isBusy(), 'task done');
  writeFileSync(path.join(dir, 'a.txt'), 'project\n');
  writeFileSync(path.join(dir, 'b.txt'), 'project\n');
  git(dir, 'commit', '-qam', 'project moves');
  await room.updateProfiles([profiles[0], { ...profiles[1], enabled: false }]);
  const hook = path.join(dir, '.git', 'hooks', 'post-index-change');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt)" = project ]; then echo touched >> b.txt; fi\n');
  const e1 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/취소하지 못/.test(e1) && t.mergeLeft === true && (await G.merging(t.worktree)), 'a merge left in a task folder is said and remembered', e1.slice(0, 300));
  const e2 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/아직 남아/.test(e2) && t.mergeLeft === true && t.status === 'done' && !t.stage, 'while it can not go, the folder is not used', e2.slice(0, 200));
  rmSync(hook);
  writeFileSync(path.join(t.worktree, 'b.txt'), 'project\n');
  const e3 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/꺼져 있어서 반영하지 않았어요/.test(e3) && !/취소하지 못/.test(e3) && !t.mergeLeft && !(await G.merging(t.worktree)), 'once the file is free it is taken back and the sync runs', e3.slice(0, 200));
  await room.dispose();
}

/** A push sends the branch that is open, whatever push.default says about the others. */
async function pushes(): Promise<void> {
  const dir = path.join(base, 'push', 'proj');
  const remote = path.join(base, 'push', 'remote.git');
  mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  repo(dir, { 'a.txt': '1\n' });
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'switch', '-qc', 'other');
  git(dir, 'push', '-q', '-u', 'origin', 'other');
  const commit = (text: string) => (writeFileSync(path.join(dir, 'a.txt'), text), git(dir, 'commit', '-qam', text), git(dir, 'rev-parse', 'HEAD'));
  const at = (b: string) => git(remote, 'rev-parse', b);
  const otherWas = at('other');
  git(dir, 'switch', '-q', 'main');
  const plain = commit('plain');
  git(dir, 'tag', '-a', 'v-local', '-m', 'not for others yet');
  git(dir, 'config', 'push.followTags', 'true');
  await push(dir);
  check(at('main') === plain, "a push with git's own defaults goes to the upstream");
  check(git(remote, 'tag') === '', 'and only the branch goes, not the tags on it', git(remote, 'tag'));
  git(dir, 'switch', '-q', 'other');
  commit('unfinished work on other');
  git(dir, 'switch', '-q', 'main');
  const mine = commit('ready');
  git(dir, 'config', 'push.default', 'matching');
  await push(dir);
  check(at('main') === mine && at('other') === otherWas, 'with push.default=matching only the open branch is pushed', `other ${at('other') === otherWas ? 'unchanged' : 'PUSHED'}`);
  const mine2 = commit('ready 2');
  git(dir, 'config', 'push.default', 'nothing');
  await push(dir).catch(() => undefined);
  check(at('main') === mine2, 'and with push.default=nothing it is pushed to its upstream');
  git(dir, 'config', '--unset', 'push.default');

  // A fork: taken in from upstream, pushed to origin.
  const upstream = path.join(base, 'push', 'upstream.git');
  git(remote, 'clone', '-q', '--bare', remote, upstream);
  git(dir, 'remote', 'add', 'upstream', upstream);
  git(dir, 'fetch', '-q', 'upstream');
  git(dir, 'branch', '-q', '--set-upstream-to=upstream/main', 'main');
  git(dir, 'config', 'remote.pushDefault', 'origin');
  const upWas = git(upstream, 'rev-parse', 'main');
  const mine3 = commit('for my fork');
  await push(dir);
  check(at('main') === mine3 && git(upstream, 'rev-parse', 'main') === upWas, "the user's own push remote (a fork) is kept");
  git(dir, 'config', '--unset', 'remote.pushDefault');

  // A branch whose upstream has another name: pushing would change that other branch, so it is refused and explained.
  git(dir, 'switch', '-qc', 'feature', '--track', 'origin/main');
  commit('feature work');
  const e = await push(dir).then(() => '', (x) => String(x.message));
  check(/feature/.test(e) && /origin\/main/.test(e) && at('main') === mine3, 'a branch that follows another one is not pushed over it', e.slice(0, 300));
  git(dir, 'config', 'push.default', 'current');
  await push(dir);
  check(at('feature') === git(dir, 'rev-parse', 'HEAD') && at('main') === mine3, 'with push.default=current it is pushed under its own name');
  git(dir, 'config', '--unset', 'push.default');
  git(dir, 'switch', '-qc', 'local', '--track', 'feature');
  await push(dir);
  check(at('local') === git(dir, 'rev-parse', 'HEAD'), 'a branch that follows a local one goes to origin under its own name');
}

/** The update of a git copy, against a local remote: work that began while it pulled and built is not cut off. */
async function gitUpdate(): Promise<void> {
  const remote = path.join(base, 'update', 'remote.git');
  const seed = path.join(base, 'update', 'seed');
  const copy = path.join(base, 'update', 'app');
  mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  repo(seed, { 'version.txt': '1\n', 'package.json': '{"name":"x","version":"1.0.0"}\n', 'scripts/build.mjs': "import { appendFileSync } from 'node:fs';\nappendFileSync('builds.txt', 'built\\n');\n", '.gitignore': 'builds.txt\n' });
  git(seed, 'clone', '-q', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'clone', '-q', remote, copy);
  const release = (v: string) => (writeFileSync(path.join(seed, 'version.txt'), v), git(seed, 'commit', '-qam', `v${v.trim()}`), git(seed, 'push', '-q', 'origin', 'main'));
  const builds = () => (existsSync(path.join(copy, 'builds.txt')) ? readFileSync(path.join(copy, 'builds.txt'), 'utf8').split('\n').filter(Boolean).length : 0);
  const up = new Updater(copy, () => undefined);
  let stopped = 0;
  const stop = async () => void stopped++;
  release('2\n');
  const [r1, twice] = await Promise.all([up.apply(stop, () => undefined), up.apply(stop, () => undefined).then(() => '', (e) => String(e.message))]);
  check(/이미 업데이트 중/.test(twice), 'asked twice at once it is applied once', twice);
  check(r1.kind === 'restart' && builds() === 1 && stopped === 0, 'a git copy is pulled, built and restarted', JSON.stringify(r1));

  release('3\n');
  let calls = 0;
  const busyAfter = (n: number) => () => {
    if (++calls > n) throw new Error('작업이 돌기 시작했어요');
  };
  const e1 = await up.apply(stop, busyAfter(0)).then(() => '', (e) => String(e.message));
  check(/작업이 돌기/.test(e1) && builds() === 1 && up.info.unfinished === true, 'work that began during the pull stops it before the build', `${e1} builds=${builds()}`);
  calls = 0;
  const e2 = await up.apply(stop, busyAfter(1)).then(() => '', (e) => String(e.message));
  check(/작업이 돌기/.test(e2) && builds() === 2 && up.info.unfinished === true && up.info.error === e2, 'work that began during the build holds the restart back', `${e2} builds=${builds()}`);
  await up.check();
  check(up.info.behind === 0 && up.info.unfinished === true, 'the panel still offers to finish it');
  const r2 = await up.apply(stop, () => undefined);
  check(r2.kind === 'restart' && !up.info.unfinished && readFileSync(path.join(copy, 'version.txt'), 'utf8').trim() === '3', 'applying again finishes and restarts', JSON.stringify(r2));
  check((await up.apply(stop, () => undefined)).kind === 'none', 'and then there is nothing left to do');
}

// They share nothing (each has its own folder), so they run at once; names on the command line pick some of them.
const sections = { restores, leftOut, restoreOrder, atOnce, pluginLinks, keys, saves, deletedAgent, stuckMerge, foreignMerge, lateEdits, leftMerge, pushes, gitUpdate };
const picked = process.argv.slice(2);
await Promise.all(Object.entries(sections).map(([name, run]) => (picked.length && !picked.includes(name) ? undefined : section(name, run))));
for (let i = 0; i < 5; i++) {
  try {
    rmSync(base, { recursive: true, force: true });
    break;
  } catch {
    await sleep(300);
  }
}
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
