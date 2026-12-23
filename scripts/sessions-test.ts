// Several sessions at once (no AI calls): two of one project with scripted agents, which take turns only where they change
// files, and the server with sessions of two projects, whose agents are scripts/fake-acp.mjs.
// Usage: npx tsx scripts/sessions-test.ts [part/parts]   (needs git on PATH)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { nowOf } from '../src/core/now';
import type { AgentProfile, PermissionAsk, RoomEvent, RoomSettings } from '../src/core/types';
import { App, type SessionMeta } from '../src/server/app';
import { base, check, failed, gate, git, makeRoom, mine, profiles, sleep, until, type Script } from './fake-room';

const ask = (kind: string, more: Partial<PermissionAsk> = {}): PermissionAsk => ({ title: kind, kind, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }], ...more });
const file = (name: string, f: string) => path.join(base, name, 'proj', f);
const one: Partial<RoomSettings> = { mode: 'lead', leaderId: 'a', memberIds: ['a'], autoApproveEdits: true, autoApproveCommands: true };

// 1. Both answer at the same time; the one that wants to change files second waits for the first one's turn to end.
if (mine()) {
  const [read, first, wait] = [gate(), gate(), gate()];
  const got: string[] = [];
  const writer = (f: string, before: Promise<void>, after: Promise<void>): Script => async (_p, _r, _n, { ev }) => {
    await before;
    got.push(`${f} asks`);
    const yes = await ev.onPermission(ask('edit', { paths: [f] }));
    got.push(`${f} ${yes}`);
    if (yes === 'yes') writeFileSync(file('two', f), 'x\n');
    await after;
    return '끝';
  };
  const s1 = await makeRoom('two', one, { a: writer('one.txt', Promise.resolve(), first.wait) }, { session: '첫째' });
  const s2 = await makeRoom('two', one, { a: writer('two.txt', read.wait, wait.wait) }, { session: '둘째', beside: s1.room });
  const p1 = s1.post('하나 만들어 줘');
  await until(() => got.includes('one.txt yes'), 'the first one writes');
  const p2 = s2.post('둘 만들어 줘');
  await until(() => s2.drivers.a?.isBusy(), 'the second one answers meanwhile');
  check(s1.room.turnRunning() && s2.room.turnRunning(), 'two sessions of one folder answer at the same time');
  read.open();
  await until(() => s2.room.snapshot().step === 'files', 'it waits');
  await sleep(100);
  check(!got.includes('two.txt yes') && !existsSync(file('two', 'two.txt')) && s2.room.snapshot().waitsFor === '첫째', 'the second one waits to change files, and says for whom', JSON.stringify(got));
  const now = nowOf(s2.room.snapshot());
  check(now.after === '첫째' && now.agents.a.note === '다른 세션이 파일을 다 고치기를 기다려요', 'the map says so too');
  let refused = '';
  await s2.room.checkpointRestore('x').catch((e) => (refused = e.message));
  check(/답하는 중/.test(refused), 'files are not put back while one answers', refused);
  first.open();
  await p1;
  await until(() => got.includes('two.txt yes'), 'its turn comes');
  check(s2.room.snapshot().step === undefined, 'then it goes on');
  wait.open();
  await p2;
  const [m1, m2] = [s1.agentMsgs()[0], s2.agentMsgs()[0]];
  check(m1.files?.changes.map((c) => c.path).join() === 'one.txt' && m2.files?.changes.map((c) => c.path).join() === 'two.txt', 'each has only its own changes', JSON.stringify([m1.files?.changes, m2.files?.changes]));
  const user = s2.room.snapshot().messages.find((m) => m.author === 'user')!;
  await s2.room.checkpointRestore(user.checkpoint!);
  check(existsSync(file('two', 'one.txt')) && !existsSync(file('two', 'two.txt')), "undoing the second one leaves the first one's changes");
  check(s1.systemMsgs().some((m) => /이전 상태로 되돌렸어요: two\.txt/.test(m)), "the other session's agents hear of it");
  await s1.room.dispose();
  await s2.room.dispose();
}

// 2. Stopped while it waits; an agent that writes without asking waits from the start; one that writes all the same is told of.
if (mine()) {
  const [hold, quiet] = [gate(), gate()];
  const codex: AgentProfile = { ...profiles[0], modes: { leader: 'workspace-write' } };
  const s1 = await makeRoom('stop', one, {
    a: async (_p, _r, n, { ev }) => {
      if (n === 1) {
        await ev.onPermission(ask('edit', { paths: ['one.txt'] }));
        writeFileSync(file('stop', 'one.txt'), 'x\n');
        await hold.wait;
      }
      return '끝';
    },
  }, { session: '첫째' });
  let said: string | null | undefined;
  const s2 = await makeRoom('stop', one, {
    a: async (_p, _r, n, { ev }) => {
      if (n === 1) said = await ev.onPermission(ask('execute', { command: 'npm install left-pad' }));
      if (n === 2) {
        await ev.onPermission(ask('execute', { command: 'git status' }));
        ev.onTool({ id: 't', title: 'npm run build', kind: 'execute', status: 'completed', brief: 'npm run build' });
        await quiet.wait;
      }
      return '끝';
    },
  }, { session: '둘째', beside: s1.room });
  const s3 = await makeRoom('stop', one, { a: () => (writeFileSync(file('stop', 'three.txt'), 'x\n'), '끝') }, { session: '셋째', beside: s1.room, profiles: [codex] });
  const p1 = s1.post('만들어 줘');
  await until(() => existsSync(file('stop', 'one.txt')), 'the first one writes');
  const p2 = s2.post('설치해 줘');
  await until(() => s2.room.snapshot().step === 'files', 'the second one waits');
  s2.room.stop();
  await p2;
  check(said === null && s1.room.turnRunning(), 'stopped while it waits, it gets no leave, and the other one goes on', String(said));
  const again = s2.post('빌드해 줘');
  await until(() => s2.systemMsgs().some((m) => m.includes('묻지 않고')), 'the notice');
  check(s2.room.snapshot().step === undefined && s2.systemMsgs().some((m) => m.includes('「첫째」 세션이 파일을 고치는 동안 A도 이 앱에 묻지 않고 명령을 실행했어요: npm run build')), 'a command that only looks waits for nobody, and one nobody was asked about is told of', s2.systemMsgs().join('|'));
  const p3 = s3.post('만들어 줘');
  await until(() => s3.room.snapshot().step === 'files', 'the one that does not ask waits');
  check(!s3.drivers.a?.prompts.length && !existsSync(file('stop', 'three.txt')), 'an agent that writes without asking waits before it begins');
  hold.open();
  await p1;
  await p3;
  check(existsSync(file('stop', 'three.txt')) && s3.agentMsgs()[0].files?.changes.map((c) => c.path).join() === 'three.txt', 'its turn comes when the first one is done');
  quiet.open();
  await again;
  check(!s2.agentMsgs().at(-1)!.files, 'changes of others are not laid to one that waited for none');
  check(!s1.room.folder.editing && [s1, s2, s3].every((s) => !s.room.isBusy()), 'nobody keeps the files');
  for (const s of [s1, s2, s3]) await s.room.dispose();
}

// 3. Tasks and settings are the project's: seen in both sessions, run by the one they came from.
if (mine()) {
  const [g1, g2] = [gate(), gate()];
  const work = (f: string, g: { wait: Promise<void> }): Script => async (_p, _r, _n, { cwd }) => {
    await g.wait;
    writeFileSync(path.join(cwd, f), 'x\n');
    return '만들었어요.';
  };
  const st = { ...one, memberIds: ['a', 'b'], maxConcurrentTasks: 1 };
  let open = 1;
  const s1 = await makeRoom('tasks', st, { a: work('one.txt', g1) }, { git: true, session: 's1', open: () => open === 1 });
  const s2 = await makeRoom('tasks', { ...st, leaderId: 'b' }, { b: work('two.txt', g2) }, { session: 's2', beside: s1.room, open: () => open === 2 });
  const t1 = (await s1.room.createTask('a', '하나', 'user'))!;
  const t2 = (await s2.room.createTask('b', '둘', 'user'))!;
  await until(() => t1.status === 'running', 'the first task runs');
  check(t2.status === 'queued' && s1.room.snapshot().tasks.length === 2 && s2.room.snapshot().tasks.length === 2, "the limit of tasks at once is the project's, and both sessions show them all");
  check(!nowOf(s2.room.snapshot()).agents.a && nowOf(s1.room.snapshot()).agents.a?.doing === 'work', 'an agent is at work only in the session of its task');
  g1.open();
  await until(() => t1.status === 'done' && t2.status === 'running', "the other session's task has its place then");
  await until(() => !s1.room.isBusy(), 'the first session is free');
  check(s2.room.isBusy(), 'each is busy with its own task only');
  check(s1.systemMsgs().some((m) => m.includes(`작업 #${t1.id} 완료`)) && !s2.systemMsgs().some((m) => m.includes(t1.id)), 'what a task says goes to its session');
  g2.open();
  await until(() => t2.status === 'done' && !s2.room.isBusy(), 'the second is done');
  await s2.room.mergeTask(t1.id);
  check(existsSync(file('tasks', 'one.txt')) && s1.room.snapshot().tasks.find((t) => t.id === t1.id)?.status === 'merged' && s2.systemMsgs().some((m) => m.includes('병합했어요')), 'one can be merged from the other session, and is told of there');

  s1.room.updateSettings({ autoReview: true, leaderId: 'b' });
  const set = s2.room.snapshot().settings;
  check(set.autoReview && set.leaderId === 'b' && s1.room.snapshot().settings.leaderId === 'b', 'a setting of the project changes in both');
  s1.room.updateSettings({ leaderId: 'a', memberIds: ['a'] });
  check(s2.room.snapshot().settings.leaderId === 'b' && s2.room.snapshot().settings.memberIds.length === 2, "who takes part is each session's own");
  const due = new Date();
  s1.room.updateSettings({ schedules: [{ id: 'x', name: '점검', time: `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`, days: [0, 1, 2, 3, 4, 5, 6], agentIds: ['a'], description: '점검', enabled: true }] });
  for (const s of s1.room.snapshot().settings.schedules!) s.lastRun = 0;
  open = 2;
  await s1.room.runDueSchedules();
  check(s1.room.snapshot().tasks.length === 2, 'only the session in the window follows the clock');
  await s1.room.dispose();
  check(s2.room.snapshot().tasks.length === 2 && s1.room.folder.sessions.size === 1, 'closing one leaves the tasks to the other');
  await s2.room.dispose();
}

// 4. The server: sessions of two projects at once.
if (mine()) {
  const dirs = ['p1', 'p2'].map((d) => path.join(base, 'app', d));
  for (const d of dirs) mkdirSync(d, { recursive: true });
  git(dirs[0], 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dirs[0], 'a.txt'), 'a\n');
  const data = path.join(base, 'app', 'data');
  mkdirSync(data, { recursive: true });
  const reply = path.join(base, 'app', 'reply.txt');
  writeFileSync(reply, '어느 쪽으로 할까요?\n');
  const done = path.join(base, 'app', 'done.txt');
  const fake = (id: string, mode: string): AgentProfile => ({ ...profiles[0], id, name: id, command: process.execPath, args: [path.resolve('scripts/fake-acp.mjs'), mode], modes: { leader: 'default', advisor: 'plan' }, env: { FAKE_ACP_REPLY: reply, FAKE_ACP_GATE: done } });
  writeFileSync(path.join(data, 'config.json'), JSON.stringify({ profiles: [fake('slow', 'waits'), fake('say', 'say')], recentProjects: [], upgrades: [] }));
  const events: any[] = [];
  const app = new App(data, (ev) => events.push(ev));
  type Told = { activeId: string; list: SessionMeta[]; others: { dir: string; list: SessionMeta[] }[] };
  const told = (): Told => (app.state() as any).sessions;
  const here = () => told().activeId;
  const works = (x: SessionMeta | undefined) => Object.values(x?.now?.agents ?? {}).some((a) => a.doing === 'work');
  await app.openProject(dirs[0]);
  await app.setMembers(['slow']);
  const s1 = here();
  const r1 = app.requireRoom();
  app.post('천천히 해 줘');
  await until(() => r1.snapshot().messages.some((m) => m.streaming), 'the first session answers');

  await app.newSession();
  const s2 = here();
  await app.setMembers(['say']);
  check(s2 !== s1 && r1.turnRunning() && works(told().list.find((x) => x.id === s1)), 'a new session begins while the first one answers, and the list says that it does');
  let why = '';
  await app.deleteSession(s1).catch((e) => (why = e.message));
  check(/중단한 뒤에 지울/.test(why), 'one that works is not deleted', why);
  why = '';
  await app.gitBranch('x').catch((e) => (why = e.message));
  check(why.includes('「천천히 해 줘」 세션에서'), 'git waits for it, and names it', why);
  const hash = (app as any).project.hash;
  const names = await app.bridgeCall('list_agents', 'slow', {}, new AbortController().signal, `${hash}/${s1}`);
  const names2 = await app.bridgeCall('list_agents', 'say', {}, new AbortController().signal, `${hash}/${s2}`);
  check(names !== names2, "an agent's tools act in the session it is in");
  await app.bridgeCall('list_agents', 'slow', {}, new AbortController().signal, `${hash}/nosuch`).then(() => check(false, 'a closed one has no tools'), (e) => check(/닫혀/.test(e.message), 'a closed one has no tools'));
  events.length = 0;
  app.post('둘 중에 골라 줘');
  const r2 = app.requireRoom();
  await until(() => !r2.isBusy(), 'the second one answers');
  check(r1.isBusy() && r2.snapshot().messages.at(-1)!.text.includes('어느 쪽으로 할까요?'), 'and answers before the first one is done');
  const seen = events.filter((e) => e.type === 'room' && e.ev.type === 'message').map((e) => (e.ev as RoomEvent & { type: 'message' }).message.author);
  check(seen.includes('say') && !seen.includes('slow'), 'the window gets the messages of the session it shows', seen.join());

  await app.openProject(dirs[1]);
  const p1 = () => told().others.find((o) => o.dir === dirs[0]);
  check(app.projectDir === dirs[1] && works(p1()?.list.find((x) => x.id === s1)) && app.busy() && (await app.work()).length === 1, 'another folder opens beside it: the first one goes on there, and the app is busy');
  check(p1()?.list.find((x) => x.id === s2)?.now?.wait?.kind === 'question', 'what the session that was closed had asked is still told');
  await app.openProject(dirs[0], false, s1);
  check(app.requireRoom() === r1 && here() === s1 && r1.isBusy(), 'back in the first folder it is the same session, still at it');
  await app.openProject(dirs[1]);
  writeFileSync(done, '');
  await until(() => !r1.isBusy(), 'the first one is done');
  const saved = () => JSON.parse(readFileSync(path.join(data, 'rooms', hash, 'sessions', `${s1}.json`), 'utf8')).messages.at(-1).text;
  await (app as any).closeIdle();
  check(r1.snapshot().messages.at(-1)!.text.endsWith('done') && (app as any).projects.size === 2, 'done out of sight, it stays open for a while');
  (app as any).idleSince.set(r1, 0);
  await (app as any).closeIdle();
  check((app as any).projects.size === 1 && !app.busy() && saved().endsWith('done') && !works(p1()?.list.find((x) => x.id === s1)), 'and is saved and closed, with its project', saved());

  await app.switchSession(here());
  for (let i = 0; i < 5; i++) await app.newSession();
  await (app as any).closeIdle();
  check((app as any).project.rooms.size === 4, 'only a few that are done are kept', String((app as any).project.rooms.size));
  await app.shutdown();
  const next = new App(data, () => undefined);
  await next.openProject(dirs[1]);
  const later = (next.state() as any).sessions as Told;
  check(later.others[0]?.dir === dirs[0] && later.others[0].list.find((x) => x.id === s2)?.now?.wait?.text === '어느 쪽으로 할까요?', 'the question is there after a restart too');
  await next.openProject(dirs[0], false, s2);
  check(!(next.state() as any).sessions.list.find((x: SessionMeta) => x.id === s2).now, 'and is read from its conversation once that is open');
  await next.shutdown();
}

rmSync(base, { recursive: true, force: true });
console.log(failed() ? `\n${failed()}개 실패` : '\n모두 통과');
process.exit(failed() ? 1 : 0);
