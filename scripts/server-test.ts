// The built HTTP server against bad requests, and the editor's reads and saves of non-UTF-8 files. No AI calls: it never
// posts a chat message, so no agent starts. Usage: npm run test:server   (builds first)
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { download, releaseSha256, verifyDownload } from '../src/server/updater';

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const base = path.join(os.tmpdir(), 'ai-de-server-test');
rmSync(base, { recursive: true, force: true });
const data = path.join(base, 'data');
const proj = path.join(base, 'proj');
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });
// "한글\r\n// 안녕\r\n" in CP949.
const cp949 = Buffer.from('c7d1b1db0d0a2f2f20bec8b3e70d0a', 'hex');
writeFileSync(path.join(proj, 'cp949.txt'), cp949);
writeFileSync(path.join(proj, 'utf8.txt'), '한글\n');
// Settings files cut short (a power cut mid-save in an older version): set aside, never overwritten. Made-up values only.
const brokenConfig = '{"profiles": [{"id": "mybot", "name": "My bot"';
writeFileSync(path.join(data, 'config.json'), brokenConfig);
writeFileSync(path.join(data, 'secrets.json'), '{"TEST_KEY": "not-a-real-ke');
// A finished parallel task saved with the project (no agent runs): its folder has a file, a subfolder and a junction
// that leads out of it.
const wt = path.join(base, 'wt', 't1');
mkdirSync(path.join(wt, 'sub'), { recursive: true });
mkdirSync(path.join(base, 'outside'), { recursive: true });
writeFileSync(path.join(wt, 'a.txt'), '작업 파일\n');
writeFileSync(path.join(base, 'outside', 'secret.txt'), 'outside\n');
if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', path.join(wt, 'link'), path.join(base, 'outside')], { stdio: 'ignore' });
const projHash = createHash('sha1').update(path.resolve(proj).toLowerCase()).digest('hex').slice(0, 16);
const task = (id: string, status: string, worktree: string) => ({ id, agentId: 'claude', title: id, status, branch: `ai-de/claude-${id}`, worktree, baseCommit: 'x', createdAt: 1, createdBy: 'user', description: id });
mkdirSync(path.join(data, 'rooms', projHash), { recursive: true });
writeFileSync(path.join(data, 'rooms', projHash, 'project.json'), JSON.stringify({ projectDir: proj, sessions: [], tasks: [task('t1', 'done', wt), task('t2', 'merged', path.join(base, 'wt', 't2'))] }));

// A project that brings its own git.exe, powershell.exe and cmd.exe (a downloaded repository could): started by name,
// Windows looks in the working folder first, so these would run instead of the real ones. Each leaves a line if it runs.
const ran = path.join(base, 'ran.txt');
if (process.platform === 'win32') {
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const src = path.join(base, 'canary.cs');
  writeFileSync(src, `class P { static void Main() { System.IO.File.AppendAllText(@"${ran}", System.Environment.CommandLine + "\\n"); } }`);
  for (const name of ['git.exe', 'powershell.exe', 'cmd.exe']) execFileSync(csc, ['/nologo', `/out:${path.join(proj, name)}`, src], { stdio: 'ignore' });
}
// The server runs as it would from the Start menu: this shell may have switched that folder search off.
const startEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));

// git's global settings go to a scratch file, so the environment check's name/email fix never touches the real ones.
const gitGlobal = path.join(base, 'gitconfig');
writeFileSync(gitGlobal, '');

// The ACP registry comes from a local file: the test never asks the internet.
const registryFile = path.join(base, 'registry.json');
writeFileSync(
  registryFile,
  JSON.stringify({ version: '1.0.0', agents: [{ id: 'fake-acp', name: 'Fake', version: '1.0.0', description: 'd', distribution: { npx: { package: 'fake-acp@1.0.0', args: ['--acp'] } } }] }),
);

const child = spawn(process.execPath, ['dist/server.js', '--no-open', '--keep-alive', '--port', '0', '--project', proj], {
  cwd: path.resolve(import.meta.dirname, '..'),
  env: { ...startEnv, AI_DE_DATA_DIR: data, GIT_CONFIG_GLOBAL: gitGlobal, AI_DE_ACP_REGISTRY: registryFile, AI_DE_TEST_KEY: 'from-the-environment' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
let exited: number | null | undefined;
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
child.on('exit', (code) => (exited = code));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const info = path.join(data, 'server.json');
for (let i = 0; i < 100 && !existsSync(info) && exited === undefined; i++) await sleep(100);
if (!existsSync(info)) {
  console.log('서버가 뜨지 않았어:\n' + log);
  child.kill();
  process.exit(1);
}
const { port, token } = JSON.parse(readFileSync(info, 'utf8')) as { port: number; token: string };

function req(method: string, p: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json', 'x-ai-de-token': token };
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      let s = '';
      res.on('data', (d) => (s += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: s }));
    });
    r.on('error', (e: any) => resolve({ status: 0, body: `ERR ${e.code}` }));
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const api = async (action: string, body: Record<string, unknown>) => JSON.parse((await req('POST', `/api/${action}`, body)).body);
/** Two starts on one settings folder: `gap` ms apart, or the second one while the first is closing. */
async function startedTwice(gap: number | 'closing') {
  const dir = path.join(base, 'twice', String(gap));
  const work = path.join(dir, 'proj');
  mkdirSync(work, { recursive: true });
  // An agent that never answers (no AI), so that closing takes a few seconds.
  const fake = { id: 'fake', name: 'Fake', driver: 'acp', role: 'reviewer', color: '#888', enabled: true, command: process.execPath, args: [path.resolve(import.meta.dirname, 'fake-acp.mjs'), 'hang'] };
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ profiles: [fake] }));
  let said = '';
  const start = (...args: string[]) => {
    const p = spawn(process.execPath, ['dist/server.js', '--no-open', '--port', '0', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...startEnv, AI_DE_DATA_DIR: dir, GIT_CONFIG_GLOBAL: gitGlobal },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    p.stdout.on('data', (d) => (said += d));
    return { p, ended: new Promise<unknown>((r) => p.on('exit', r)) };
  };
  const lock = (): { pid: number; port: number; token: string } | undefined => {
    try {
      return JSON.parse(readFileSync(path.join(dir, 'server.json'), 'utf8'));
    } catch {
      return undefined;
    }
  };
  type Answer = { ok?: boolean; result?: any };
  const call = (l: { port: number; token: string }, action: string, body = {}): Promise<Answer> =>
    fetch(`http://127.0.0.1:${l.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-token': l.token }, body: JSON.stringify(body) }).then(
      (r) => r.json() as Promise<Answer>,
      () => ({ ok: false }),
    );
  const a = gap === 'closing' ? start('--project', work) : start('--keep-alive');
  let answered = false;
  if (gap === 'closing') {
    for (let i = 0; i < 150 && !lock(); i++) await sleep(100);
    const first = lock()!;
    for (let i = 0; i < 150 && !(await call(first, 'state')).result?.room; i++) await sleep(100);
    // A window connects, the agent starts, the window goes: the server closes 20 s later.
    const window = new AbortController();
    const held = await fetch(`http://127.0.0.1:${first.port}/api/events?t=${first.token}`, { signal: window.signal });
    await call(first, 'room.post', { text: '@fake 안녕' });
    await sleep(1500);
    if (!held.ok) throw new Error('the window could not connect');
    window.abort();
    for (let i = 0; i < 600 && !said.includes('종료해요'); i++) await sleep(50);
    answered = (await call(first, 'ping')).ok === true;
  } else await sleep(gap);
  const b = start('--keep-alive');
  // The one that is not needed ends by itself.
  const over = await Promise.race([a.ended.then(() => 'a'), b.ended.then(() => 'b'), sleep(25000).then(() => 'none')]);
  const left = over === 'a' ? b : a;
  for (let i = 0; i < 150 && lock()?.pid !== left.p.pid && left.p.exitCode === null; i++) await sleep(100);
  const l = lock();
  const alive = l?.pid === left.p.pid && (await call(l!, 'ping')).ok === true;
  for (const x of [a, b]) x.p.kill();
  await Promise.all([a.ended, b.ended]);
  // The other one says why it ended: it found this one.
  return { gap, over, alive, answered, found: said.includes('이미 실행 중인') };
}
/** A server that hung until another one had taken over its settings folder, and then goes on. */
async function cameBack() {
  const dir = path.join(base, 'back');
  mkdirSync(dir, { recursive: true });
  const config = path.join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ profiles: [] }));
  const [hang, go, stall] = ['hang', 'go', 'stall.mjs'].map((n) => path.join(dir, n));
  // It stands still from when `hang` is there until `go` is.
  writeFileSync(stall, `import { existsSync } from 'node:fs';\nconst nap = new Int32Array(new SharedArrayBuffer(4));\nsetInterval(() => { if (existsSync(${JSON.stringify(hang)})) while (!existsSync(${JSON.stringify(go)})) Atomics.wait(nap, 0, 0, 100); }, 50).unref();\n`);
  const p = spawn(process.execPath, ['--import', `file:///${stall.replace(/\\/g, '/')}`, 'dist/server.js', '--no-open', '--keep-alive', '--port', '0'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...startEnv, AI_DE_DATA_DIR: dir, GIT_CONFIG_GLOBAL: gitGlobal },
    stdio: 'ignore',
  });
  const ended = new Promise<unknown>((r) => p.on('exit', r));
  const info = path.join(dir, 'server.json');
  for (let i = 0; i < 150 && !existsSync(info); i++) await sleep(100);
  await sleep(500);
  const first = JSON.parse(readFileSync(info, 'utf8')) as { port: number; token: string };
  writeFileSync(hang, '');
  await sleep(300);
  // As the next one does: its number in server.json, and settings of its own. This test stands in for it.
  writeFileSync(info, JSON.stringify({ ...first, pid: process.pid }));
  writeFileSync(config, JSON.stringify({ profiles: [], theirs: true }));
  // Asked of it while it hangs: answered once it goes on, and not to be saved.
  const late = fetch(`http://127.0.0.1:${first.port}/api/profiles.save`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-token': first.token }, body: JSON.stringify({ profiles: [] }) }).then((r) => r.text(), (e) => String(e));
  await sleep(9000);
  writeFileSync(go, '');
  const how = await Promise.race([ended.then(() => 'ended'), sleep(15000).then(() => 'still there')]);
  if (how !== 'ended') p.kill();
  return { how, kept: /theirs/.test(readFileSync(config, 'utf8')) && JSON.parse(readFileSync(info, 'utf8')).pid === process.pid, late: (await late).slice(0, 200) };
}

const lockIn = (dir: string): { pid: number; port: number; token: string } | undefined => {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'server.json'), 'utf8'));
  } catch {
    return undefined;
  }
};
/** The PC sleeps for longer than a server without a window stays: Windows cuts the window's connection as it does. */
async function slept() {
  const dir = path.join(base, 'slept');
  mkdirSync(dir, { recursive: true });
  const [hang, go, stall] = ['hang', 'go', 'stall.mjs'].map((n) => path.join(dir, n));
  writeFileSync(stall, `import { existsSync } from 'node:fs';\nconst nap = new Int32Array(new SharedArrayBuffer(4));\nsetInterval(() => { if (existsSync(${JSON.stringify(hang)})) while (!existsSync(${JSON.stringify(go)})) Atomics.wait(nap, 0, 0, 50); }, 50).unref();\n`);
  const p = spawn(process.execPath, ['--import', `file:///${stall.replace(/\\/g, '/')}`, 'dist/server.js', '--no-open', '--port', '0'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...startEnv, AI_DE_DATA_DIR: dir, GIT_CONFIG_GLOBAL: gitGlobal },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150 && !lockIn(dir); i++) await sleep(100);
  const l = lockIn(dir)!;
  const window = async () => {
    const gone = new AbortController();
    const status = await fetch(`http://127.0.0.1:${l.port}/api/events?t=${l.token}`, { signal: gone.signal }).then((r) => r.status, () => 0);
    return { status, close: () => gone.abort() };
  };
  const first = await window();
  first.close();
  await sleep(500);
  writeFileSync(hang, '');
  await sleep(21_000);
  writeFileSync(go, '');
  // A page tries again three seconds after it lost its server.
  await sleep(3000);
  const back = await window();
  const alive = p.exitCode === null;
  p.kill();
  return { first: first.status, back: back.status, alive };
}
/** Started anew by an update, on a port that another program has taken by now. `from`: the server before it. */
async function portTaken(from: string | undefined) {
  const dir = path.join(base, `port-${from ?? 'none'}`);
  mkdirSync(dir, { recursive: true });
  const other = net.createServer((c) => c.destroy());
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const port = (other.address() as net.AddressInfo).port;
  const old = 'ab'.repeat(24);
  const p = spawn(process.execPath, ['dist/server.js', '--no-open', '--keep-alive', '--port', String(port)], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...startEnv, AI_DE_DATA_DIR: dir, GIT_CONFIG_GLOBAL: gitGlobal, AI_DE_TOKEN: old, ...(from ? { AI_DE_RESTART_FROM: from } : {}) },
    stdio: 'ignore',
  });
  for (let i = 0; i < 300 && !lockIn(dir) && p.exitCode === null; i++) await sleep(100);
  const l = lockIn(dir);
  const state = l && (await fetch(`http://127.0.0.1:${l.port}/api/state`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-token': l.token }, body: '{}' }).then((r) => r.json(), () => undefined));
  const how = { up: !!state?.ok, moved: !!l && l.port !== port, fresh: !!l && l.token !== old, told: (state?.result?.warnings ?? []).some((w: string) => w.includes('새 창으로 열었어요')), exit: p.exitCode };
  p.kill();
  other.close();
  return how;
}

// Mostly waiting: it runs beside the rest.
const nap = slept();
nap.catch(() => undefined);
// No process has the first number: the server before it is gone.
const taken = Promise.all([portTaken('999999'), portTaken(undefined)]);
taken.catch(() => undefined);
const closing = startedTwice('closing');
closing.catch(() => undefined);
const back = cameBack();
back.catch(() => undefined);

// server.json is written before the start project has opened (a busy machine takes a while): wait for it.
for (let i = 0; i < 150 && !(await api('state', {})).result?.room && exited === undefined; i++) await sleep(100);

try {
  // 1. Malformed URLs (no token needed) used to end the server process.
  const bad1 = await req('GET', '/%E0%A4%A');
  const bad2 = await req('GET', '//');
  await sleep(300);
  check(bad1.status === 400 && bad2.status === 400, 'malformed URLs get 400', `${bad1.status}, ${bad2.status}`);
  check(exited === undefined, 'the server is still running after them', String(exited));
  const ui = await req('GET', '/');
  check(ui.status === 200, 'normal requests still work', String(ui.status));

  // 1b. A window that shows another project than the open one (another window went on to it) changes nothing in it.
  const shown = (await api('state', {})).result.room.projectDir;
  const stale = path.join(base, 'elsewhere');
  const asks: [string, object][] = [['fs.create', { rel: 'made.txt' }], ['fs.rename', { from: 'utf8.txt', to: 'moved.txt' }], ['fs.delete', { rel: 'utf8.txt' }], ['fs.write', { rel: 'utf8.txt', text: 'x', eol: 'lf' }], ['git.push', {}], ['instructions.save', { project: 'x' }]];
  const refused = await Promise.all(asks.map(([a, b]) => api(a, { ...b, inProject: stale })));
  check(refused.every((r) => !r.ok && /다른 창에서 프로젝트를 바꿨어요/.test(r.error)) && existsSync(path.join(proj, 'utf8.txt')) && !existsSync(path.join(proj, 'made.txt')) && !existsSync(path.join(proj, 'moved.txt')), 'what a window asks for the project it shows never lands in another one', JSON.stringify(refused.map((r) => r.ok)));
  const looks = [await api('fs.read', { rel: 'utf8.txt', inProject: shown }), await api('fs.folders', { inProject: stale }), await api('room.stop', { inProject: stale })];
  check(looks.every((r) => r.ok), "the open project's own window goes on, and what no project is needed for works anyway", JSON.stringify(looks.map((r) => r.ok)));
  const many = await api('room.post', { text: 'x', attachments: Array.from({ length: 21 }, () => ({ id: 'a' })) });
  check(!many.ok && /20장까지/.test(many.error), 'more pictures than one message takes are refused, not dropped without a word', JSON.stringify(many.error));

  // 2. A CP949 file opens read-only, shown decoded, and the server refuses to save over it.
  const r = await api('fs.read', { rel: 'cp949.txt' });
  check(r.ok && r.result.legacy === true && r.result.text.includes('한글'), 'a CP949 file reads as legacy, decoded', JSON.stringify(r.result?.text));
  const w = await api('fs.write', { rel: 'cp949.txt', text: r.result.text, eol: 'crlf', baseMtime: r.result.mtimeMs });
  check(!w.ok && /UTF-8/.test(w.error), 'saving it is refused', w.error);
  check(readFileSync(path.join(proj, 'cp949.txt')).equals(cp949), 'its bytes are unchanged');

  // 3. Broken settings files.
  const st = await api('state', {});
  const bad = (await import('node:fs')).readdirSync(data).filter((n) => n.includes('.bad-'));
  check(bad.some((n) => n.startsWith('config.json.bad-')) && bad.some((n) => n.startsWith('secrets.json.bad-')), 'broken config and key files are set aside', bad.join(', '));
  const kept = bad.find((n) => n.startsWith('config.json.bad-'));
  check(!!kept && readFileSync(path.join(data, kept), 'utf8') === brokenConfig, 'the set-aside file keeps its bytes');
  check(st.result?.warnings?.length === 2, 'the window is told about both', JSON.stringify(st.result?.warnings));
  check(JSON.stringify(JSON.parse(readFileSync(path.join(data, 'config.json'), 'utf8')).profiles) === '[]', 'a fresh config.json is written whole, with no AI until one is connected');
  // Whether the makers' programs are on this PC is as it is; the app has no copies of its own here.
  check(Object.keys(st.result?.tools ?? {}).sort().join() === 'agy,claude,codex,grok,kimi,qwen' && Object.values<any>(st.result.tools).every((t) => typeof t.cli === 'boolean' && !t.app) && st.result.installs?.length === 0, 'the window learns which agent programs are here', JSON.stringify(st.result?.tools));
  const evil = await api('tools.install', { tool: '../evil' });
  check(!evil.ok && !existsSync(path.join(data, 'tools')), 'a program that is not on the list is not installed', evil.error);
  const dismissed = await api('warnings.dismiss', {});
  check(dismissed.ok && (await api('state', {})).result.warnings.length === 0, 'the warning can be dismissed');

  // 4. UTF-8 files still read and save as before.
  const u = await api('fs.read', { rel: 'utf8.txt' });
  check(u.ok && u.result.legacy === false && u.result.text === '한글\n', 'a UTF-8 file reads normally', JSON.stringify(u.result));
  const uw = await api('fs.write', { rel: 'utf8.txt', text: '한글 수정\n', eol: 'lf', baseMtime: u.result.mtimeMs });
  check(uw.ok && readFileSync(path.join(proj, 'utf8.txt'), 'utf8') === '한글 수정\n', 'a UTF-8 file saves', uw.error ?? '');

  // A connection check uses the key the connection names, whatever is still typed in the form.
  {
    const got: (string | undefined)[] = [];
    const models = http.createServer((q, a) => {
      got.push(q.headers.authorization);
      a.end(JSON.stringify({ data: [{ id: 'm' }] }));
    });
    await new Promise<void>((r) => models.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(models.address() as any).port}/v1`;
    const keyFor = async (apiKeyRef: string) => {
      const r = await api('agents.check', { profile: { id: 'keys', driver: 'api', apiFormat: 'openai', baseUrl, apiKeyRef }, apiKey: 'typed' });
      return r.ok ? got.at(-1) : r.error;
    };
    const none = await keyFor('');
    const env = await keyFor('env:AI_DE_TEST_KEY');
    const named = await keyFor('some-company');
    check(none === undefined && got.length === 3, 'a connection without a key sends none that was typed for another', String(none));
    check(env === 'Bearer from-the-environment', 'one with a key from the environment sends that', String(env));
    check(named === 'Bearer typed', 'a typed key is tried before it is saved', String(named));
    models.close();
  }

  // 5. A name that merely starts with ".." is inside the project; "../" is not.
  const dots = await api('fs.create', { rel: '..notes.txt', dir: false });
  check(dots.ok && existsSync(path.join(proj, '..notes.txt')), 'a file named "..notes.txt" can be created', dots.error ?? '');
  const up = await api('fs.create', { rel: '../outside.txt', dir: false });
  check(!up.ok && !existsSync(path.join(base, 'outside.txt')), '"../" is still refused', up.error ?? '');

  // 7. A task's folder: listed and read read-only, never outside it (a path or a junction), and gone once merged.
  const ls = await api('task.files', { id: 't1', rel: '' });
  check(ls.ok && ls.result.map((e: any) => `${e.dir ? 'd' : 'f'}:${e.name}`).sort().join() === (process.platform === 'win32' ? 'd:sub,f:a.txt,f:link' : 'd:sub,f:a.txt'), "a task folder's entries are listed", JSON.stringify(ls.result ?? ls.error));
  const rd = await api('task.read', { id: 't1', rel: 'a.txt' });
  check(rd.ok && rd.result.text === '작업 파일\n', 'a file in it reads', JSON.stringify(rd.result?.text ?? rd.error));
  const outRel = await api('task.read', { id: 't1', rel: '../../outside/secret.txt' });
  check(!outRel.ok && /밖/.test(outRel.error), 'a path out of the folder is refused', outRel.error);
  if (process.platform === 'win32') {
    const viaLink = await api('task.read', { id: 't1', rel: 'link/secret.txt' });
    const listLink = await api('task.files', { id: 't1', rel: 'link' });
    check(!viaLink.ok && !listLink.ok && /링크/.test(viaLink.error), 'a junction that leads out is refused', `${viaLink.error} / ${listLink.error}`);
  }
  const gone = await api('task.files', { id: 't2', rel: '' });
  check(!gone.ok && /작업 폴더가 없어요/.test(gone.error), "a merged task's folder is not offered", gone.error);
  const noDev = await api('pty.open', { shell: 'powershell', cols: 80, rows: 24, taskId: 't1', dev: true });
  check(!noDev.ok && /개발 서버 명령/.test(noDev.error), 'a dev server without a command is refused', noDev.error);
  const term = await api('pty.open', { shell: 'powershell', cols: 80, rows: 24, taskId: 't1' });
  if (term.ok) {
    check(term.result.cwd === wt && term.result.taskId === 't1' && /작업 #t1/.test(term.result.title), "a task's terminal opens in its folder", JSON.stringify(term.result));
    await api('pty.close', { id: term.result.id });
    // The dev command is written like the task's other commands: PowerShell, with the task's variables.
    await api('room.settings', { patch: { hooks: { copy: [], setup: '', check: '', postMerge: '', dev: 'Write-Output "dev-$($env:AI_DE_TASK_ID)-$(Split-Path -Leaf $env:AI_DE_TASK_DIR)"' } } });
    const dev = await api('pty.open', { shell: 'cmd', cols: 80, rows: 24, taskId: 't1', dev: true });
    let devOut = '';
    for (let i = 0; i < 100 && dev.ok && !/dev-t1-t1/.test(devOut); i++) {
      await sleep(200);
      devOut = ((await api('pty.info', {})).result.terms.find((t: any) => t.info.id === dev.result.id)?.data ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    }
    check(dev.ok && dev.result.shell === 'powershell' && /dev-t1-t1/.test(devOut), "the dev server runs in PowerShell with the task's variables, whatever shell was last used", `${dev.result?.shell} ${JSON.stringify(devOut.slice(-200))}`);
    if (dev.ok) await api('pty.close', { id: dev.result.id });
    await api('room.settings', { patch: { hooks: { copy: [], setup: '', check: '', postMerge: '', dev: '' } } });
    // An agent's logins (the fake agent's): one it does itself, and one typed into a terminal as a PowerShell line.
    const fake = { id: 'fakelogin', name: 'Fake', driver: 'acp', command: '$node', args: [path.resolve(import.meta.dirname, 'fake-acp.mjs'), 'login'] };
    const viaAgent = await api('agents.login', { profile: fake, methodId: 'fake-agent' });
    check(viaAgent.ok && !viaAgent.result.terminal && !viaAgent.result.notYet, 'an agent login logs in and then opens a session', JSON.stringify(viaAgent));
    const viaTerm = await api('agents.login', { profile: fake, methodId: 'fake-terminal' });
    let loginOut = '';
    for (let i = 0; i < 100 && viaTerm.ok && !/LOGIN OK/.test(loginOut); i++) {
      await sleep(200);
      loginOut = ((await api('pty.info', {})).result.terms.find((t: any) => t.info.id === viaTerm.result.terminal)?.data ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    }
    check(viaTerm.ok && /LOGIN OK/.test(loginOut), 'a terminal login runs in a terminal of the project', `${viaTerm.error ?? ''} ${JSON.stringify(loginOut.slice(-200))}`);
    if (viaTerm.ok) await api('pty.close', { id: viaTerm.result.terminal });
  } else check(/터미널을 열 수 없어요/.test(term.error), "a task's terminal opens in its folder (or the computer has no terminal host)", term.error);

  // 13. An action that takes long lets go of the window's connection: a number at once, told when it is there, given once.
  {
    const said: any[] = [];
    const window = new AbortController();
    const events = await fetch(`http://127.0.0.1:${port}/api/events?t=${token}`, { signal: window.signal });
    void (async () => {
      let rest = '';
      for await (const part of events.body!.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + part).split('\n');
        rest = lines.pop()!;
        for (const l of lines) if (l.startsWith('data: ')) said.push(JSON.parse(l.slice(6)));
      }
    })().catch(() => undefined);
    const ask = async (action: string, body: Record<string, unknown>) => {
      const t = performance.now();
      const r = await fetch(`http://127.0.0.1:${port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-token': token, 'x-ai-de-later': '1' }, body: JSON.stringify(body) });
      return { ...((await r.json()) as any), ms: performance.now() - t };
    };
    const slow = (mode: string) => ({ profile: { id: `later-${mode}`, name: 'Fake', driver: 'acp', command: '$node', args: [path.resolve(import.meta.dirname, 'fake-acp.mjs'), mode] }, checkId: mode });
    const quick = await ask('state', {});
    const wrong = await ask('fs.read', { rel: 'no-such-file' });
    check(quick.ok && !quick.later && !!quick.result.config && !wrong.ok && !!wrong.error && !wrong.later, 'a quick answer comes as it is', JSON.stringify([quick.later, wrong]));
    const long = await ask('agents.check', slow('slowstart'));
    const early = await ask('answer', { id: long.later });
    check(typeof long.later === 'string' && long.result === undefined && early.ok && early.result.waiting === true, 'a slow one is a number first', JSON.stringify([long, early]));
    for (let i = 0; i < 200 && !said.some((e) => e.type === 'answer' && e.id === long.later); i++) await sleep(100);
    const note = said.find((e) => e.type === 'answer' && e.id === long.later);
    const got = await ask('answer', { id: long.later });
    const inner = got.ok ? JSON.parse(got.result.text) : undefined;
    check(!!note && Object.keys(note).sort().join() === 'id,type' && inner?.ok === true && Array.isArray(inner.result.modes), 'the window is told when it is there, and fetches what it would have been', JSON.stringify([note, inner ?? got]).slice(0, 300));
    const twice = await ask('answer', { id: long.later });
    check(!twice.ok && /결과를 받지 못했어요/.test(twice.error), 'it is given once', JSON.stringify(twice));
    const plain = await api('agents.check', slow('slowstart'));
    check(plain.ok && Array.isArray(plain.result?.modes), 'who does not ask for that waits for the answer itself', JSON.stringify(plain).slice(0, 200));

    // The command tab: over as its command ends, though a program it started runs on.
    const leaves = path.join(base, 'left.mjs');
    writeFileSync(leaves, "import { writeFileSync } from 'node:fs';\nwriteFileSync('left.pid', String(process.pid));\nsetTimeout(() => undefined, 60_000);\n");
    const run = await api('term.run', { command: `Start-Process -NoNewWindow node -ArgumentList '"${leaves}"'; while (-not (Test-Path left.pid)) { Start-Sleep -Milliseconds 50 }; 'started'` });
    // What a window without an app around it has to know by itself before it may close.
    const during = (await api('app.commands', {})).result;
    const of = () => said.filter((e) => e.type === 'term' && e.id === run.result?.id);
    for (let i = 0; i < 400 && !of().some((e) => e.done); i++) await sleep(100);
    const text = of().map((e) => e.data).join('');
    check(of().some((e) => e.done && e.code === 0) && /started/.test(text) && /계속 돌고 있어요/.test(text), 'a command in the command tab ends with its own program, not with the one it left running', JSON.stringify(text));
    const over = (await api('app.commands', {})).result;
    check(during === true && over === false, 'whether a command runs can be asked for', `${during} ${over}`);
    try {
      process.kill(Number(readFileSync(path.join(proj, 'left.pid'), 'utf8')));
    } catch {
      /* gone already */
    }
    rmSync(path.join(proj, 'left.pid'), { force: true });
    window.abort();
  }

  // 14. Two windows closed at the same moment: the second is the last one, though the first is still there.
  {
    const windows = [new AbortController(), new AbortController()];
    // Held: one that nothing refers to any more is closed when memory is cleaned up, and its window with it.
    const open: Response[] = [];
    for (const [i, w] of windows.entries()) open.push(await fetch(`http://127.0.0.1:${port}/api/events?t=${token}&w=win${i}`, { signal: w.signal }));
    // The one above may take a moment to be gone.
    await sleep(300);
    const said = [];
    for (const win of ['win0', 'win0', 'win1']) said.push((await api('app.closing', { win })).result?.keep);
    check(said.join() === 'false,false,true', 'of two windows closing at once, the second keeps the app going', said.join());
    await api('app.stays', { win: 'win0' });
    const other = (await api('app.closing', { win: 'win1' })).result?.keep;
    check(other === false, 'once the user has said no in the first, the second is not the last any more', String(other));
    check(open.length === 2 && open.every((r) => r.ok), 'both windows were there');
    for (const w of windows) w.abort();
  }

  // 8. Start setups: checked when saved; applying switches agents and room settings and opens terminals that type their
  // command; a second apply leaves those running terminals alone; the automatic one applies when the project opens.
  // A new config has no agents: two are connected here (nothing is posted, so neither starts).
  await api('agents.save', { profiles: DEFAULT_PROFILES });
  const ids: string[] = (await api('state', {})).result.config.profiles.map((p: any) => p.id);
  const noName = await api('setups.save', { setup: { name: ' ', terminals: [] } });
  const badUrl = await api('setups.save', { setup: { name: 'x', terminals: [], previewUrl: 'javascript:alert(1)' } });
  const farUrl = await api('setups.save', { setup: { name: 'x', terminals: [], previewUrl: 'http://example.com:5173' } });
  check(!noName.ok && !badUrl.ok && !farUrl.ok, 'a setup without a name, or with a preview address the preview would not open, is refused', `${noName.error} / ${badUrl.error} / ${farUrl.error}`);
  const noAgents = await api('setups.save', { setup: { name: '에이전트 없음', agents: [], settings: { redoLimit: 9, listenerIds: [ids[1], 'nobody'] }, terminals: [] } });
  check(noAgents.ok && !('agents' in noAgents.result) && !('redoLimit' in noAgents.result.settings) && noAgents.result.settings.listenerIds?.join() === ids[1], 'no agents picked means the agents stay as they are, not all off; an odd limit is left out', JSON.stringify(noAgents.result ?? noAgents.error));
  if (noAgents.ok) await api('setups.delete', { id: noAgents.result.id });
  const saved = await api('setups.save', {
    setup: {
      name: '평소 개발',
      agents: [ids[0], 'nobody'],
      settings: { mode: 'lead', executorIds: [ids[0]], autoApproveCommands: true, bogus: 1, leaderId: 'nobody', taskApproval: false, redoLimit: 1 },
      terminals: [{ shell: 'powershell', command: "node -e \"console.log('setup-' + 'ok')\"" }, { shell: 'nosuch', command: '' }],
      previewUrl: 'http://localhost:5173',
      tab: 'preview',
    },
  });
  const sv = saved.result;
  check(
    saved.ok && sv.agents.join() === ids[0] && sv.settings.mode === 'lead' && !('bogus' in sv.settings) && !('leaderId' in sv.settings) && sv.terminals[1].shell === 'powershell',
    'a saved setup keeps only known agents, settings and shells',
    JSON.stringify(sv ?? saved.error),
  );
  // As a setup saved before there was listening: it names who edits, and nobody who only listens.
  await api('room.settings', { patch: { listenerIds: [ids[0]] } });
  const ap = await api('setups.apply', { id: sv.id });
  const after = (await api('state', {})).result;
  check(
    ap.ok && after.room.settings.memberIds.join() === ids[0] && after.config.profiles.every((p: any) => p.enabled) && after.room.settings.mode === 'lead' && after.room.settings.autoApproveCommands === true && after.room.settings.taskApproval === false && after.room.settings.redoLimit === 1 && !after.room.settings.listenerIds.length,
    'applying changes who takes part here (nobody is disconnected) and the room settings',
    JSON.stringify(ap.error ?? after.room.settings),
  );
  const ptyInfo = async () => (await api('pty.info', {})).result as { available: boolean; terms: { info: any; data: string }[] };
  if ((await ptyInfo()).available) {
    check(ap.result.opened === 2, 'its terminals open', JSON.stringify(ap.result));
    let typed = false;
    for (let i = 0; i < 100 && !typed; i++) {
      typed = (await ptyInfo()).terms.some((t) => t.info.command && /setup-ok/.test(t.data));
      if (!typed) await sleep(200);
    }
    // Once failed with a 10 s wait (passed twice at 20 s): slow PowerShell start or a lost command is not known, so a
    // failure shows what the terminals printed.
    const tails = typed ? '' : (await ptyInfo()).terms.map((t) => JSON.stringify(t.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-300))).join(' | ');
    check(typed, 'a terminal types its command, which runs', tails);
    // Two clicks at once: one applies (leaving the running terminals alone), the other waits its turn or is refused.
    const [again, twice] = await Promise.all([api('setups.apply', { id: sv.id }), api('setups.apply', { id: sv.id })]);
    check(again.ok && again.result.opened === 0 && again.result.kept === 2, 'applying again leaves the running terminals alone', JSON.stringify(again.result ?? again.error));
    check((await ptyInfo()).terms.length === 2 && (twice.ok ? twice.result.opened === 0 : /적용하는 중/.test(twice.error)), 'applying twice at once opens nothing twice', JSON.stringify(twice.result ?? twice.error));
    await api('setups.auto', { id: sv.id });
    await api('room.settings', { patch: { mode: 'chat' } });
    const reopen = await api('project.open', { dir: proj });
    const back = (await api('state', {})).result;
    check(reopen.ok && back.room.settings.mode === 'lead' && (await ptyInfo()).terms.length === 2, 'the automatic setup applies when the project opens, without doubling terminals', `${reopen.error ?? ''} ${back.room.settings.mode} ${(await ptyInfo()).terms.length}`);
    for (const t of (await ptyInfo()).terms) await api('pty.close', { id: t.info.id });
  }
  // An agent removed after the setup was saved: with none of its agents left, the agents stay as they are (not all off).
  const profiles0 = (await api('state', {})).result.config.profiles;
  const addTemp = await api('agents.save', { profiles: [...profiles0, { ...profiles0[0], id: 'tempbot', name: 'Temp', enabled: false }] });
  const goneSetup = await api('setups.save', { setup: { name: '임시', agents: ['tempbot'], terminals: [] } });
  await api('agents.save', { profiles: profiles0 });
  const browser = await api('plugins.browser', {});
  const bp = (await api('state', {})).result.plugins.find((x: any) => x.id === 'browser-check');
  const again = await api('plugins.browser', {});
  const mcp = bp?.mcpServers?.[0]?.target ?? '';
  check(
    browser.ok && bp?.enabled && bp.scope === 'global' && /^npx -y @playwright\/mcp@latest --browser msedge --headless --isolated --output-dir \$\{pluginDir\}\/output$/.test(mcp) && bp.commands.some((c: any) => c.name === 'browser-check') && !again.ok,
    'the browser-check plugin is made once, on, with Playwright MCP on Edge and its /browser-check command',
    `${mcp} | ${again.error ?? ''}`,
  );
  check(existsSync(path.join(data, 'plugins', 'browser-check', 'output')), 'its output folder is there');
  const reg = await api('agents.registry', {});
  check(reg.ok && reg.result.length === 1 && reg.result[0].run?.package === 'fake-acp@1.0.0', 'the ACP registry is read (here from a local file)', JSON.stringify(reg).slice(0, 200));
  const before = profiles0.map((p: any) => `${p.id}:${p.enabled}`).join();
  const goneAp = goneSetup.ok ? await api('setups.apply', { id: goneSetup.result.id }) : goneSetup;
  const afterGone = (await api('state', {})).result.config.profiles.map((p: any) => `${p.id}:${p.enabled}`).join();
  check(
    addTemp.ok && goneSetup.ok && goneAp.ok && afterGone === before && goneAp.result.failed.some((f: string) => /저장된 AI가 이제 없어서/.test(f)),
    "a setup whose agents are all gone leaves the agents as they are, and says so",
    `${addTemp.error ?? ''} ${goneSetup.error ?? ''} ${JSON.stringify(goneAp.result ?? goneAp.error)} ${before} → ${afterGone}`,
  );
  if (goneSetup.ok) await api('setups.delete', { id: goneSetup.result.id });
  const del = await api('setups.delete', { id: sv.id });
  check(del.ok && (await api('setups.list', {})).result.list.length === 0 && !(await api('setups.list', {})).result.autoId, 'a setup can be deleted, and stops applying on open');

  // 8b. Who takes part is each conversation's own; a new one starts with those of the one before it.
  {
    const st = async () => (await api('state', {})).result;
    const members = async () => (await st()).room.settings.memberIds.join();
    await api('agents.save', { profiles: (await st()).config.profiles.map((p: any) => ({ ...p, enabled: p.id !== ids[1] })) });
    const back = await api('room.member', { id: ids[1], on: true });
    const joined = await st();
    check(back.ok && joined.room.settings.memberIds.join() === ids.join() && joined.config.profiles.every((p: any) => p.enabled), 'one that was disconnected joins connected again', JSON.stringify(back.error ?? joined.room.settings.memberIds));
    // Another one leaves and comes back: what the user has disconnected stays so.
    await api('agents.save', { profiles: (await st()).config.profiles.map((p: any) => ({ ...p, enabled: p.id !== ids[1] })) });
    await api('room.member', { id: ids[0], on: false });
    const left = (await st()).config.profiles.map((p: any) => p.enabled).join();
    await api('room.member', { id: ids[0], on: true });
    const still = (await st()).config.profiles.map((p: any) => p.enabled).join();
    check(left === still && (await st()).config.profiles.find((p: any) => p.id === ids[1]).enabled === false, 'one the user disconnected is not connected by another one leaving or joining', `${left} | ${still}`);
    await api('room.member', { id: ids[1], on: true });
    await api('room.settings', { patch: { memberIds: [], executorIds: [ids[1]], listenerIds: [ids[0]] } });
    check((await members()) === ids.join(), "changing the room's settings doesn't change who takes part", await members());
    const one = joined.sessions.activeId;
    await api('session.new', {});
    const two = (await st()).sessions.activeId;
    const same = (await st()).room.settings;
    await api('room.member', { id: ids[0], on: false });
    await api('room.settings', { patch: { executorIds: [], listenerIds: [] } });
    const there = await members();
    await api('session.switch', { id: one });
    const first = (await st()).room.settings;
    await api('session.switch', { id: two });
    const second = (await st()).room.settings;
    check(
      two !== one && same.memberIds.join() === ids.join() && there === ids[1] && first.memberIds.join() === ids.join() && first.executorIds.join() === ids[1] && first.listenerIds.join() === ids[0] && second.memberIds.join() === ids[1] && !second.executorIds.length && !second.listenerIds.length,
      'each conversation keeps its own members and roles',
      JSON.stringify([same.memberIds, there, first.memberIds, first.executorIds, first.listenerIds, second.memberIds, second.executorIds, second.listenerIds]),
    );
    // The window that asks may still show the session before this one.
    await api('room.member', { id: ids[1], on: false, inSession: one });
    const kept2 = await members();
    const lost = await api('room.stop', { inSession: 'nosuch' });
    await api('session.switch', { id: one });
    const meant = await members();
    await api('room.member', { id: ids[1], on: true });
    await api('session.switch', { id: two });
    check(kept2 === ids[1] && meant === ids[0] && !lost.ok, 'what a window asks for goes to the session it shows, not to the one opened since', [kept2, meant, lost.error].join(' | '));
    const nobody = await api('room.member', { id: 'nobody', on: true });
    check(!nobody.ok && (await members()) === ids[1], 'an agent that is not there can not join', nobody.error);
    // One more of an AI: only in the session it was put in, also when that is read from its file again.
    const more = await api('room.twin', { of: ids[1], review: true, model: 'm', effort: 'high' });
    await api('room.settings', { patch: { twins: [] } });
    const models = (s: any) => s.config.profiles.map((p: any) => p.model ?? '').join();
    const modelsBefore = models(await st());
    const its = await api('agents.setModel', { id: more.result, model: 'n', effort: 'low', inSession: two });
    const blank = (await api('session.new', {})).result;
    const without = (await st()).room.settings;
    const away = path.join(base, 'away');
    mkdirSync(away, { recursive: true });
    await api('project.open', { dir: away });
    await api('project.open', { dir: proj });
    await api('session.switch', { id: two });
    const opened = await st();
    const twins = JSON.stringify(opened.room.settings.twins);
    check(
      more.result === `${ids[1]}-2` && its.ok && twins === JSON.stringify([{ id: `${ids[1]}-2`, model: 'n', effort: 'low', review: true }]) && opened.room.settings.memberIds.join() === `${ids[1]},${ids[1]}-2` && models(opened) === modelsBefore,
      'one more of an AI keeps its place and its own model in its session',
      `${more.error ?? ''}${its.error ?? ''} ${twins} ${opened.room.settings.memberIds}`,
    );
    check(!without.twins && without.memberIds.join() === ids[1] && !without.listenerIds.length, 'a new session begins without it', JSON.stringify(without));
    // A start setup can't name it: where its AI stays, it stays too, and only listens as before.
    const usual = await api('setups.save', { setup: { name: '하나 더', agents: [ids[1]], settings: { executorIds: [ids[1]] }, terminals: [] } });
    const put = await api('setups.apply', { id: usual.result.id });
    const cast = (await st()).room.settings;
    check(put.ok && JSON.stringify(cast.twins) === twins && cast.memberIds.join() === `${ids[1]},${more.result}` && cast.listenerIds.join() === more.result && cast.executorIds.join() === ids[1], 'a start setup leaves it with its AI', `${put.error ?? ''} ${JSON.stringify([cast.twins, cast.memberIds, cast.listenerIds, cast.executorIds])}`);
    await api('setups.delete', { id: usual.result.id });
    const off = await api('room.member', { id: more.result, on: false });
    check(off.ok && (await members()) === ids[1] && !(await st()).room.settings.twins?.length, 'and it can be taken out again', off.error);
    await api('session.delete', { id: blank });
    // A project from 0.9.2 or before: no members named. Every connected agent took part in every conversation.
    const other = path.join(base, 'other');
    mkdirSync(other, { recursive: true });
    await api('project.open', { dir: other });
    const file = path.join(data, 'rooms', projHash, 'project.json');
    const old = JSON.parse(readFileSync(file, 'utf8'));
    const kept = old.sessions.map((x: any) => x.cast?.memberIds?.join());
    delete old.settings.memberIds;
    old.settings.taskApproval = false;
    for (const x of old.sessions) delete x.cast;
    writeFileSync(file, JSON.stringify(old));
    await api('project.open', { dir: proj });
    const now = await members();
    check((await st()).room.settings.taskApproval === true, "the plan card is on in a project whose old '작업 계획 승인' was off");
    await api('room.member', { id: ids[1], on: false });
    const rest = [];
    for (const x of (await st()).sessions.list) {
      await api('session.switch', { id: x.id });
      rest.push(await members());
    }
    check(kept.includes(ids.join()) && kept.includes(ids[1]) && now === ids.join() && rest.filter((x) => x === ids[0]).length === 1 && rest.filter((x) => x === ids.join()).length === rest.length - 1, 'older conversations keep every connected agent, each for itself', JSON.stringify([kept, now, rest]));
  }

  // 9. Environment check (agents are checked by the window, one by one, so none starts here) and its safe fixes.
  const env1 = await api('env.check', { inAppWindow: false });
  const item = (r: any, id: string) => (r.result as any[]).find((x) => x.id === id);
  const ids9 = env1.ok ? (env1.result as any[]).map((x) => `${x.id}:${x.status}`).join(' ') : env1.error;
  check(
    env1.ok && item(env1, 'git')?.status === 'ok' && item(env1, 'git-user')?.fix === 'git-identity' && item(env1, 'data')?.status === 'ok' && item(env1, 'powershell')?.status === 'ok' && item(env1, 'project-git')?.fix === 'git-init',
    'the check finds git, no git user, a writable data folder, PowerShell, and a project that is not a repository',
    ids9,
  );
  // What is typed is what git keeps: no %...% expansion, and a leading "-" is not an option.
  const odd = await api('env.gitIdentity', { name: '-x %PATH%', email: 'odd@example.test' });
  check(odd.ok && /name = -x %PATH%/.test(readFileSync(gitGlobal, 'utf8')), 'the git name is stored as typed', JSON.stringify(odd.error ?? readFileSync(gitGlobal, 'utf8')));
  const badMail = await api('env.gitIdentity', { name: '테스트', email: 'not-an-email' });
  const okMail = await api('env.gitIdentity', { name: '테스트 사용자', email: 'test@example.test' });
  const env2 = await api('env.check', { inAppWindow: true });
  check(
    !badMail.ok && okMail.ok && /테스트 사용자/.test(readFileSync(gitGlobal, 'utf8')) && item(env2, 'git-user')?.status === 'ok' && item(env2, 'window')?.status === 'ok',
    'the git name and email fix checks its input and writes the global git settings',
    `${badMail.error} / ${item(env2, 'git-user')?.detail}`,
  );
  const who = await api('env.gitUser', {});
  check(who.ok && who.result?.name === '테스트 사용자' && who.result?.email === 'test@example.test', 'the guide reads the git name and email back', JSON.stringify(who));
  // The first-run guide: not seen until it is closed once, and that is kept.
  const seen0 = (await api('state', {})).result.config.guideSeen;
  const seen = await api('guide.seen', {});
  const seen1 = (await api('state', {})).result.config.guideSeen;
  check(!seen0 && seen.ok && seen1 === true && JSON.parse(readFileSync(path.join(data, 'config.json'), 'utf8')).guideSeen === true, 'closing the guide is saved in the config', `${seen0} → ${seen1}`);
  writeFileSync(path.join(proj, '.env'), 'TOKEN=made-up\n');
  // git on Windows goes into a junction: what is behind it would go into the commit.
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', path.join(proj, 'outlink'), path.join(base, 'outside')], { stdio: 'ignore' });
  const init1 = await api('env.gitInit', {});
  check(
    init1.ok && init1.result.initialized && !init1.result.committed && init1.result.risky.includes('.env') && (process.platform !== 'win32' || init1.result.risky.some((x: string) => x.startsWith('outlink/'))),
    'git init: no first commit while .env or a junction would go in',
    JSON.stringify(init1.result ?? init1.error),
  );
  writeFileSync(path.join(proj, '.gitignore'), '.env\noutlink\n');
  const init2 = await api('env.gitInit', {});
  const head = execFileSync('git', ['-C', proj, 'log', '--format=%an|%s', '--name-only'], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: gitGlobal } });
  const roomGit = (await api('state', {})).result.room.isGitRepo;
  check(
    init2.ok && init2.result.committed && /^테스트 사용자\|첫 커밋/.test(head) && !/\.env\b(?!\.)/.test(head.replace('.gitignore', '')) && roomGit === true,
    'git init: once ignored, the first commit has the files but not .env, and the room knows it is a repository',
    JSON.stringify(init2.result ?? init2.error) + ' ' + head.replace(/\n/g, ' '),
  );
  const init3 = await api('env.gitInit', {});
  check(!init3.ok, 'git init: refused once there are commits', init3.error);
  const env3 = await api('env.check', { inAppWindow: false });
  check(item(env3, 'project-git')?.status === 'ok' && item(env3, 'project-remote')?.status === 'info', 'the project then checks as a repository without a remote', `${item(env3, 'project-git')?.detail} / ${item(env3, 'project-remote')?.detail}`);

  // 8. Links in the project: the editor opens, saves, creates and deletes only what is really inside it.
  if (process.platform === 'win32') {
    mkdirSync(path.join(proj, 'insub'), { recursive: true });
    writeFileSync(path.join(proj, 'insub', 'in.txt'), 'inside\n');
    const junction = (at: string, to: string) => execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', at, to], { stdio: 'ignore' });
    junction(path.join(proj, 'inlink'), path.join(proj, 'insub'));
    junction(path.join(proj, 'dang'), path.join(base, 'nowhere'));
    const secret = path.join(base, 'outside', 'secret.txt');
    const results = [
      await api('fs.read', { rel: 'outlink/secret.txt' }),
      await api('fs.list', { rel: 'outlink' }),
      await api('fs.write', { rel: 'outlink/secret.txt', text: 'changed\n', eol: 'lf' }),
      await api('fs.create', { rel: 'outlink/new.txt', dir: false }),
      await api('fs.rename', { from: 'outlink/secret.txt', to: 'moved.txt' }),
      await api('fs.delete', { rel: 'outlink/secret.txt' }),
    ];
    check(
      results.every((x) => !x.ok && /링크/.test(x.error)) && readFileSync(secret, 'utf8') === 'outside\n' && !existsSync(path.join(base, 'outside', 'new.txt')),
      'a junction that leads out: no reading, listing, saving, creating, moving or deleting through it',
      results.map((x) => x.error).join(' / '),
    );
    const dang = await api('fs.create', { rel: 'dang/x.txt', dir: false });
    check(!dang.ok && !existsSync(path.join(base, 'nowhere')), 'a junction to a place that does not exist: refused, and nothing is made there', dang.error);
    const inside = await api('fs.read', { rel: 'inlink/in.txt' });
    check(inside.ok && inside.result.text === 'inside\n', 'a junction that stays in the project still opens', inside.error ?? '');

    // 8b. Finding a text in the project's files.
    const at = path.join(proj, 'findme');
    mkdirSync(path.join(at, 'sub'), { recursive: true });
    writeFileSync(path.join(at, 'a.ts'), 'one\r\n    const Needle = needle(1);\r\nthree\r\nNEEDLE\r\n');
    writeFileSync(path.join(at, 'a.png'), 'needle\n');
    writeFileSync(path.join(at, 'a.ts.meta'), 'needle\n');
    writeFileSync(path.join(at, 'cr.txt'), 'one\rtwo oldmac\rlast');
    writeFileSync(path.join(at, 'bom.txt'), '\ufeffneedle first\n');
    writeFileSync(path.join(at, 'sub', 'old.txt'), Buffer.from([0x31, 0x0a, 0xc7, 0xd1, 0xb1, 0xdb, 0x20, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x0a])); // CP949: 한글 needle
    writeFileSync(path.join(at, 'data.bin'), Buffer.from('needle\0needle'));
    writeFileSync(path.join(at, 'many.txt'), 'x needle\n'.repeat(120));
    writeFileSync(path.join(at, 'big.txt'), 'needle\n' + 'y'.repeat(1_000_001));
    writeFileSync(path.join(at, 'marks.txt'), `${'z'.repeat(300)} a.b*(c)[d]\\$ ${'w'.repeat(300)}\naxb*(c)\n`);
    writeFileSync(path.join(proj, '.env'), 'needle=1\n');
    writeFileSync(path.join(base, 'outside', 'secret.txt'), 'outside needle\n');
    const find = (query: string, who = 't') => api('fs.search', { query, who });
    const f1 = (await find('needle')).result;
    const of = (r: any, rel: string) => r.files.find((x: any) => x.rel === rel);
    const a = of(f1, 'findme/a.ts');
    check(a?.lines.length === 2 && a.lines[0].line === 2 && a.lines[0].col === 10 && a.lines[0].before === 'const ' && a.lines[0].hit === 'Needle' && a.lines[0].after === ' = needle(1);' && a.lines[1].line === 4, 'a text is found whatever its capitals, a row for each line, with where it is', JSON.stringify(a));
    check(of(f1, 'findme/bom.txt')?.lines[0].col === 0 && of(f1, 'findme/sub/old.txt')?.lines[0].before === '한글 ' && of(f1, 'findme/sub/old.txt').lines[0].line === 2, 'a mark at the start of a file counts for nothing, and CP949 is read too', JSON.stringify([of(f1, 'findme/bom.txt'), of(f1, 'findme/sub/old.txt')]));
    check(of(f1, 'findme/many.txt')?.lines.length === 50 && of(f1, 'findme/many.txt').more === 70, 'of one file with many, the first are shown and the rest counted', JSON.stringify([of(f1, 'findme/many.txt')?.lines.length, of(f1, 'findme/many.txt')?.more]));
    const names = f1.files.map((x: any) => x.rel);
    check(!names.some((n: string) => /data\.bin|big\.txt|\.env|secret|png/.test(n)) && f1.big === 1 && names.at(-1) === 'findme/a.ts.meta' && names.slice(0, -1).join() === names.slice(0, -1).sort().join(), 'not in a binary, an ignored file or one outside; a big one is told of', names.join(', ') + ` big ${f1.big}`);
    const f2 = (await find('.b*(c)[d]\\$')).result;
    check(f2.count === 1 && f2.files[0].lines[0].col === 302 && f2.files[0].lines[0].before.startsWith('…') && f2.files[0].lines[0].before.length <= 25 && f2.files[0].lines[0].after.length <= 160, 'signs are found as they are, and a long line is cut around it', JSON.stringify(f2));
    const f3 = (await find('한글')).result;
    check(of(f3, 'findme/sub/old.txt')?.lines[0].col === 0, 'Korean is found in both encodings', JSON.stringify(f3.files.map((x: any) => x.rel)));
    const none = [(await find('  ')).result, (await find('no such words anywhere')).result];
    check(none.every((x) => x.count === 0 && !x.files.length), 'nothing typed, or nothing there: nothing found', JSON.stringify(none));
    // A long CP949 file is cut in the middle of a letter, or not: decoded all the same.
    const hangul = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]);
    const longOnes = [];
    for (const [name, head] of [['even.csv', ''], ['odd.csv', 'x']]) {
      writeFileSync(path.join(at, name), Buffer.concat([Buffer.from(head), ...Array(60_000).fill(hangul)]));
      longOnes.push((await api('fs.read', { rel: `findme/${name}` })).result);
    }
    writeFileSync(path.join(at, 'utf8.csv'), 'x' + '한글'.repeat(50_000));
    const longUtf8 = (await api('fs.read', { rel: 'findme/utf8.csv' })).result;
    check(longOnes.every((x) => x.truncated && x.legacy && /^x?한글한글/.test(x.text)) && longUtf8.truncated && !longUtf8.legacy && longUtf8.text.startsWith('x한글'), 'a long CP949 file shows its letters, and a long UTF-8 one is not taken for one', JSON.stringify([...longOnes, longUtf8].map((x) => [x.truncated, x.legacy, x.text.slice(0, 5)])));
    const cr = (await find('oldmac')).result.files[0].lines[0];
    check(cr.line === 2 && cr.col === 4 && cr.before === 'two ' && cr.after === '', 'lines that end in CR alone count as in the editor', JSON.stringify(cr));
    // Sent at once the two may come in either order, and a search may be done by then: a moment apart, and a few times.
    const shut: unknown[] = [];
    while (shut.length < 5 && !shut.includes(null)) {
      const going = find('needle', 'shut');
      await new Promise((r) => setTimeout(r, 15));
      const empty = await find('', 'shut');
      shut.push(empty.result?.count === 0 ? ((await going).result?.count ?? null) : 'not empty');
    }
    check(shut.at(-1) === null, 'a box that is emptied or closed calls off its search', JSON.stringify(shut));
    const both = await Promise.all([find('needle', 'same'), find('three', 'same'), find('needle', 'other')]);
    check(both.every((x) => x.ok) && both[1].result.count === 1 && both[2].result.count === f1.count && (both[0].result === null || both[0].result.count === f1.count), "the next search of a box calls off its last one, not another box's", JSON.stringify(both.map((x) => x.result?.count ?? x.result)));
    writeFileSync(secret, 'outside\n');
  }

  // 9. Project plugins: on for the files the user approved; changed files (a pull, a branch switch) turn it off again.
  {
    const pdir = path.join(proj, '.ai-de', 'plugins', 'demo');
    mkdirSync(pdir, { recursive: true });
    writeFileSync(path.join(pdir, 'ai-de-plugin.json'), JSON.stringify({ id: 'demo', name: 'Demo', instructions: 'v1' }));
    await api('plugins.reload', {});
    const plug = async () => ((await api('state', {})).result.plugins as any[]).find((p) => p.scope === 'project' && p.key.endsWith(':demo'));
    const off = await plug();
    const key = off?.key;
    const on = await api('plugins.toggle', { key, enabled: true });
    const onNow = await plug();
    check(off?.enabled === false && on.ok && onNow?.enabled === true, 'a project plugin starts off and turns on', JSON.stringify([off, on.error, onNow]));
    writeFileSync(path.join(pdir, 'server.js'), 'console.log(1)\n');
    await api('plugins.reload', {});
    const changed = await plug();
    check(changed?.enabled === false && changed?.changed === true, 'a file added to it afterwards turns it off and says why', JSON.stringify(changed));
    await api('plugins.toggle', { key, enabled: true });
    await api('plugins.reload', {});
    check((await plug())?.enabled === true, 'turned on again, it stays on while its files stay the same');

    // Changed while the project stays open (nobody presses reload): the next agent session starts without its MCP
    // server. The only agent is a fake one (scripts/fake-acp.mjs): no AI is asked.
    const sdir = path.join(proj, '.ai-de', 'plugins', 'srv');
    mkdirSync(sdir, { recursive: true });
    writeFileSync(path.join(sdir, 'ai-de-plugin.json'), JSON.stringify({ id: 'srv', name: 'Srv', mcpServers: [{ name: 'srvmcp', command: '$node', args: ['${pluginDir}/server.js'] }] }));
    writeFileSync(path.join(sdir, 'server.js'), '// v1\n');
    await api('plugins.reload', {});
    const srv = async () => ((await api('state', {})).result.plugins as any[]).find((p) => p.scope === 'project' && p.key.endsWith(':srv'));
    await api('plugins.toggle', { key: (await srv())?.key, enabled: true });
    const realAgents = (await api('state', {})).result.config.profiles;
    const fakeAgent = { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'fake', name: 'Fake', enabled: true, command: '$node', args: [path.resolve(import.meta.dirname, 'fake-acp.mjs'), 'ok'], model: '', env: { FAKE_ACP_MCP: path.join(base, 'mcp.json') } };
    const saved = await api('agents.save', { profiles: [fakeAgent] });
    writeFileSync(path.join(sdir, 'server.js'), '// v2, after a pull\n');
    const stillOn = (await srv())?.enabled;
    const posted = await api('room.post', { text: '@fake 안녕' });
    let replied = false;
    for (let i = 0; i < 150 && !replied; i++) {
      await sleep(200);
      const room = (await api('state', {})).result.room;
      replied = !!room?.messages?.some((m: any) => m.author === 'fake' && !m.streaming) && !room.activeAgentId;
    }
    const logs = JSON.stringify((await api('agents.logs', { agentId: 'fake' })).result ?? '');
    const after = await srv();
    check(
      saved.ok && posted.ok && replied && stillOn === true && after?.enabled === false && after?.changed === true && !logs.includes('srvmcp'),
      'a plugin changed while the project is open is turned off when an agent starts, and its MCP server is not given to it',
      JSON.stringify({ saved: saved.error, posted: posted.error, replied, stillOn, after: [after?.enabled, after?.changed], mcp: logs.includes('srvmcp') }),
    );
    // The app's own tools: a call says whose it is by its token alone, and one made up for another agent is refused.
    const env = JSON.parse(readFileSync(path.join(base, 'mcp.json'), 'utf8')).flatMap((s: any) => s.env ?? []);
    const given = (name: string) => String(env.find((x: any) => x.name === name)?.value ?? '');
    const tool = async (token: string) => {
      const r = await fetch(`${given('AI_DE_BRIDGE_URL')}/bridge/list_agents`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-bridge': token }, body: '{"agent":"other","args":{}}' });
      return `${r.status} ${await r.text()}`;
    };
    const [who, sign] = given('AI_DE_BRIDGE_TOKEN').split('.');
    const own = JSON.parse(Buffer.from(who, 'base64url').toString());
    const other = Buffer.from(JSON.stringify([own[0], 'other'])).toString('base64url');
    const [right, wrong, none] = [await tool(`${who}.${sign}`), await tool(`${other}.${sign}`), await tool('')];
    check(own[1] === 'fake' && /^200 .*"ok":true/.test(right) && wrong.startsWith('401') && none.startsWith('401'), "an agent's tools answer to its own token only", [right, wrong, none].join(' | '));
    // A browser login the user gives up on ends at once, not after its four minutes.
    const waiting = { ...fakeAgent, args: [fakeAgent.args[0], 'slowlogin'] };
    const t0 = Date.now();
    const login = api('agents.login', { profile: waiting, methodId: 'browser', loginId: 'give-up' });
    await sleep(1500);
    await api('agents.checkCancel', { checkId: 'give-up' });
    const gaveUp = await login;
    check(!gaveUp.ok && Date.now() - t0 < 15000, 'a login can be stopped while it waits for the browser', `${Date.now() - t0}ms ${gaveUp.error}`);
    // The fake agent goes (its process ends); the agents are as before.
    await api('agents.save', { profiles: realAgents });
  }

  // 10. The project's own git.exe, powershell.exe and cmd.exe never ran: the project was opened, made a repository,
  // listed and checkpointed, and its terminals were opened.
  if (process.platform === 'win32') {
    for (const shell of ['powershell', 'cmd']) {
      const pt = await api('pty.open', { shell, cols: 80, rows: 24 });
      if (pt.ok) {
        await sleep(1500);
        await api('pty.close', { id: pt.result.id });
      } else check(false, `a ${shell} terminal opens in the project`, pt.error);
    }
    await sleep(300);
    check(!existsSync(ran), "the project's own git.exe / powershell.exe / cmd.exe never ran instead of the real ones", existsSync(ran) ? readFileSync(ran, 'utf8').slice(0, 400) : '');
  }

  // 11. The settings folder of the app's earlier name (up to 0.6.4) becomes the new one on the first start, but not while
  // it holds task folders or a server runs from it.
  const starts = ['moved', 'tasks', 'running'].map(async (kind) => {
    const roaming = path.join(base, 'roaming', kind);
    const old = path.join(roaming, 'agent-ide');
    mkdirSync(path.join(old, 'worktrees', 'p1', ...(kind === 'tasks' ? ['t1'] : [])), { recursive: true });
    writeFileSync(path.join(old, 'mark.txt'), kind);
    // This test's own pid: alive, and no server on that port.
    if (kind === 'running') writeFileSync(path.join(old, 'server.json'), JSON.stringify({ pid: process.pid, port: 1, token: 'x' }));
    const { AI_DE_DATA_DIR: _, ...env } = startEnv;
    const p = spawn(process.execPath, ['dist/server.js', '--no-open', '--keep-alive', '--port', '0'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...env, APPDATA: roaming, GIT_CONFIG_GLOBAL: gitGlobal }, stdio: 'ignore' });
    const own = (d: string) => {
      try {
        return JSON.parse(readFileSync(path.join(roaming, d, 'server.json'), 'utf8')).pid === p.pid;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 150 && !own('Ai-De') && !own('agent-ide'); i++) await sleep(100);
    const used = own('Ai-De') ? 'Ai-De' : own('agent-ide') ? 'agent-ide' : 'none';
    const other = existsSync(path.join(roaming, used === 'Ai-De' ? 'agent-ide' : 'Ai-De'));
    const mark = existsSync(path.join(roaming, used, 'mark.txt'));
    p.kill();
    await new Promise((r) => (p.exitCode === null && p.signalCode === null ? p.on('exit', r) : r(0)));
    return { kind, used, other, mark };
  });
  for (const r of await Promise.all(starts)) {
    const want = r.kind === 'moved' ? 'Ai-De' : 'agent-ide';
    check(r.used === want && !r.other && r.mark, `settings under the earlier name (${r.kind}): the server uses ${want} with what was in it`, JSON.stringify(r));
  }

  // 12. The app started twice (a double-click on the taskbar), or again while it closes: one server on the settings folder.
  for (const r of await Promise.all([startedTwice(0), startedTwice(150)])) check(r.over !== 'none' && r.found && r.alive, `started twice ${r.gap} ms apart: one server is left`, JSON.stringify(r));
  const c = await closing;
  check(c.over === 'a' && c.alive && !c.answered, 'started again while it closes: the closing one no longer answers, and a new one takes over', JSON.stringify(c));

  const b = await back;
  check(b.how === 'ended' && b.kept, 'a server that hung until another one took over ends, and leaves the files to that one', JSON.stringify(b));

  const s = await nap;
  check(s.first === 200 && s.alive && s.back === 200, 'a PC that slept does not end the app: its window finds the server again', JSON.stringify(s));
  const [updated, asked] = await taken;
  check(updated.up && updated.moved && updated.fresh && updated.told, 'after an update whose port another program took, the app starts on a free one, with a new token', JSON.stringify(updated));
  check(!asked.up && asked.exit === 1, 'a port the user asked for is not swapped for another', JSON.stringify(asked));

  // 6. Release updates check the download against the release's SHA256.
  const hex = 'ab'.repeat(32);
  check(releaseSha256({ digest: `sha256:${hex.toUpperCase()}` }, '') === hex, "GitHub's asset digest is used");
  check(releaseSha256({}, `notes\n\nSHA256: \`${hex}\`\n`) === hex, 'the SHA256 line in the notes is the fallback');
  check(releaseSha256(undefined, 'no hash here') === undefined, 'no hash: nothing to compare');
  const dl = path.join(base, 'Ai-De-Setup-9.9.9.exe');
  writeFileSync(dl, 'setup bytes');
  const good = (await import('node:crypto')).createHash('sha256').update('setup bytes').digest('hex');
  let okErr = '';
  await verifyDownload(dl, good).catch((e) => (okErr = String(e)));
  check(!okErr && existsSync(dl), 'a matching download is kept', okErr);
  let badErr = '';
  await verifyDownload(dl, hex).catch((e) => (badErr = String(e?.message ?? e)));
  check(/SHA256 불일치/.test(badErr) && !existsSync(dl), 'a mismatching download is refused and deleted', badErr);
  // However long it takes in all, but not once nothing comes any more.
  const source = http.createServer((q, r) => {
    if (q.url === '/none') return void r.writeHead(404).end();
    let n = 0;
    const t = setInterval(() => {
      r.write('12345');
      if (++n === 6) {
        clearInterval(t);
        if (q.url === '/slow') r.end();
      }
    }, 300);
  });
  await new Promise<void>((r) => source.listen(0, '127.0.0.1', r));
  const from = `http://127.0.0.1:${(source.address() as { port: number }).port}`;
  const got = path.join(base, 'got.bin');
  const [slow, dead, none] = await Promise.all(
    ['/slow', '/dead', '/none'].map((p) => download(from + p, p === '/slow' ? got : path.join(base, 'cut.bin'), 1200).then(() => 'ok', (e) => String(e?.message ?? e))),
  );
  check(slow === 'ok' && readFileSync(got, 'utf8') === '12345'.repeat(6) && /연결이 끊긴 것 같아서/.test(dead) && /HTTP 404/.test(none), 'a slow download goes on, one that has gone quiet ends', JSON.stringify([slow, dead, none]));
  source.closeAllConnections();
  source.close();
} catch (e) {
  // Told here: a clean-up that fails too would hide it.
  check(false, 'ran to the end', String((e as Error)?.stack ?? e));
} finally {
  child.kill();
  for (let i = 0; i < 50 && exited === undefined; i++) await sleep(100);
  rmSync(base, { recursive: true, force: true });
}
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
