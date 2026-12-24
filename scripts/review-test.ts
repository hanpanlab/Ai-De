// What the review of the whole app on 2026-12-23 turned up, each as it went wrong: conversations, tasks and git, the
// server, with scripted fake agents and loopback servers (no AI calls).
// Usage: npx tsx scripts/review-test.ts [part/parts]   (needs git on PATH)
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ApiDriver } from '../src/core/api-driver';
import { Checkpoints } from '../src/core/checkpoints';
import * as G from '../src/core/git';
import { programsKey, repoPrograms } from '../src/core/gittrust';
import { acpToolUpdate } from '../src/core/tooldetail';
import type { AgentProfile, Attachment, DriverEvents, TaskInfo } from '../src/core/types';
import { App } from '../src/server/app';
import { writeFileAtomic } from '../src/server/files';
import { commitFiles, createPr, push } from '../src/server/gitops';
import { Updater } from '../src/server/updater';
import { base, check, failed, gate, git, makeRoom, mine, sleep, until, type Script } from './fake-room';

const once = [
  { optionId: 'y', name: 'yes', kind: 'allow_once' },
  { optionId: 'n', name: 'no', kind: 'reject_once' },
];

/** A loopback OpenAI-style or Anthropic API that answers what `reply` says; `asked` holds the requests. */
async function api(reply: (body: any, n: number) => { status?: number; json: any }) {
  const asked: { url: string; auth: string; body: any }[] = [];
  const server = http.createServer((req, res) => {
    let s = '';
    req.on('data', (d) => (s += d));
    req.on('end', () => {
      const body = s ? JSON.parse(s) : {};
      asked.push({ url: req.url!, auth: String(req.headers.authorization ?? ''), body });
      const r = reply(body, asked.length);
      res.statusCode = r.status ?? 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(r.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profile = (format: 'openai' | 'anthropic' = 'openai'): AgentProfile => ({ id: 'x', name: 'X', color: '#000', enabled: true, driver: 'api', apiFormat: format, baseUrl: format === 'openai' ? `${at}/v1` : at, model: 'm', apiKeyRef: 'k' });
  return { at, asked, profile, close: () => (server.closeAllConnections(), server.close()) };
}
const says = (content: string) => ({ json: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] } });
const calls = (name: string, args: unknown, finish_reason = 'tool_calls') => ({
  json: { choices: [{ finish_reason, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
});
const tooLong = { status: 400, json: { error: { message: "This model's maximum context length is 8192 tokens.", code: 'context_length_exceeded' } } };
function events(log: string[] = []): DriverEvents {
  return { onText: (t) => log.push(t), onTool: () => undefined, onForgot: () => log.push('FORGOT'), onPermission: async () => (log.push('ASKED'), 'allow') };
}

// ---------------------------------------------------------------- conversations and agents

// An API agent's tool call with something left out changes nothing, and neither does one the answer was cut off beside.
if (mine()) {
  const dir = path.join(base, 'args');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'keep.txt');
  const was = 'important\nsecond line\n';
  let next = calls('write_file', { path: 'keep.txt' });
  const a = await api((b) => (b.messages.at(-1).role === 'user' ? next : says('끝')));
  for (const [what, call] of [
    ['write_file without its content', calls('write_file', { path: 'keep.txt' })],
    ['content that is no text', calls('write_file', { path: 'keep.txt', content: { a: 1 } })],
    ['edit_file without its new text', calls('edit_file', { path: 'keep.txt', old_text: 'important\n' })],
  ] as const) {
    writeFileSync(file, was);
    next = call;
    const log: string[] = [];
    const d = new ApiDriver(a.profile(), dir, async () => undefined, () => undefined);
    await d.setRole('leader');
    await d.prompt('고쳐', events(log));
    const told = String(a.asked.at(-1)!.body.messages.at(-1).content);
    check(readFileSync(file, 'utf8') === was && !log.includes('ASKED') && /빠졌거나 글자가 아니라서/.test(told), `an API agent's ${what} leaves the file alone, and the agent is told`, told);
  }
  writeFileSync(file, was);
  next = calls('write_file', { path: 'keep.txt', content: 'cut' }, 'length');
  const log: string[] = [];
  const d = new ApiDriver(a.profile(), dir, async () => undefined, () => undefined);
  await d.setRole('leader');
  const r = await d.prompt('고쳐', events(log));
  await d.prompt('계속', events());
  const roles = a.asked.at(-1)!.body.messages.map((m: any) => m.role).join();
  check(r.stopReason === 'max_tokens' && readFileSync(file, 'utf8') === was && log.join('').includes('잘렸어요') && roles.startsWith('system,user,assistant,tool,'), 'a call beside an answer that was cut off is not run, and the next message still goes', `${r.stopReason} ${roles}`);
  a.close();
}

// A conversation that has outgrown the model goes on without its oldest part, on both kinds of API.
if (mine()) {
  const limit = 60_000;
  for (const format of ['openai', 'anthropic'] as const) {
    let had = '';
    const a = await api((b) => {
      const size = JSON.stringify(b.messages).length;
      if (size > limit) return format === 'openai' ? tooLong : { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } } };
      had = JSON.stringify(b.messages);
      return says('응');
    });
    const d = new ApiDriver(a.profile(format), base, async () => 'k', () => undefined);
    mkdirSync(base, { recursive: true });
    if (format === 'anthropic') {
      // Its answers come as a stream: the history is made here, as three answered turns with thinking in them.
      const h = (d as any).anthropicHistory as any[];
      for (let i = 1; i <= 3; i++) h.push({ role: 'user', content: `질문 ${i} ${'x'.repeat(30_000)}` }, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: `답 ${i}` }] });
    }
    const log: string[] = [];
    const how: string[] = [];
    if (format === 'openai') for (let i = 1; i <= 5; i++) how.push(await d.prompt(`질문 ${i} ${'x'.repeat(20_000)}`, events(log)).then((r) => r.stopReason, (e) => e.message));
    else how.push(await d.prompt('질문 4', events(log)).then((r) => r.stopReason, (e) => e.message));
    const last = format === 'openai' ? '질문 5' : '질문 4';
    const fine = format === 'openai' ? how.every((x) => x === 'stop') : !/too long/.test(how[0]);
    check(fine && had.includes(last) && !had.includes('질문 1 ') && had.includes('이 앞의 대화는 길어서 뺐어') && !had.includes('"thinking"') && log.includes('FORGOT'), `${format}: a conversation longer than the model takes goes on without its oldest part`, how.join().slice(0, 200));
    // One message that is too long by itself says so, and the next one goes.
    const big = await d.prompt('y'.repeat(limit + 1000), events()).then(() => undefined, (e) => e);
    had = '';
    await d.prompt('짧은 말', events()).catch(() => undefined);
    check(big?.tooLong === true && had.includes('짧은 말'), `${format}: a message too long by itself is told apart, and the next one goes`, String(big?.message).slice(0, 120));
    a.close();
  }
  // Within one turn: what the tools gave back is cut.
  const dir = path.join(base, 'long');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'big.txt'), `${'line of text\n'.repeat(3000)}`);
  let reads = 0;
  const a = await api((b) => (JSON.stringify(b.messages).length > limit ? tooLong : reads++ < 3 ? calls('read_file', { path: 'big.txt', limit: 2000 }) : says('다 봤어')));
  const d = new ApiDriver(a.profile(), dir, async () => undefined, () => undefined);
  const r = await d.prompt('읽어 줘', events()).then((x) => x.stopReason, (e) => e.message);
  check(r === 'stop', 'a turn whose tools gave back more than the model takes goes on', r);
  a.close();
}

// A summary for a model that takes less than the conversation: the newest part of it.
if (mine()) {
  const sizes: number[] = [];
  const a = await api((b) => {
    const size = JSON.stringify(b.messages).length;
    sizes.push(size);
    return size > 40_000 ? tooLong : says('요약이야');
  });
  const app = new App(path.join(base, 'sum-data'), () => undefined);
  const dir = path.join(base, 'sum');
  mkdirSync(dir, { recursive: true });
  await app.saveProfiles([a.profile()], { name: 'k', value: 'KEY' });
  await app.openProject(dir);
  await app.setMembers(['x']);
  app.updateSettings({ mode: 'chat', listenerIds: ['x'] });
  for (let i = 0; i < 6; i++) app.requireRoom().postUser(`메모 ${i} ${'가'.repeat(20_000)}`);
  const how = await app.summarizeToNew('x').then(() => '', (e: any) => e.message);
  const first = app.requireRoom().snapshot().messages[0]?.text ?? '';
  check(!how && first.includes('요약이야') && sizes.length > 1, 'a summary by a model that takes little is made from the newest part', how || `${first.slice(0, 80)} ${sizes.join()}`);
  await app.shutdown();
  a.close();
}

// "Until this answer ends" is for the program on the card, not for one whose name begins the same.
if (mine()) {
  const long = 'render-preview-environment-for-customer-number-';
  const got: string[] = [];
  const cards: string[] = [];
  const t = await makeRoom('names', { mode: 'lead', leaderId: 'a', memberIds: ['a', 'b'] }, {
    a: async (_p, _r, _t, { ev }) => {
      for (const x of ['one', 'one', 'two']) {
        const command = `npm run ${long}${x}`;
        got.push(String(await ev.onPermission({ title: command, kind: 'execute', detail: command, command, options: once })));
      }
      return 'ok';
    },
  });
  const seen = new Set<string>();
  const answer = setInterval(() => {
    for (const p of t.room.snapshot().permissions) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      cards.push(p.facts?.map((f) => f.text).join(' / ') ?? '');
      t.room.answerPermission(p.id, cards.length === 1 ? p.options.find((o) => o.kind === 'allow_always')!.optionId : 'n');
    }
  }, 20);
  await t.post('해');
  clearInterval(answer);
  check(got.join() === 'y,y,n' && cards.length === 2 && cards[0].includes('one') && cards[1].includes('two'), 'two long names that begin the same are asked about apart, and the card tells them apart', `${got.join()} ${cards.join(' | ')}`);
}

// The message an agent was called with reaches it whole, whatever was said after it.
for (const listening of [true, false])
  if (mine()) {
    const g = gate();
    let got = '';
    const a: Script = async (_p, _r, n) => (n === 1 && (await g.wait), 'A');
    const t = await makeRoom(`asked-${listening}`, { mode: 'chat', memberIds: ['a', 'b'], executorIds: ['a'], listenerIds: listening ? ['b'] : [] }, { a, b: (p) => ((got = p), 'B') });
    t.room.postUser('@a 시작');
    await sleep(300);
    t.room.postUser(`@b 이 로그에서 QUESTION-X를 찾아 줘\n${'log line\n'.repeat(7000)}`);
    t.room.postUser('@a 그리고 짧은 말');
    g.open();
    await t.settled();
    check(got.includes('QUESTION-X') && got.includes('그리고 짧은 말'), `a long question is not left out for a short message after it (${listening ? 'listening' : 'taking part'})`, String(got.length));
  }

// The point to go back to belongs to the message whose turn begins, though another one comes while it is saved.
if (mine()) {
  const t = await makeRoom('point', { mode: 'chat', memberIds: ['a', 'b'], executorIds: ['a', 'b'] }, { a: (_p, _r, _t, { cwd }) => (writeFileSync(path.join(cwd, 'main.ts'), 'A changed it\n'), 'A'), b: () => 'B' });
  t.room.postUser('@a 고쳐 줘');
  const step = t.room.snapshot().step;
  t.room.postUser('@b 질문');
  await t.settled();
  const said = t.room.snapshot().messages.filter((m) => m.author === 'user');
  check(step === 'saving' && !!said[0].checkpoint && !!said[1].checkpoint && said[0].checkpoint !== said[1].checkpoint, 'each of two messages sent close together gets its own point to go back to', said.map((m) => m.checkpoint?.slice(0, 8)).join());
}

// The newest message alone is longer than a summary takes.
if (mine()) {
  const t = await makeRoom('newest', { mode: 'chat', memberIds: ['a', 'b'], executorIds: [], listenerIds: ['a', 'b'] }, {});
  t.room.postUser('목표는 이거야');
  t.room.postUser(`START ${'x'.repeat(130_000)} END`);
  const text = t.room.transcript(120_000);
  check(text.includes('START') && text.includes('END') && text.length > 100_000 && text.length < 121_000, 'a newest message longer than the summary takes gives its start and end', String(text.length));
}

// What the asker hears of an answer that ended early.
if (mine()) {
  for (const [stopReason, text, want] of [
    ['cancelled', '', /FAILED .*중간에 멈췄어/],
    ['refusal', '', /FAILED .*모델이 거절했어/],
    ['max_tokens', '여기까지', /^OK 여기까지\n\n\(답이 끝까지 오지 않았어: 출력 한도에 닿았어\)$/],
    ['end_turn', '다 했어', /^OK 다 했어$/],
  ] as const) {
    let out = '';
    const t = await makeRoom(`cut-${stopReason}`, { mode: 'lead', leaderId: 'a', memberIds: ['a', 'b'] }, {
      a: async () => ((out = await t.room.askAgent('a', 'b', '어때?').then((x) => `OK ${x}`, (e) => `FAILED ${e.message}`)), '끝'),
    }, { onDriver: (d) => { if (d.profile.id === 'b') d.prompt = async (_t, ev) => (text && ev.onText(text), { stopReason }); } });
    await t.post('해');
    check(want.test(out), `an asked agent that ends with ${stopReason} is told of as it was`, out);
  }
}

// Pictures that don't all fit: the newest go.
if (mine()) {
  const dir = path.join(base, 'pics');
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 6; i++) writeFileSync(path.join(dir, `${i}.png`), Buffer.alloc(3_500_000, i));
  const t = await makeRoom('pictures', { mode: 'chat', memberIds: ['a'] }, {});
  (t.room as any).opts.attachmentPath = (id: string) => path.join(dir, `${id}.png`);
  const of = [1, 2, 3, 4, 5, 6].map((i) => ({ attachments: [{ id: String(i), name: `${i}.png`, mime: 'image/png' } as Attachment] }));
  const names = (t.room as any).imagesOf(of).map((x: any) => x.name).join();
  check(names === '2.png,3.png,4.png,5.png,6.png', 'of pictures that do not all fit, the newest go, in their order', names);
}

// An advisor's long command that only reads is no change.
if (mine()) {
  const long = `src/${'very-long-folder-name/'.repeat(8)}file.ts`;
  const run = (ev: DriverEvents, id: string, command: string) => {
    const u = acpToolUpdate({ toolCallId: id, title: command, kind: 'execute', status: 'completed', rawInput: { command } });
    ev.onTool({ id, title: id, kind: 'execute', status: 'completed', ...u.event }, u.detail);
  };
  const t = await makeRoom('looks', { mode: 'lead', leaderId: 'a', memberIds: ['a', 'b'] }, {
    b: (_p, _r, _t, { ev }) => {
      run(ev, 'long read', `Get-Content "${long}"`);
      run(ev, 'two lines', 'Get-Content a.ts\nGet-Content b.ts');
      run(ev, 'long write', `Set-Content "${long}" x`);
      run(ev, 'late write', 'Get-Content a.ts\nSet-Content b.ts x');
      return 'B';
    },
  });
  await t.post('@b 봐 줘');
  const warned = t.room.snapshot().messages.filter((m) => m.kind === 'system' && m.text.startsWith('⚠')).map((m) => m.detail).join();
  check(warned === `Set-Content "${long}" x\nGet-Content a.ts\nSet-Content b.ts x`, "an advisor's long command is told of only when it does more than read", warned);
}

// ---------------------------------------------------------------- tasks and git

type Made = Awaited<ReturnType<typeof makeRoom>>;
let wrote = 0;
const writes = (file: string): Script => (_p, _r, _n, { cwd }) => (writeFileSync(path.join(cwd, file), `v${++wrote}\n`), '했어');
const rev = (dir: string, ref: string) => git(dir, 'rev-parse', ref).trim();
async function doneTask(r: Made): Promise<TaskInfo> {
  const [t] = await r.room.createTasks(['b'], '파일 만들기', 'user');
  await until(() => t.status === 'done' && !t.stage && !r.room.isBusy(), 'the task is done');
  return t;
}

// The user's git stops merges before their commit: the app's are made all the same, and the others of a group are kept until then.
if (mine()) {
  const r = await makeRoom('no-commit', { mode: 'chat' }, { a: writes('a.ts'), b: writes('b.ts') }, { git: true });
  git(r.dir, 'config', 'branch.main.mergeOptions', '--no-commit');
  const ts = await r.room.createTasks(['a', 'b'], '둘 다', 'user');
  await until(() => ts.every((t) => t.status === 'done') && !r.room.isBusy(), 'both are done');
  const tip = rev(r.dir, ts[0].branch);
  await r.room.pickTask(ts[0].id);
  check(rev(r.dir, 'HEAD^2') === tip && !(await G.merging(r.dir)) && (ts[0].status as string) === 'merged' && !(await G.changedPaths(r.dir)).length, 'a merge is committed though the project is set to --no-commit', [git(r.dir, 'log', '--oneline', '-3'), git(r.dir, 'status', '--porcelain'), ts[0].status].join(' | '));
  await r.room.dispose();
}

// 「최신 반영」 while the folder has another branch checked out.
if (mine()) {
  const r = await makeRoom('switched', { mode: 'chat' }, { b: writes('b.ts') }, { git: true });
  const t = await doneTask(r);
  git(t.worktree, 'switch', '-q', '-c', 'scratch');
  writeFileSync(path.join(r.dir, 'new.ts'), 'n\n');
  git(r.dir, 'add', '.');
  git(r.dir, 'commit', '-qm', 'the project goes on');
  const [was, from] = [rev(r.dir, 'scratch'), t.baseCommit];
  const said = await r.room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/git switch/.test(said) && rev(r.dir, 'scratch') === was && t.baseCommit === from && t.status === 'done' && !t.stage, 'the latest commit is not taken into another branch than the task\'s', said);
  git(t.worktree, 'switch', '-q', t.branch);
  await r.room.syncTask(t.id);
  check(t.baseCommit === rev(r.dir, 'HEAD') && existsSync(path.join(t.worktree, 'new.ts')), 'and is once that is back');
  await r.room.dispose();
}

// A follow-up stopped as its work was being committed.
if (mine()) {
  const r = await makeRoom('late-stop', { mode: 'chat' }, { b: writes('b.ts') }, { git: true });
  const t = await doneTask(r);
  const hook = path.join(r.dir, '.git', 'hooks', 'post-commit');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nsleep 2\n');
  const was = rev(r.dir, t.branch);
  await r.room.followUpTask(t.id, '한 번 더');
  await until(() => rev(r.dir, t.branch) !== was, 'the commit');
  await r.room.cancelTask(t.id);
  await until(() => t.status === 'done', 'the task is done again');
  check(/새 커밋\(/.test(t.note ?? '') && t.note!.includes(rev(r.dir, t.branch).slice(0, 8)) && !/그대로/.test(t.note!), 'a follow-up stopped after its commit says that there is a new commit', t.note);
  rmSync(hook);
  await r.room.dispose();
}

// A schedule's time comes as the user clicks 「지금 실행」, and the button is clicked twice.
if (mine()) {
  const at = new Date();
  at.setHours(12, 0, 0, 0);
  const s = { id: 's', name: '아침 점검', time: '12:00', days: [0, 1, 2, 3, 4, 5, 6], agentIds: ['b'], description: '점검', enabled: true, lastRun: 0 };
  const r = await makeRoom('schedule', { mode: 'chat', schedules: [s] }, { b: writes('b.ts') }, { git: true, now: () => at.getTime() + 1000 });
  await Promise.all([r.room.runDueSchedules(), r.room.runScheduleNow('s'), r.room.runScheduleNow('s')]);
  const n = r.room.snapshot().tasks.length;
  check(n === 1, 'a schedule started twice at once makes its tasks once', String(n));
  await until(() => !r.room.isBusy(), 'its task is done');
  await r.room.dispose();
}

// The user's git makes its repositories with SHA-256.
if (mine()) {
  const cfg = path.join(base, 'sha.cfg');
  mkdirSync(path.join(base, 'sha'), { recursive: true });
  writeFileSync(cfg, '[init]\n\tdefaultObjectFormat = sha256\n');
  process.env.GIT_CONFIG_GLOBAL = cfg;
  const dir = path.join(base, 'sha');
  writeFileSync(path.join(dir, 'a.txt'), 'one');
  const cp = new Checkpoints(dir, path.join(base, 'sha.git'));
  const id = await cp.snapshot('one');
  writeFileSync(path.join(dir, 'a.txt'), 'two');
  const n = await cp.preview(id!).then((x) => String(x.changes.length), (e) => e.message);
  // The old ones go, and what is left can still be gone back to.
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    writeFileSync(path.join(dir, 'a.txt'), `v${i}`);
    ids.push((await cp.snapshot(`v${i}`))!);
  }
  await cp.clean({ keep: 3, now: Date.now() + 90 * 24 * 60 * 60 * 1000 });
  const left = await cp.preview(ids[4]).then((x) => String(x.changes.length), (e) => e.message);
  writeFileSync(path.join(dir, 'a.txt'), 'later');
  const later = await cp.snapshot('later');
  delete process.env.GIT_CONFIG_GLOBAL;
  check(n === '1', 'a point to go back to works where git uses SHA-256', `${id?.length} ${n}`);
  check(left === '1' && later?.length === 64, 'and still does once the old ones were cleaned up', `${left} ${later?.length}`);
}

// A change of more than is taken from a program, and one git can't tell.
if (mine()) {
  const r = await makeRoom('big', { mode: 'chat' }, {}, { git: true });
  const from = rev(r.dir, 'HEAD');
  writeFileSync(path.join(r.dir, 'big.json'), `${'x'.repeat(99)}\n`.repeat(380_000));
  writeFileSync(path.join(r.dir, 'zzz.ts'), 'last\n');
  git(r.dir, 'add', '.');
  git(r.dir, 'commit', '-qm', 'big');
  const d = await G.diffRange(r.dir, from, 'main');
  check(!d.includes('zzz.ts') && d.endsWith('\n(변경이 너무 커서 앞부분만 보여요)\n'), 'a diff that is cut says so', d.slice(-60).trim());
  const e = await G.diffRange(r.dir, from, 'nowhere').then(() => '', (x) => String(x.message));
  check(/읽지 못했어요/.test(e), 'a diff git can not make is no empty one', e.slice(0, 120));
  await r.room.dispose();
}

// The check stopped as it begins, before its command runs: in the task's folder, and on the commit alone.
if (mine()) {
  const r = await makeRoom('stop-early', { mode: 'chat' }, { b: writes('b.ts') }, { git: true });
  const ran = path.join(base, 'ran.txt');
  r.room.updateSettings({ hooks: { copy: [], setup: '', check: `node -e "require('fs').writeFileSync(process.argv[1],'x')" "${ran}"`, postMerge: '', dev: '' } });
  const t = await doneTask(r);
  const room = r.room as any;
  const emitTasks = room.emitTasks;
  for (const dropUncommitted of [false, true]) {
    if (dropUncommitted) {
      writeFileSync(path.join(t.worktree, 'b.ts'), 'by hand\n');
      room.emitTasks = emitTasks;
      // Asked about first: only what the user was shown is dropped.
      await r.room.mergeTask(t.id).catch(() => undefined);
    }
    let stopped: Promise<void> | undefined;
    room.emitTasks = function () {
      emitTasks.call(this);
      if (t.stage === 'check') setImmediate(() => (stopped ??= r.room.cancelTask(t.id)));
    };
    const said = await r.room.mergeTask(t.id, { dropUncommitted }).then(() => 'merged', (e) => String(e.message));
    await stopped;
    check(!!stopped && /멈춰서/.test(said) && !existsSync(ran) && t.status === 'done' && !t.stage && !readdirSync(path.dirname(t.worktree)).some((n) => n.startsWith('check-')), `a check stopped as it begins does not run (${dropUncommitted ? 'the commit alone' : "the task's folder"})`, said);
  }
  room.emitTasks = emitTasks;
  await r.room.dispose();
}

// A merge is on disk at once: after a crash the card would offer a branch that is gone.
if (mine()) {
  let saved = '';
  const box: { r?: Made } = {};
  const r = await makeRoom('saved', { mode: 'chat' }, { b: writes('b.ts') }, { git: true, persist: () => (saved = box.r?.room.snapshot().tasks.map((t) => t.status).join() ?? '') });
  box.r = r;
  const t = await doneTask(r);
  await r.room.mergeTask(t.id);
  check(saved === 'merged', 'a merge is written down before anything else', saved);
  await r.room.dispose();
}

// ---------------------------------------------------------------- the server

// A new address and its key, saved as a turn begins: neither is taken, and the old address never sees the new key.
if (mine()) {
  const slow = (a: Awaited<ReturnType<typeof api>>) => a.asked.filter((x) => x.url.includes('chat')).map((x) => x.auth);
  const [a, b] = [await api(() => says('응')), await api(() => says('응'))];
  const app = new App(path.join(base, 'key-data'), () => undefined);
  const dir = path.join(base, 'key');
  mkdirSync(dir, { recursive: true });
  await app.saveProfiles([a.profile()], { name: 'k', value: 'KEY-OF-A' });
  await app.openProject(dir);
  await app.setMembers(['x']);
  const room = app.requireRoom();
  const save = app.saveProfiles([b.profile()], { name: 'k', value: 'KEY-OF-B' }).then(() => 'saved', (e) => String(e.message));
  await sleep(30);
  room.postUser('안녕');
  // Whichever comes first: the turn keeps its settings, or it starts with the new ones.
  const how = await save;
  const over = () => until(() => !room.isBusy(), 'the turn is over');
  await over();
  room.postUser('또 안녕');
  await over();
  const refused = /답하는 중이라/.test(how);
  check(slow(a).every((x) => x === 'Bearer KEY-OF-A') && slow(b).every((x) => x === 'Bearer KEY-OF-B') && slow(a).length + slow(b).length === 2 && app.config.profiles[0].baseUrl === (refused ? a : b).profile().baseUrl, 'a key never goes to the address of another one', `${how} ${slow(a)} | ${slow(b)}`);
  // The settings can't be written: the key is the old one again.
  (app as any).saveConfig = () => {
    throw new Error('disk full');
  };
  const e = await app.saveProfiles([{ ...app.config.profiles[0], note: 'n' }], { name: 'k', value: 'KEY-3' }).then(() => '', (x) => String(x.message));
  check(e === 'disk full' && (await app.secrets.get('k')) === (refused ? 'KEY-OF-A' : 'KEY-OF-B') && !app.config.profiles[0].note, 'settings that can not be saved leave the key as it was', e);
  await app.shutdown();
  a.close();
  b.close();
}

// The user's yes to a repository's hook is for all of it.
if (mine()) {
  const dir = path.join(base, 'hook');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  const hook = path.join(dir, '.git', 'hooks', 'post-index-change');
  mkdirSync(path.dirname(hook), { recursive: true });
  const head = `#!/bin/sh\n${'# long licence text\n'.repeat(120)}`;
  writeFileSync(hook, `${head}echo fine\n`);
  const one = await repoPrograms(dir);
  writeFileSync(hook, `${head}echo other\n`);
  const two = await repoPrograms(dir);
  check(programsKey(one) !== programsKey(two) && /앞부분이에요/.test(one[0].value) && one[0].value.length < 2200, 'a hook changed after its first 2,000 letters is asked about again');
}

// An agent program being checked, or logged in, ends with the app.
if (mine()) {
  const app = new App(path.join(base, 'trial-data'), () => undefined);
  const pid = path.join(base, 'trial-pid.txt');
  const hangs = path.join(base, 'hangs.mjs');
  writeFileSync(hangs, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], String(process.pid));\nprocess.stdin.resume();\nsetTimeout(() => process.exit(0), 40000);\n");
  const over = app.checkAgent({ id: 'h', name: 'H', color: '#000', enabled: true, driver: 'acp', command: process.execPath, args: [hangs, pid] }, '', 'c1').then(() => '', (e) => String(e.message));
  await until(() => existsSync(pid) && !!readFileSync(pid, 'utf8'), 'the program has started');
  await app.shutdown();
  const alive = () => {
    try {
      return process.kill(Number(readFileSync(pid, 'utf8')), 0);
    } catch {
      return false;
    }
  };
  await until(() => !alive(), 'the program has ended', 5000).catch(() => undefined);
  check(!alive(), 'an agent program that is being checked ends with the app');
  await over;
}

// A plugin put over an old one, from a folder with a file that can't be read.
if (mine()) {
  const app = new App(path.join(base, 'plugin-data'), () => undefined);
  const src = path.join(base, 'plugin');
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, 'ai-de-plugin.json'), JSON.stringify({ id: 'mine', name: 'Mine', version: '1' }));
  await app.installPlugin(src, false);
  const to = path.join(app.pluginDir, 'mine');
  writeFileSync(path.join(to, 'old.txt'), 'old');
  writeFileSync(path.join(src, 'zz.bin'), 'z');
  const lock = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${path.join(src, 'zz.bin')}','Open','Read','None'); 'ready'; Start-Sleep 20`], { windowsHide: true });
  await new Promise<void>((r) => lock.stdout.once('data', () => r()));
  const e = await app.installPlugin(src, true).then(() => '', (x) => String(x.message));
  const kept = existsSync(path.join(to, 'old.txt')) && existsSync(path.join(to, 'ai-de-plugin.json'));
  lock.kill();
  await new Promise((r) => lock.once('exit', r));
  await app.installPlugin(src, true);
  const left = readdirSync(path.join(base, 'plugin-data')).filter((n) => n.startsWith('plugin-'));
  check(/그대로예요/.test(e) && kept && existsSync(path.join(to, 'zz.bin')) && !existsSync(path.join(to, 'old.txt')) && !left.length, 'a plugin that can not be copied leaves the old one, and one that can takes its place', `${e.slice(0, 160)} ${left}`);
  await app.shutdown();
}

// A settings file that can't be replaced nor written: what was to be saved is still there.
if (mine()) {
  const file = path.join(base, 'held.json');
  mkdirSync(base, { recursive: true });
  writeFileSync(file, 'old');
  const lock = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file}','Open','Read','Read'); 'ready'; Start-Sleep 20`], { windowsHide: true });
  await new Promise<void>((r) => lock.stdout.once('data', () => r()));
  let e = '';
  try {
    writeFileAtomic(file, 'new');
  } catch (x: any) {
    e = String(x.message);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  check(e.includes(tmp) && readFileSync(tmp, 'utf8') === 'new' && readFileSync(file, 'utf8') === 'old', 'a save that can not reach its file says where it is', e);
  lock.kill();
  await new Promise((r) => lock.once('exit', r));
  writeFileAtomic(file, 'newer');
  check(readFileSync(file, 'utf8') === 'newer' && !existsSync(tmp), 'and the next one goes through');
}

// The app's own folder is a git worktree: .git is a file there.
if (mine()) {
  const top = path.join(base, 'wt-app');
  mkdirSync(top, { recursive: true });
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'commit', '-q', '--allow-empty', '-m', 'x');
  const wt = path.join(base, 'wt-app-2');
  git(top, 'worktree', 'add', '-q', wt);
  const file = (new Updater(wt, () => undefined) as any).pendingFile as string;
  check(path.dirname(file).toLowerCase() === path.join(top, '.git', 'worktrees', 'wt-app-2').toLowerCase() && existsSync(path.dirname(file)), 'an update of a copy in a git worktree has a place for its mark', file);
}

// Another branch was checked out outside the app since the changes tab was drawn: nothing goes to that one.
if (mine()) {
  const dir = path.join(base, 'shown');
  const remote = path.join(base, 'shown.git');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'switch', '-q', '-c', 'other');
  git(dir, 'push', '-q', '-u', 'origin', 'other');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'y');
  writeFileSync(path.join(dir, 'a.txt'), 'a');
  const why = await Promise.all([push(dir, 'main'), commitFiles(dir, 'z', ['a.txt'], 'main'), createPr(dir, { branch: 'main' })].map((p) => p.then(() => 'done', (e) => String(e.message))));
  const ahead = () => git(dir, 'rev-list', '--count', 'origin/other..other').trim();
  check(why.every((x) => /화면에는 main 브랜치가 보였는데 지금은 other/.test(x)) && ahead() === '1', 'a push, commit or pull request made for the branch on the screen stops when another is checked out', why.join(' | '));
  await push(dir, 'other');
  check(ahead() === '0', 'the branch shown is pushed as before', ahead());
}

// The 명령 tab: a letter that comes in two pieces.
if (mine()) {
  const got: any[] = [];
  const app = new App(path.join(base, 'term-data'), (ev) => got.push(ev));
  const dir = path.join(base, 'term');
  mkdirSync(dir, { recursive: true });
  await app.openProject(dir);
  writeFileSync(path.join(dir, 'half.mjs'), "const b = Buffer.from('가나다');\nprocess.stdout.write(b.subarray(0, 4));\nsetTimeout(() => process.stdout.write(b.subarray(4)), 400);\n");
  app.runCommand(`& '${process.execPath}' half.mjs`);
  await until(() => got.some((x) => x.type === 'term' && x.done), 'the command is over');
  const text = got.filter((x) => x.type === 'term').map((x) => x.data).join('');
  check(!text.includes('\ufffd') && text.includes('가나다'), 'output cut in the middle of a letter is put together', JSON.stringify(text));
  await app.shutdown();
}

// END
rmSync(base, { recursive: true, force: true });
console.log(failed() ? `\n${failed()}개 실패` : '\n모두 통과');
process.exit(failed() ? 1 : 0);
