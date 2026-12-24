// Several sessions at once (no AI calls): two of one project with scripted agents, which take turns only where they change
// files, and the server with sessions of two projects, whose agents are scripts/fake-acp.mjs.
// Usage: npx tsx scripts/sessions-test.ts [part/parts]   (needs git on PATH)
import { existsSync, mkdirSync, promises as fsPromises, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { nowOf } from '../src/core/now';
import type { AgentProfile, PermissionAsk, RoomEvent, RoomSettings } from '../src/core/types';
import { App, type SessionMeta } from '../src/server/app';
import { AppLog } from '../src/server/log';
import { base, check, failed, gate, git, makeRoom, mine, profiles, sleep, until, type Script } from './fake-room';

const ask = (kind: string, more: Partial<PermissionAsk> = {}): PermissionAsk => ({ title: kind, kind, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }], ...more });
const file = (name: string, f: string) => path.join(base, name, 'proj', f);
const one: Partial<RoomSettings> = { mode: 'lead', leaderId: 'a', memberIds: ['a'], autoApproveEdits: true, autoApproveCommands: true };

// 0. Which agents ask before they change files, and so need not wait to begin: also the app's own copy of one.
if (mine()) {
  const claude = profiles[0];
  const hold = gate();
  const s1 = await makeRoom('asks', one, { a: async (_p, _r, _n, { ev }) => (await ev.onPermission(ask('edit', { paths: ['x.txt'] })), await hold.wait, '끝') }, { session: '첫째' });
  const p1 = s1.post('고쳐 줘');
  await until(() => !!s1.room.folder.editing, 'the first one has the files');
  for (const command of ['$claude', '$claude-app']) {
    const s = await makeRoom('asks', one, { a: () => '설명' }, { session: command, beside: s1.room, profiles: [{ ...claude, command }] });
    await Promise.race([s.post('설명만 해 줘'), sleep(4000)]);
    check(s.agentMsgs().at(-1)?.text === '설명', `${command} answers while another session has the files`, s.room.snapshot().step);
    s.room.stop();
    await s.settled();
    await s.room.dispose();
  }
  hold.open();
  await p1;
  await s1.room.dispose();
}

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
  check(s2.room.snapshot().step === undefined && s2.room.snapshot().messages.some((m) => m.text.includes('「첫째」 세션이 파일을 고치는 동안 A도 이 앱에 묻지 않고 명령을 실행했어요.') && m.detail === 'npm run build'), 'a command that only looks waits for nobody, and one nobody was asked about is told of', s2.systemMsgs().join('|'));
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

  // What is news to the user: an answer that ended since they last had the session before their eyes.
  const fresh = (x: SessionMeta | undefined) => (x?.answered ?? 0) > (x?.seen ?? 0);
  const mine2 = () => told().list.find((x) => x.id === s2);
  check(fresh(mine2()) && !fresh(told().list.find((x) => x.id === s1)), 'an answer is news until it was seen, one under way is none yet');
  app.sawSession(s2);
  check(!fresh(mine2()), 'seen, it is none any more');
  await sleep(5);
  r2.reactAsUser(r2.snapshot().messages.at(-1)!.id, '👍');
  check(!fresh(mine2()), 'nor does a reaction make it new again');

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
  check(fresh(p1()?.list.find((x) => x.id === s1)) && !fresh(p1()?.list.find((x) => x.id === s2)), 'answered out of sight, it is news, also once it is closed');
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
  check(fresh(later.others[0].list.find((x) => x.id === s1)) && !fresh(later.others[0].list.find((x) => x.id === s2)), 'and so is what is news');
  await next.openProject(dirs[0], false, s2);
  check(!(next.state() as any).sessions.list.find((x: SessionMeta) => x.id === s2).now, 'and is read from its conversation once that is open');
  await next.shutdown();
}

// 5. What goes wrong while one waits: its agent ends, the new checkpoint fails, its role is taken away from elsewhere.
if (mine()) {
  const [first, asks] = [gate(), gate()];
  const s1 = await makeRoom('wrong', one, {
    a: async (_p, _r, n, { ev }) => {
      if (n === 1) {
        await ev.onPermission(ask('edit', { paths: ['one.txt'] }));
        writeFileSync(file('wrong', 'one.txt'), 'x\n');
        await first.wait;
      }
      return '끝';
    },
  }, { session: '첫째' });
  let died = false;
  const s2 = await makeRoom('wrong', one, {
    a: async (_p, _r, n, { ev }) => {
      const yes = ev.onPermission(ask('edit', { paths: ['two.txt'] }));
      if (n === 1) {
        void yes.catch(() => undefined);
        await until(() => s2.room.snapshot().step === 'files', 'it waits');
        died = true;
        throw new Error('프로그램이 끝났어요');
      }
      if ((await yes) === 'yes') writeFileSync(file('wrong', 'two.txt'), 'x\n');
      return '끝';
    },
  }, { session: '둘째', beside: s1.room });
  const p1 = s1.post('하나 만들어 줘');
  await until(() => existsSync(file('wrong', 'one.txt')), 'the first one writes');
  await s2.post('둘 만들어 줘');
  check(died && !s2.room.isBusy() && s2.room.snapshot().step === undefined, "one whose agent ended while it waited is over");
  // Its checkpoint is from before the first one's changes, and no new one can be made.
  const room2 = s2.room as any;
  const snap = room2.snap.bind(room2);
  room2.snap = async (label: string) => (label === '파일을 고치기 전' ? null : snap(label));
  const p2 = s2.post('다시 만들어 줘');
  await until(() => s2.room.snapshot().step === 'files', 'the second one waits again');
  first.open();
  await p1;
  await p2;
  check(existsSync(file('wrong', 'two.txt')) && !s1.room.folder.editing, 'and does not keep the files from the others', s2.systemMsgs().join('|'));
  const user = s2.room.snapshot().messages.filter((m) => m.author === 'user').at(-1)!;
  check(!user.checkpoint && !s2.agentMsgs().at(-1)!.files, 'without a new checkpoint there is none to go back to, rather than one that undoes what the others did', JSON.stringify([user.checkpoint, s2.agentMsgs().at(-1)!.files]));

  // The leader of one is asked in it, and the way to talk is changed in the other.
  let got: string | null | undefined;
  const s3 = await makeRoom('wrong', { ...one, autoApproveEdits: false }, {
    a: async (_p, _r, _n, { ev }) => {
      got = await ev.onPermission(ask('edit', { paths: ['three.txt'] }));
      await asks.wait;
      return '끝';
    },
  }, { session: '셋째', beside: s1.room });
  s1.room.updateSettings({ autoApproveEdits: false });
  const p3 = s3.post('셋 만들어 줘');
  await until(() => s3.room.snapshot().permissions.length === 1, 'its card');
  s1.room.updateSettings({ mode: 'chat' });
  await until(() => got !== undefined, 'an answer');
  check(got === 'no' && !s3.room.snapshot().permissions.length && (s3.drivers.a as any).role === 'advisor', 'one that may only give its opinion from now on is told so in every session', `${got} ${(s3.drivers.a as any).role}`);
  asks.open();
  await p3;
  for (const s of [s1, s2, s3]) await s.room.dispose();
}

// 6. A message two agents answer: undone, it leaves what another session changed while the first of them read.
if (mine()) {
  const [read, wrote, write] = [gate(), gate(), gate()];
  const chat: Partial<RoomSettings> = { mode: 'chat', memberIds: ['a', 'b'], executorIds: ['b'], autoApproveEdits: true, autoApproveCommands: true };
  const s1 = await makeRoom('both', chat, { a: async (_p, _r, _n, { cwd }) => (cwd === path.join(base, 'both', 'proj') ? await read.wait : writeFileSync(path.join(cwd, 'task.txt'), 'x\n'), '봤어요'), b: () => (writeFileSync(file('both', 'mine.txt'), 'x\n'), '고쳤어요') }, { git: true, session: '첫째' });
  const s2 = await makeRoom('both', chat, {
    b: async (_p, _r, n) => {
      writeFileSync(file('both', `theirs${n}.txt`), 'x\n');
      if (n === 2) wrote.open(), await write.wait;
      return '고쳤어요';
    },
  }, { session: '둘째', beside: s1.room });
  const p1 = s1.post('@a @b 봐 줘');
  await until(() => !!s1.drivers.a?.isBusy(), 'the first one reads');
  await s2.post('@b 만들어 줘');
  read.open();
  await p1;
  const user = s1.room.snapshot().messages.find((m) => m.author === 'user')!;
  await s1.room.checkpointRestore(user.checkpoint!);
  check(!existsSync(file('both', 'mine.txt')) && existsSync(file('both', 'theirs1.txt')), 'undoing a message leaves what another session changed while it was read');

  // What the app itself changes waits for no agent, so it is refused while one writes. A program that edits without asking (agy) has the files from the start.
  const t = (await s1.room.createTask('a', '하나', 'user'))!;
  await until(() => t.status === 'done' && !s1.room.isBusy(), 'the task');
  const p2 = s2.post('@b 하나 더');
  await wrote.wait;
  check(s1.room.folder.editing === s2.room, 'an agent that edits without asking has the files from its start');
  let why = '';
  await s1.room.mergeTask(t.id).catch((e) => (why = e.message));
  check(t.status === 'done' && !existsSync(file('both', 'task.txt')) && why.includes('「둘째」 세션이 파일을 고치는 중'), 'a task is not merged into files that another session changes', why);
  write.open();
  await p2;
  await s1.room.mergeTask(t.id);
  check(existsSync(file('both', 'task.txt')) && !s1.room.folder.editing, 'then it is, and the files are free');
  for (const s of [s1, s2]) await s.room.dispose();
}

// 7. The server while the window goes elsewhere: what was asked for lands where it was asked.
if (mine()) {
  const root = path.join(base, 'where');
  const dirs = ['p1', 'p2'].map((d) => path.join(root, d));
  for (const d of dirs) mkdirSync(d, { recursive: true });
  const data = path.join(root, 'data');
  mkdirSync(data, { recursive: true });
  const done = path.join(root, 'done.txt');
  const fake = (id: string, mode: string): AgentProfile => ({ ...profiles[0], id, name: id, command: process.execPath, args: [path.resolve('scripts/fake-acp.mjs'), mode], modes: { leader: 'default', advisor: 'plan' }, env: { FAKE_ACP_GATE: done } });
  writeFileSync(path.join(data, 'config.json'), JSON.stringify({ profiles: [fake('slow', 'waits'), fake('ok', 'ok')], recentProjects: [], upgrades: [] }));
  const events: any[] = [];
  const app = new App(data, (ev) => events.push(ev));
  const inner = app as any;
  await app.openProject(dirs[0]);
  const s1 = inner.project.data.activeSession as string;
  const s2 = await app.newSession();
  check(s2 !== s1 && app.requireRoom().id === s2, 'a new session says which it is');
  await app.setMember('slow', false, app.roomOf(s1));
  app.post('첫째에게', [], undefined, app.roomOf(s1));
  const r1 = app.roomOf(s1);
  check(r1.snapshot().messages.some((m) => m.text === '첫째에게') && !app.requireRoom().snapshot().messages.length && app.requireRoom().snapshot().settings.memberIds.includes('slow'), 'a message and a change of members go to the session they were meant for');
  let why = '';
  try {
    app.roomOf('nosuch');
  } catch (e: any) {
    why = e.message;
  }
  check(/닫혔어요/.test(why), 'and nowhere when that one is closed', why);
  await until(() => !r1.isBusy(), 'it has answered');

  // A change of a file that waits its turn, and the window opens another project meanwhile.
  const turn = gate();
  void app.requireRoom().folder.changeFiles(() => turn.wait);
  const made = app.changeFiles((at) => app.createEntry(at, 'new.txt', false));
  await app.openProject(dirs[1]);
  turn.open();
  await made;
  check(existsSync(path.join(dirs[0], 'new.txt')) && !existsSync(path.join(dirs[1], 'new.txt')), 'a file is made in the project it was asked for in');

  // The disk refuses what a session has to save: it stays open until that is written.
  await app.openProject(dirs[0], false, s1);
  const hash = inner.project.hash as string;
  const saved = path.join(data, 'rooms', hash, 'sessions', `${s1}.json`);
  renameSync(saved, `${saved}.was`);
  mkdirSync(saved);
  app.post('저장 안 되는 글');
  await until(() => !app.requireRoom().isBusy(), 'it has answered');
  await app.openProject(dirs[1]);
  check(!!inner.projects.get(hash)?.rooms.has(s1), 'a session that could not be saved stays open');
  rmdirSync(saved);
  inner.idleSince.set(inner.projects.get(hash).rooms.get(s1), 0);
  await inner.closeIdle();
  check(!inner.projects.has(hash) && readFileSync(saved, 'utf8').includes('저장 안 되는 글'), 'and is saved and closed once that works');

  // The same folder by another path has the same files.
  const link = path.join(root, 'link');
  symlinkSync(dirs[1], link, 'junction');
  await app.setMembers(['slow']);
  app.post('천천히 해 줘');
  const r2 = app.requireRoom();
  await until(() => r2.snapshot().messages.some((m) => m.streaming), 'it answers');
  why = '';
  await app.openProject(link).catch((e) => (why = e.message));
  check(why.includes('로도 열려 있고') && app.projectDir === dirs[1] && app.requireRoom() === r2, 'a folder where an AI works is not opened by another path too', why);
  // One that can't be opened leaves the window where it was.
  const enter = inner.enter;
  inner.enter = async () => {
    throw new Error('못 열어요');
  };
  await app.openProject(dirs[0]).catch((e) => (why = e.message));
  inner.enter = enter;
  check(why === '못 열어요' && app.requireRoom() === r2 && r2.isBusy() && inner.projects.size === 1, 'a project that does not open leaves the one before as it was', why);
  events.length = 0;
  await app.newSession();
  const list = (app.state() as any).sessions.list as SessionMeta[];
  check((list.find((x) => x.id === r2.id) as any)?.busy === 'turn', 'the windows are told which session answers');
  check(events.filter((e) => e.type === 'sessions').every((e) => e.sessions.list.some((x: SessionMeta) => x.id === r2.id)), 'and always get a list that goes with what they show');
  writeFileSync(done, '');
  await until(() => !r2.isBusy(), 'it is done');
  await app.openProject(link);
  check(app.projectDir === link, 'once nobody works there it opens');
  await app.shutdown();
  rmdirSync(link);
}

// 8. A repository and folders of it opened as projects of their own have files in common; and what else the server must not mix up.
if (mine()) {
  const root = path.join(base, 'nested');
  const data = path.join(root, 'data');
  const dirs = ['repo', 'repo/web', 'repo/api', 'far'].map((n) => path.join(root, n));
  for (const d of [data, ...dirs]) mkdirSync(d, { recursive: true });
  const fake = (id: string, mode: string): AgentProfile => ({ ...profiles[0], id, name: id, command: process.execPath, args: [path.resolve('scripts/fake-acp.mjs'), mode], modes: { leader: 'default', advisor: 'plan' } });
  writeFileSync(path.join(data, 'config.json'), JSON.stringify({ profiles: [fake('slow', 'waits')], recentProjects: [], upgrades: [] }));
  const app = new App(data, () => undefined);
  const inner = app as any;
  const folders: any[] = [];
  const held = new Set<string>();
  for (const d of dirs) {
    await app.openProject(d);
    const room = app.requireRoom();
    // Stays open though nothing runs in it.
    held.add(inner.project.hash);
    const busy = room.isBusy.bind(room);
    room.isBusy = () => held.has(inner.hash(d)) || busy();
    folders.push(room.folder);
  }
  const [repo, web, api, far] = folders;
  const who = [{}, {}, {}, {}, {}];
  const named = (n: string) => ({ title: () => n, turnRunning: () => false }) as any;
  const never = new Promise<void>(() => undefined);
  check(web.tryHold(who[0], named('웹')) && !repo.tryHold(who[1], named('전체')) && repo.editing?.title() === '웹', 'while a session changes files in a folder, one of the folder around it waits, and knows for whom');
  check(api.tryHold(who[2], named('서버')) && far.tryHold(who[3], named('먼 곳')), 'those that share no files go on');
  const got: string[] = [];
  void repo.hold(who[1], named('전체'), never).then(() => got.push('repo'));
  const n = [repo.edits, api.edits, far.edits];
  web.edited('x');
  check(repo.edits === n[0] + 1 && api.edits === n[1] && far.edits === n[2] && repo.lastEdit === undefined && web.lastEdit === 'x', 'what changed in one has changed in the other');
  web.release(who[0]);
  await sleep(20);
  check(!got.length, 'it goes on waiting while another folder in it is held');
  api.release(who[2]);
  await sleep(20);
  check(got.join() === 'repo' && !web.tryHold(who[0], named('웹')), 'and has them all once both are done');
  void web.hold(who[0], named('웹'), never).then(() => got.push('web'));
  void api.hold(who[2], named('서버'), never).then(() => got.push('api'));
  repo.release(who[1]);
  await sleep(20);
  check(got.join() === 'repo,web,api', 'then those in it go on at once', got.join());
  web.release(who[0]);
  api.release(who[2]);

  // Asked for in one project, with another one open by the time it is its turn.
  let why = '';
  const opening = app.openProject(dirs[0]);
  await app.newSession(dirs[3]).catch((e) => (why = e.message));
  await opening;
  check(why.includes('다른 프로젝트가 열려서') && inner.project.data.sessions.length === 1, 'a new session is not made in another project than the one it was asked for in', why);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const pic = app.addAttachment('a.png', png.toString('base64'), dirs[3]);
  check(existsSync(path.join(inner.attachmentsDir(inner.hash(dirs[3])), pic.id)), 'a picture goes to the project it was put in');

  // The log has no names of sessions and tasks: they are the user's words.
  inner.project.data.sessions[0].title = '비밀 프로젝트 이름';
  const log = new AppLog(data);
  log.private = (x) => app.withoutTitles(x);
  log.add('주의', '「비밀 프로젝트 이름」 세션이 파일을 고치는 중이에요. 「변경」 탭을 봐 주세요.');
  log.flush();
  const written = readFileSync(path.join(log.dir, 'app.log'), 'utf8');
  check(!written.includes('비밀') && written.includes('「…」 세션이') && written.includes('「변경」 탭'), 'the log names no session, but the buttons', written.trim());

  // The project's instructions: changed by someone else since the window read them, and a link out of the project.
  const ins = path.join(dirs[0], 'AI-DE.md');
  app.saveInstructions({ project: '하나', base: '' });
  writeFileSync(ins, '팀이 고침');
  utimesSync(ins, new Date(), new Date(Date.now() + 5000));
  why = '';
  try {
    app.saveInstructions({ project: '둘', base: '하나' });
  } catch (e: any) {
    why = e.message;
  }
  check(why.includes('바뀌었어요') && readFileSync(ins, 'utf8') === '팀이 고침', 'instructions changed elsewhere are not written over', why);
  app.saveInstructions({ project: '둘', base: '팀이 고침' });
  check(readFileSync(ins, 'utf8') === '둘', 'until the user has been told');

  // The disk is full: the file in the editor is not left cut short.
  writeFileSync(path.join(dirs[0], 'a.txt'), '처음 내용\n');
  const real = fsPromises.writeFile;
  let left = 1;
  (fsPromises as any).writeFile = async (f: string, d: any, ...rest: any[]) => {
    if (String(f).endsWith('a.txt') && left-- > 0) {
      await (real as any)(f, '처');
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    return (real as any)(f, d, ...rest);
  };
  why = '';
  await app.writeFile('a.txt', '새 내용\n', {}).catch((e) => (why = e.brief ?? e.message));
  (fsPromises as any).writeFile = real;
  check(why.includes('파일은 그대로') && readFileSync(path.join(dirs[0], 'a.txt'), 'utf8') === '처음 내용\n', 'a save that fails half-way leaves the file as it was', why);
  held.clear();
  await app.shutdown();
}

rmSync(base, { recursive: true, force: true });
console.log(failed() ? `\n${failed()}개 실패` : '\n모두 통과');
process.exit(failed() ? 1 : 0);
