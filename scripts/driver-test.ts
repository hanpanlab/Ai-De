// The ACP driver against a fake agent process (scripts/fake-acp.mjs), and the ask_agent bridge against a fake server.
// No AI calls. Covers stop while starting, an agent that ignores stop, advisor mode failures, one prompt at a time and
// a cancelled bridge call. Usage: node scripts/build.mjs && npx tsx scripts/driver-test.ts
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AcpDriver, CANCEL_GRACE_MS } from '../src/core/acp-driver';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { resolveCommand } from '../src/core/proc';
import { psCall } from '../src/server/terminals';
import type { AgentProfile, DriverEvents, Role, ToolDetail, ToolEvent } from '../src/core/types';

const root = path.resolve(import.meta.dirname, '..');
const FAKE = path.join(root, 'scripts', 'fake-acp.mjs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function make(mode: string, role: Role = 'leader', mcp?: any[], env?: Record<string, string>, more: Partial<AgentProfile> = {}) {
  const logs: string[] = [];
  const profile: AgentProfile = { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'f', name: 'Fake', command: '$node', args: [FAKE, mode], model: '', env, ...more };
  const d = new AcpDriver(profile, root, (l) => logs.push(l), mcp && (() => mcp));
  let text = '';
  const ev: DriverEvents = { onText: (c) => (text += c), onTool: () => undefined, onPermission: async () => null };
  const ready = d.setRole(role);
  return { d, logs, ev, text: () => text, ready };
}

// The agent's own command shortens its context: offered once a session runs that lists it.
{
  const t = make('compact');
  const before = t.d.canCompact();
  await t.d.prompt('hi', t.ev);
  check(!before && t.d.canCompact(), 'an agent that lists the command can shorten its context, once its session runs');
  check((await t.d.compact()) === true && !t.d.isBusy(), 'it does');
  const why = await t.d.compact().then(() => '', (e) => e.message);
  check(why === 'Not enough messages to compact.', "when it can't, its own words say why", why);
  const held = t.d.compact();
  await new Promise((r) => setTimeout(r, 200));
  await t.d.cancel();
  check((await held) === false, 'a stop ends it');
  await t.d.dispose();
  const u = make('ok');
  await u.d.prompt('hi', u.ev);
  check(!u.d.canCompact() && (await u.d.compact().then(() => false, () => true)), 'one that lists no such command is not asked to');
  await u.d.dispose();
}

// Logins: the methods the agent lists (it lists the terminal one only to a client that says it can run it), its
// status, a terminal login's command (the agent's own command plus the method's arguments), authenticate, and the
// "log in first" error that session/new's -32000 turns into.
{
  const t = make('login');
  const info = await t.d.loginInfo();
  check(info.methods.map((m) => `${m.id}:${m.kind}`).join() === 'fake-terminal:terminal,fake-agent:agent', 'login methods as the agent lists them', JSON.stringify(info.methods));
  check(info.status === 'unauthenticated', 'not logged in yet', info.status);
  const c = t.d.terminalLogin('fake-terminal');
  check(c.file === process.execPath && c.args.join(' ') === `${FAKE} login --print-login`, 'a terminal login reruns the agent with the method args', JSON.stringify(c));
  const out = execFileSync(c.file, c.args, { encoding: 'utf8' });
  check(out.trim() === 'LOGIN OK', 'that command runs', out);
  let threw = '';
  try {
    t.d.terminalLogin('fake-agent');
  } catch (e: any) {
    threw = String(e?.message);
  }
  check(threw.includes('터미널에서 하지 않아요'), 'an agent login has no terminal command', threw);
  await t.d.dispose();

  const u = make('login');
  let err: any;
  try {
    await u.d.prompt('hi', u.ev);
  } catch (e) {
    err = e;
  }
  check(!!err?.notSent && /로그인이 필요해요/.test(String(err?.message)), 'session/new -32000 asks to log in first', String(err?.message));
  await u.d.dispose();

  const v = make('login');
  let bad = '';
  try {
    await v.d.authenticate('nope');
  } catch (e: any) {
    bad = String(e?.message);
  }
  check(/Unsupported/.test(bad), 'an unknown method fails', bad);
  await v.d.authenticate('fake-agent');
  const after = await v.d.loginInfo();
  check(after.status === 'authenticated' && after.account === 'me@example.com', 'authenticate logs in, and the status says who', JSON.stringify(after));
  await v.d.prompt('hi', v.ev);
  check(v.text().includes('prompt 1 received'), 'the same process then opens a session and answers', v.text());
  await v.d.dispose();

  // Grok Build lists its saved login as a method to choose before a session; the app does, without asking.
  const s = make('savedlogin');
  await s.d.prompt('hi', s.ev);
  check(s.text().includes('prompt 1 received'), 'a saved login the agent lists is chosen by itself', s.text());
  await s.d.dispose();
  const so = make('savedlogin', 'leader', undefined, { FAKE_ACP_LOGGED_OUT: '1' });
  const soe: any = await so.d.prompt('hi', so.ev).then(() => undefined, (e) => e);
  check(/로그인이 필요해요/.test(String(soe?.message)), 'without one, it asks to log in first', String(soe?.message));
  await so.d.dispose();

  // -32000 is not always a login: an MCP server's own auth failure still gets the retry without MCP, and a quota
  // error at prompt time keeps its own message.
  const stdio = [{ name: 'docs', command: process.execPath, args: ['-e', ''], env: [] }];
  const w = make('mcpauth', 'leader', stdio);
  await w.d.prompt('hi', w.ev);
  check(w.text().includes('prompt 1 received') && w.logs.some((l) => l.includes('MCP 없이 시작해요')), 'an MCP server auth error retries without MCP', w.logs.join(' | '));
  await w.d.dispose();

  const x = make('login', 'leader', stdio);
  let both: any;
  try {
    await x.d.prompt('hi', x.ev);
  } catch (e) {
    both = e;
  }
  check(/로그인이 필요해요/.test(String(both?.message)) && x.logs.some((l) => l.includes('MCP 없이 시작해요')), 'logged out with MCP: the bare retry fails too, then log in first', String(both?.message));
  await x.d.dispose();

  const q = make('quota');
  let qe: any;
  try {
    await q.d.prompt('hi', q.ev);
  } catch (e) {
    qe = e;
  }
  check(/Quota exceeded/.test(String(qe?.message)) && !/로그인/.test(String(qe?.message)), 'a -32000 quota error is not a login error', String(qe?.message));
  check(qe?.brief === 'Fake의 사용 한도에 걸렸어요.' && qe?.detail === 'Quota exceeded for today', 'it is told in a line, with its own words apart', JSON.stringify([qe?.brief, qe?.detail]));
  await q.d.dispose();

  // Logged out, the session opens and the prompt fails (Claude Code's adapter): the prompt counts as not sent, so the
  // room keeps its messages, and the next turn starts a new process, which sees the login made in between.
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'ai-de-drv-'));
  const authFile = path.join(scratch, 'authed');
  const pa = make('promptauth', 'leader', undefined, { FAKE_ACP_AUTH_FILE: authFile });
  await pa.ready;
  let pe: any;
  try {
    await pa.d.prompt('hi', pa.ev);
  } catch (e) {
    pe = e;
  }
  const key1 = pa.d.sessionKey();
  check(!!pe?.notSent && /로그인이 필요해요/.test(String(pe?.message)), 'a login error at the prompt counts as not sent', String(pe?.message));
  writeFileSync(authFile, 'yes');
  await pa.d.prompt('hi again', pa.ev);
  check(pa.text().includes('prompt 1 received') && pa.d.sessionKey() !== key1, 'after the login the next turn runs in a new process', `${pa.text()} / ${key1} → ${pa.d.sessionKey()}`);
  await pa.d.dispose();

  // A terminal login is typed into PowerShell: a .cmd agent goes unquoted for cmd.exe, and every quote PowerShell
  // knows (’ too) is doubled, in a folder with a space and a ’ in its name. A line break is refused.
  if (process.platform === 'win32') {
    const dir = path.join(scratch, 'my agent’s dir');
    mkdirSync(dir);
    const cmd = path.join(dir, 'agent.cmd');
    writeFileSync(cmd, '@echo off\r\nchcp 65001 >nul\r\necho ARGS[%~1][%~2]\r\n');
    const rc = resolveCommand(cmd, ['it’s', 'a b']);
    check(rc.shell && rc.file.startsWith('"') && rc.plain?.file === cmd, 'a .cmd keeps its plain path beside the cmd.exe quoting', JSON.stringify(rc.plain));
    const line = psCall(rc.plain!.file, rc.plain!.args);
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], { encoding: 'utf8' }).trim();
    check(out === 'ARGS[it’s][a b]', 'the PowerShell line runs the .cmd with its arguments as they are', `${line} → ${out}`);
    let refused = '';
    try {
      psCall('x', ['a\nb']);
    } catch (e: any) {
      refused = String(e?.message);
    }
    check(/줄바꿈/.test(refused), 'a line break in a terminal login is refused', refused);
  }
  rmSync(scratch, { recursive: true, force: true });
}

// A tool's picture (a browser's screenshot) is kept once, even when updates send it again, in content or raw output;
// the text shows where it was, never the picture's data.
{
  const t = make('image');
  await t.ready;
  const kept: string[] = [];
  let last: ToolDetail | undefined;
  const ev: DriverEvents = {
    ...t.ev,
    onTool: (_e, d) => (last = d),
    onImage: (data) => {
      kept.push(data);
      return { id: `img${kept.length}`, mime: data.startsWith('R0lG') ? 'image/gif' : 'image/png' };
    },
  };
  await t.d.prompt('take a screenshot', ev);
  check(kept.length === 2 && last?.images?.map((i) => i.id).join() === 'img1,img2', 'two different pictures kept once each', JSON.stringify(last?.images));
  check(!!last?.output?.includes('[이미지]') && !last.output.includes('iVBOR') && !last.input?.includes('iVBOR'), 'the output names the picture without its data', last?.output);
  await t.d.dispose();
}

// Stop pressed while the agent process is still starting: the prompt never goes out.
{
  const t = make('slowstart');
  await t.ready;
  const p = t.d.prompt('wrong prompt', t.ev);
  await sleep(300);
  check(t.d.isBusy(), 'busy from the moment prompt() is called, start included');
  await t.d.cancel();
  const r = await p;
  check(r.stopReason === 'cancelled' && r.notSent === true && !t.text(), 'a cancel during start keeps the prompt from being sent', JSON.stringify(r));
  const r2 = await t.d.prompt('right prompt', t.ev);
  check(r2.stopReason === 'end_turn' && t.text().includes('prompt 1 received'), 'the session works for the next prompt', t.text());
  await t.d.dispose();
}

// One prompt at a time on a session.
{
  const t = make('ok');
  await t.ready;
  const first = t.d.prompt('one', t.ev);
  const second = await t.d.prompt('two', t.ev).then(() => 'sent', (e) => e.message);
  check(/이미 다른 요청/.test(second), 'a second prompt while one runs is rejected', second);
  check((await first).stopReason === 'end_turn', 'the first prompt is not disturbed');
  await t.d.dispose();
}

// An agent that ignores session/cancel is ended after the grace period; the turn ends as stopped, not failed.
{
  const t = make('hang');
  await t.ready;
  const key = (await t.d.start(), t.d.sessionKey());
  const t0 = Date.now();
  const p = t.d.prompt('x', t.ev).then((r) => r.stopReason, (e) => `error: ${e.message}`);
  await sleep(500);
  await t.d.cancel();
  const how = await p;
  const took = Date.now() - t0;
  check(how === 'cancelled' && took >= CANCEL_GRACE_MS && took < CANCEL_GRACE_MS + 8000, 'an agent that ignores stop is ended after the grace period', `${how} after ${took} ms`);
  check(t.logs.some((l) => l.includes('응답하지 않아서')), 'the agent log says why it was ended');
  await t.d.start();
  check(t.d.sessionKey() !== key, 'the next start is a new session (the room re-introduces itself)', `${key} → ${t.d.sessionKey()}`);
  await t.d.dispose();
}

// An advisor turn does not run when the read-only mode can't be set.
for (const mode of ['nomode', 'modefail']) {
  const t = make(mode, 'advisor');
  await t.ready;
  const r = await t.d.prompt('review this', t.ev).then((x) => `sent: ${x.stopReason}`, (e) => e.message);
  check(/자문용 모드/.test(r) && !t.text(), `advisor prompt refused when the mode is ${mode === 'nomode' ? 'missing' : 'rejected'}`, r.slice(0, 120));
  await t.d.setRole('leader');
  const ok = await t.d.prompt('lead', t.ev).then((x) => x.stopReason, (e) => e.message);
  check(ok === 'end_turn', `the leader role still works (${mode})`, ok);
  await t.d.dispose();
}

// What a permission request is about reaches the user, whichever way the agent tells it.
{
  const asked = async (mode: string) => {
    const t = make(mode, 'leader');
    await t.ready;
    let ask: any;
    await t.d.prompt('go', { ...t.ev, onPermission: async (a) => ((ask = a), 'yes') });
    await t.d.dispose();
    return ask;
  };
  const [bare, text, vague, moved, batch, where, claude, codex] = await Promise.all(['askbare', 'asktext', 'askvague', 'askmoved', 'askbatch', 'askwhere', 'askclaude', 'askcwd'].map(asked));
  const told = (a: any) => JSON.stringify([a.command, a.about, a.beside]);
  check(told(claude) === JSON.stringify(['cat a.txt\nrm b.txt', 'Clean up the test', 'timeout: 5000']), 'a command, what it is for and the rest are told apart, the description once', told(claude));
  check(told(codex) === JSON.stringify(['git status', null, 'cwd: C:\\p\n\nNetwork: on\n\n파일:\nC:\\p\\todo.html']), 'where a command runs, and what else it asks for, comes with it', told(codex));
  check(told(text) === JSON.stringify(['npm test', null, null]) && told(vague) === JSON.stringify(['npm publish', null, 'Do you want to proceed?']) && told(bare) === JSON.stringify([null, null, null]), 'a command told as text, or when the call began, counts; an edit is none', [text, vague, bare].map(told).join());
  check(batch.paths?.join() === 'src/a.ts,a.ts,.git/config,src/b.ts,.env-local' && batch.detail.endsWith('파일:\na.ts') && /"count":1/.test(JSON.parse(batch.raw).join()) && /Two files/.test(batch.detail) && /config/.test(batch.detail), 'every file of a batch of edits counts, and a later word about the call does not hide its input', JSON.stringify(batch));
  check(where.detail === '파일:\nsrc/a.ts' && where.raw === undefined, 'a request that tells only its file shows that', JSON.stringify(where));
  check(bare.title === 'Editing a.txt' && bare.kind === 'edit' && bare.detail === 'path: a.txt\ntext: new\n\n파일:\nC:\\p\\a.txt' && bare.paths?.join() === 'C:\\p\\a.txt,a.txt', 'a request that only names its call is shown with what the call said', JSON.stringify(bare));
  check(text.title === 'Bash' && text.kind === 'execute' && text.detail === 'npm test', 'a command told as text is shown', JSON.stringify(text));
  const [mcp, lone, not] = await Promise.all(['askmcp', 'askmcplone', 'askmcpnot'].map(asked));
  check(mcp.mcpServer === 'ai-de' && mcp.title === 'ai-de: ask_agent' && lone.mcpServer === 'ai-de', "a tool of an MCP server is known for one in Codex's requests too, with its call or without", JSON.stringify([mcp.mcpServer, mcp.title, lone.mcpServer]));
  check(not.mcpServer === undefined, 'but a call that only says so in its input is not', String(not.mcpServer));
  check(vague.detail === 'command: npm publish\n\nDo you want to proceed?', 'a request that only says "proceed?" shows the command it is about', JSON.stringify(vague));
  check(moved.paths?.join() === '.git/config,src/a.ts' && moved.detail === 'file_path: .git/config\n\n파일:\nsrc/a.ts', 'a file named only in the input counts, beside the one told before', JSON.stringify(moved));
}

// What a sub-agent says stays out of the agent's answer; what it does names the call that started it, and so does its request.
{
  const t = make('subs');
  await t.ready;
  const tools = new Map<string, ToolEvent>();
  let other = '';
  let ask: any;
  await t.d.prompt('go', { ...t.ev, onTool: (x) => tools.set(x.id, x), onThought: (x) => (other += x), onPlan: (x) => (other += JSON.stringify(x)), onPermission: async (a) => ((ask = a), 'yes') });
  check(t.text() === 'prompt 1 received allowed' && !other, "a sub-agent's words, thoughts and plan don't mix with the agent's own", `${t.text()} | ${other}`);
  const by = [...tools.values()].map((x) => `${x.id}<${x.parentId ?? ''}${x.agent ? '*' : ''}:${x.status}`).join(' ');
  check(by === 'agent1<*:completed r1<agent1:completed agent2<*:in_progress x1<agent2:pending', "a sub-agent's steps name the call that started it", by);
  check(ask?.command === 'npm test' && ask.sub === 'Run the tests', "a sub-agent's request says which one asks", JSON.stringify(ask));
  await t.d.dispose();
}

// A request that comes after the stop gets no yes, and a stopped turn's change of mode can't overtake the next turn's.
{
  const t = make('asklate');
  await t.ready;
  const p = t.d.prompt('go', { ...t.ev, onPermission: async () => 'yes' });
  for (let i = 0; i < 100 && !t.text().includes('received'); i++) await sleep(50);
  await t.d.cancel();
  await p;
  check(t.text().endsWith('told cancelled'), 'asked after the stop, the agent hears cancelled', t.text());
  await t.d.dispose();

  const s = make('slowmode', 'advisor');
  await s.ready;
  await s.d.start();
  void s.d.setRole('leader');
  await sleep(50);
  await s.d.setRole('advisor');
  await s.d.prompt('look', s.ev);
  check(s.text().endsWith('in plan'), "an advisor's prompt waits for a change of mode still on its way, and undoes it", `${s.text()} | ${s.logs.filter((l) => l.startsWith('모드')).join(' | ')}`);
  await s.d.dispose();
}

// The program under the adapter ended (Claude Code's own), in an answer or between two: the next one gets a new session.
{
  const say = (t: ReturnType<typeof make>, text: string) => t.d.prompt(text, t.ev).then((x) => x.stopReason, (e) => e);
  const [l, i, s] = [make('lost'), make('lostidle'), make('lostidle')];
  const [lost, idle, same] = await Promise.all([
    (async () => {
      await say(l, 'one');
      const key = l.d.sessionKey();
      const e = await say(l, 'two');
      return { key, brief: e?.brief, detail: e?.detail, again: [await say(l, 'three'), l.d.sessionKey()] };
    })(),
    (async () => {
      await i.ready;
      await say(i, 'one');
      const key = i.d.sessionKey();
      await i.d.setRole('advisor');
      return { moved: i.d.sessionKey() !== key, how: await say(i, 'two') };
    })(),
    (async () => {
      await say(s, 'one');
      const e = await say(s, 'two');
      return { brief: e?.brief, how: await say(s, 'three') };
    })(),
  ]);
  check(lost.brief === 'Fake의 프로그램이 꺼져서 답을 끝내지 못했어요.' && /exited unexpectedly/.test(lost.detail) && !/session\/prompt/.test(lost.detail), 'its end is told in words, with its own apart', JSON.stringify(lost));
  check(lost.again[0] === 'end_turn' && lost.again[1] !== lost.key && l.text() === 'prompt 1 received doneprompt 2 receivedprompt 1 received done', 'asked again, it answers in a new session', JSON.stringify([lost.again, l.text()]));
  check(idle.moved && idle.how === 'end_turn' && i.logs.some((x) => x.startsWith('모드: plan')), 'lost between two answers, a change of role starts it anew', JSON.stringify([idle, i.logs.filter((x) => x.startsWith('모드'))]));
  check(/꺼져서/.test(same.brief) && same.how === 'end_turn', 'without one, only the first answer after it fails', JSON.stringify(same));
  await Promise.all([l, i, s].map((t) => t.d.dispose()));
}

// A model the agent doesn't have: it answers with its default one, and says which is missing.
{
  const t = make('rich', 'leader', undefined, undefined, { model: 'old' });
  await t.d.start();
  const was = t.d.missingModel;
  await t.d.setModel('fast');
  check(was === 'old' && t.d.missingModel === undefined, 'a model it does not have is known, until it gets one it has', `${was} / ${t.d.missingModel}`);
  await t.d.dispose();
}

// How hard it thinks, taken apart from the model: as far as the model in use can, and back to its default.
{
  const t = make('efforts', 'leader', undefined, undefined, { model: 'big', effort: 'xhigh' });
  await t.d.start();
  const said = () => t.logs.filter((x) => /^(모델|추론 강도)/.test(x)).join(', ');
  const told = () => t.d.describe().models.map((m) => `${m.id}:${m.efforts?.join('/') ?? '?'}`).join(' ');
  const first = [said(), told()].join(' | ');
  const kept = await t.d.setModel('default', 'xhigh');
  const next = [said(), told()].join(' | ');
  const none = await t.d.setModel('small', 'xhigh');
  const small = told();
  const back = [await t.d.setModel('big', 'low'), await t.d.setModel('big', undefined), await t.d.setModel(undefined, undefined)];
  check(first === '모델: big, 추론 강도: xhigh | default:? small:? big:low/medium/high/xhigh/max', 'an effort of its own is set with the model', first);
  check(kept && next.endsWith('모델: default, 추론 강도: high | default:low/high/max small:? big:?'), 'a model without that step thinks the next one below', next);
  check(none && small === 'default:? small: big:?', 'one that has no steps is said to have none', small);
  check(back.every(Boolean) && said().endsWith('모델: big, 추론 강도: low, 추론 강도: default, 모델: default'), 'and it goes back to its default without starting over', said());
  const c = make('levels', 'leader', undefined, undefined, { effort: 'max' });
  await c.d.start();
  const now = () => ((c.d as any).session.configOptions as any[]).map((o) => o.currentValue).join();
  const own = now();
  const reset = (await c.d.setModel(undefined, undefined)) && now();
  check(own === 'm-1,high' && reset === 'm-1,medium', 'with efforts in the names of its models, its default one takes one too, and gives it back', `${own} ${reset} | ${c.logs.join(' / ')}`);
  const steps: string[] = [];
  for (const m of ['m-2[low]', 'm-2', 'm-1[high]', 'm-1']) steps.push(`${await c.d.setModel(m)} ${now()}`);
  const live = c.d.sessionKey();
  check(steps.join(' ') === 'true m-2,low true m-2,medium true m-1,high true m-1,medium' && !(await c.d.setModel(undefined)), 'a model without an effort is taken as an option, at its default again', steps.join(' '));
  const u = make('levels', 'leader', undefined, undefined, { model: 'm-2' });
  await u.d.start();
  check(!u.d.missingModel && u.logs.includes('모델: m-2') && c.d.sessionKey() === live, 'also when the agent starts with it', u.logs.join(' / '));
  await Promise.all([t, c, u].map((x) => x.d.dispose()));
}

// Made an advisor while it answers: it stops there, and goes on only once it is in the advisor's mode.
{
  const run = async (mode: string) => {
    const t = make(mode, 'leader');
    await t.ready;
    const p = t.d.prompt('work', t.ev).then((x) => x.stopReason, (e) => e.message);
    for (let i = 0; i < 100 && !t.text().includes('received'); i++) await sleep(20);
    const t0 = Date.now();
    await t.d.setRole('advisor');
    const how = await p;
    const again = mode === 'hang' || mode === 'dies' ? '' : await t.d.prompt('look', t.ev).then((x) => x.stopReason, (e) => e.message);
    await t.d.dispose();
    return { how, again, text: t.text(), ms: Date.now() - t0 };
  };
  const [slow, fail, hang, dies] = await Promise.all(['slowmode', 'modefail', 'hang', 'dies'].map(run));
  check(slow.how === 'end_turn' && slow.text.startsWith('prompt 1 receivedprompt 2 received in plan') && slow.again === 'end_turn', 'made an advisor half way, an agent stops and goes on in the mode for it', JSON.stringify(slow));
  check(fail.how === 'cancelled' && /prompt 1 received\n\n\(자문용 모드로/.test(fail.text) && !fail.text.includes('prompt 2') && /자문용 모드/.test(fail.again), 'when that mode is refused, it stays stopped', JSON.stringify(fail));
  // Added by hand with a mode for the leader only: as an advisor it goes back to the one it began in.
  const own = make('slowmode', 'leader', undefined, undefined, { modes: { leader: 'default' } });
  await own.ready;
  await own.d.prompt('work', own.ev);
  const p = own.d.prompt('more', own.ev);
  for (let i = 0; i < 100 && !own.text().includes('prompt 2 received'); i++) await sleep(20);
  await own.d.setRole('advisor');
  await p;
  await own.d.dispose();
  check(own.text() === 'prompt 1 received in defaultprompt 2 receivedprompt 3 received in auto', "without a mode for advisors the agent's first one is used, not the leader's", own.text());
  check(hang.how === 'cancelled' && hang.ms > 9000 && hang.ms < 20000, 'one that does not stop is ended', JSON.stringify(hang));
  check(/프로세스가 종료됐어요/.test(dies.how), 'one that goes away by itself then is an error, not a stop', JSON.stringify(dies));
}

// Some agents end their turn when a request is refused (Grok Build): an advisor, refused by the app itself, is asked to go on.
{
  const run = async (mode: string, role: Role, answer: 'yes' | 'no') => {
    const t = make(mode, role);
    await t.ready;
    const r = await t.d.prompt('check it', { ...t.ev, onPermission: async () => answer }).then((x) => x.stopReason, (e) => e.message);
    await t.d.dispose();
    return `${r}: ${t.text()}`;
  };
  const [once, twice, ever, lead, allowed] = await Promise.all([run('asks', 'advisor', 'no'), run('asks2', 'advisor', 'no'), run('asksever', 'advisor', 'no'), run('asks', 'leader', 'no'), run('asks', 'leader', 'yes')]);
  check(once === 'end_turn: prompt 1 received refusedprompt 2 received done', 'an advisor whose turn ended at a refused request is asked to go on, and answers', once);
  check(twice.startsWith('end_turn: ') && twice.includes('prompt 3 received done'), 'also when it asks for something again', twice);
  check(ever.startsWith('cancelled: ') && ever.includes('prompt 4 ') && !ever.includes('prompt 5 '), 'but not without end', ever);
  check(lead === 'cancelled: prompt 1 received refused' && allowed === 'end_turn: prompt 1 received allowed', "a leader's turn stays ended: the user refused, and says what to do instead", `${lead} / ${allowed}`);
  const t = make('asks', 'advisor');
  await t.ready;
  let answer: (v: string | null) => void = () => undefined;
  const p = t.d.prompt('check it', { ...t.ev, onPermission: () => new Promise((r) => (answer = r)) }).then((x) => x.stopReason, (e) => e.message);
  for (let i = 0; i < 100 && !t.text(); i++) await sleep(50);
  await sleep(200);
  void t.d.cancel();
  answer(null);
  const how = await p;
  check(how === 'cancelled' && t.text().startsWith('prompt 1 received') && !t.text().includes('prompt 2'), 'stopped by the user, it is not asked to go on', `${how}: ${t.text()}`);
  await t.d.dispose();
}

// The bridge closes its call to Ai-De when the agent cancels the tool call, so the asked agent is stopped.
{
  let open = 0;
  let closedEarly = 0;
  let plan = '';
  let by: unknown;
  const srv = http.createServer((req, res) => {
    if (req.url === '/bridge/plan_tasks') {
      by = req.headers['x-ai-de-bridge'];
      req.on('data', (d) => (plan += d));
      req.on('end', () => res.end(JSON.stringify(plan.includes('"files"') ? { ok: true, text: '받았어' } : { ok: false, error: '고쳐 줘' })));
      return;
    }
    req.resume();
    req.on('end', () => open++);
    res.on('close', () => {
      if (!res.writableEnded) {
        closedEarly++;
        open--;
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as any).port;
  const child = spawn(process.execPath, [path.join(root, 'dist', 'mcp-bridge.js')], {
    env: { ...process.env, AI_DE_BRIDGE_URL: `http://127.0.0.1:${port}`, AI_DE_BRIDGE_TOKEN: 'tok' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_agent', arguments: { agent: 'b', question: 'q' } } });
  const until = Date.now() + 5000;
  while (open < 1 && Date.now() < until) await sleep(50);
  check(open === 1, 'bridge call reaches the server');
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'timeout' } });
  await sleep(800);
  check(open === 0 && closedEarly === 1, 'notifications/cancelled closes the call', `open ${open}, closed early ${closedEarly}`);
  check(!out.includes('"id":5'), 'no reply is sent for the cancelled call');
  // The leader's plan, as it is sent and answered; what is wrong with it comes back as an error to fix.
  send({ jsonrpc: '2.0', id: 6, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'plan_tasks', arguments: { title: 't', tasks: [{ title: 'x', agent: 'b', work: 'w', done: 'd', files: ['a.ts'] }] } } });
  const reply = (id: number) => out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === id)?.result;
  for (const end = Date.now() + 5000; !reply(7) && Date.now() < end; ) await sleep(50);
  check(JSON.parse(plan).args.tasks[0].files[0] === 'a.ts' && by === 'tok' && reply(7)?.content[0].text === '받았어' && !reply(7).isError, 'plan_tasks reaches the server as it was called', plan);
  check(reply(6)?.tools.map((x: any) => x.name).join() === 'ask_agent,list_agents,plan_tasks', 'the bridge offers its three tools');
  send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'plan_tasks', arguments: { title: 't' } } });
  plan = '';
  for (const end = Date.now() + 5000; !reply(8) && Date.now() < end; ) await sleep(50);
  check(reply(8)?.isError === true && reply(8).content[0].text === '고쳐 줘', 'what is wrong with a plan comes back as an error', JSON.stringify(reply(8)));
  child.stdin.end();
  srv.closeAllConnections();
  srv.close();
}

console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
