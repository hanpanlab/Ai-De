// Connecting an AI: pick one, and the app does the rest in one go. An account way uses the maker's agent program on this
// PC: it is installed or updated when needed (told before, done on the button), then the login and the agent switched on.
// Beside it is an API key, which picks a model, and behind it the app's own copy of that program; a local AI is found by
// what runs on this computer. The guide's AI step and the AI 추가하기 window show this.
import { useEffect, useRef, useState } from 'react';
import type { LoginMethod } from '../core/acp-driver';
import { agentOf, chatModels, connectedProfile, LOCAL_SERVERS, PROVIDERS, recommendModel, TOOLS, usesWay, withProfile, type Provider, type Way } from '../core/providers';
import type { AgentProfile } from '../core/types';
import type { InstallInfo, LocalServer, ToolState } from '../server/tools';
import { call } from './api';
import { Icon } from './icons';
import { LoginChoices, splitLogin } from './login';
import { JoinSwitch, RoleChip } from './Members';
import { aiIcon, Avatar, membersOf, object, useApp, useModalKeys } from './util';

type LoginInfo = { agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string };

type Phase =
  | { at: 'idle' }
  /** The program is being installed; the login goes on by itself when it is there. */
  | { at: 'install' }
  | { at: 'check' }
  /** Waiting for a login in the browser. */
  | { at: 'login' }
  /** The login runs in the terminal; the user comes back when done. */
  | { at: 'terminal' }
  | { at: 'methods'; methods: LoginMethod[]; note?: string }
  | { at: 'pick'; models: string[]; model: string }
  | { at: 'done'; id: string; models?: string[] }
  /** `methods`: the ways to log in there are, when it was a login that failed. */
  | { at: 'error'; text: string; methods?: LoginMethod[] };

const MANUAL_NOTE = '로그인을 마쳤으면 「확인」을 눌러 주세요.';

/** What an account way's program needs before it can be used. */
function needs(w: Way | undefined, tools: ToolState | undefined): 'install' | 'update' | undefined {
  const t = w?.tool && tools?.[w.tool];
  if (!t) return undefined;
  if (w.kind === 'app') return t.app ? undefined : 'install';
  return !t.cli ? 'install' : t.old ? 'update' : undefined;
}

const installFor = (w: Way, installs: InstallInfo[]) => installs.find((i) => i.tool === w.tool && !!i.app === (w.kind === 'app'));

/** It didn't get installed the last time, and still isn't: why is told again to who was away then. */
function failedInstall(w: Way, state: { tools?: ToolState; installs: InstallInfo[] }): InstallInfo | undefined {
  const i = needs(w, state.tools) && installFor(w, state.installs);
  return i && i.state === 'failed' ? i : undefined;
}

/** What it takes, under the name. */
const TAKES: Record<Way['kind'], string> = { cli: '계정으로 로그인', app: '계정으로 로그인', api: 'API 키', local: '내 컴퓨터에서 실행' };

/**
 * `hidden`: out of the way while a terminal login runs; shown again, it checks that login. `onEnd` closes what this is in;
 * the guide goes on by itself.
 */
export function AiConnect({ hidden, onAway, onManual, onEnd }: { hidden: boolean; onAway: () => void; onManual: () => void; onEnd?: () => void }) {
  const { state } = useApp();
  const [open, setOpen] = useState<string | null>(null);
  const profiles = state.config?.profiles ?? [];
  // One may have been installed or updated outside the app since the last look.
  useEffect(() => void call('tools.look').catch(() => undefined), []);
  const v = PROVIDERS.find((x) => x.id === open);
  if (v) return <Connect key={v.id} v={v} hidden={hidden} onAway={onAway} onBack={() => setOpen(null)} onEnd={onEnd} />;

  const added = (x: Provider) => !!agentOf(profiles, x)?.enabled;
  /** What is going on with it, or what it lacks. */
  const news = (x: Provider): string => {
    const p = agentOf(profiles, x);
    const lacks = added(x) ? needs(x.ways.find((w) => usesWay(p!, w)), state.tools) : undefined;
    if (x.ways.some((w) => w.tool && state.installs.some((i) => i.tool === w.tool && i.state === 'running'))) return '설치하는 중…';
    if ((!added(x) || lacks) && x.ways.some((w) => failedInstall(w, state))) return '설치 실패';
    return lacks ? (lacks === 'update' ? '업데이트 필요' : '설치 필요') : '';
  };
  const [here, rest] = [PROVIDERS.filter(added), PROVIDERS.filter((x) => !added(x))];
  return (
    <div className="ai-list">
      {rest.length > 0 && (
        <>
          <h3>추가할 AI를 골라 주세요</h3>
          <div className="ai-grid">
            {rest.map((x) => {
              const says = news(x);
              return (
                <button key={x.id} className="ai-card" onClick={() => setOpen(x.id)}>
                  <Avatar name={x.name} color={x.color} icon={aiIcon(x.id)} size={28} />
                  <span className="ai-text">
                    <b>{x.name}</b>
                    <span className={says ? 'warn' : undefined}>{says || (x.hint ?? TAKES[x.ways[0].kind])}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {here.length > 0 && (
        <>
          <h3>이미 추가한 AI</h3>
          <div className="ai-here">
            {here.map((x) => {
              const says = news(x);
              return (
                <button key={x.id} className="ai-chip" title={`${x.name} 연결 보기`} onClick={() => setOpen(x.id)}>
                  <Avatar name={x.name} color={x.color} icon={aiIcon(x.id)} size={20} />
                  {x.name}
                  {says ? <span className="warn">{says}</span> : <span className="ok">✓</span>}
                </button>
              );
            })}
          </div>
        </>
      )}
      <p className="ai-other">
        찾는 AI가 없나요?{' '}
        <button className="link" onClick={onManual} title="목록에 없는 CLI나 API를 직접 적어서 추가해요">
          직접 설정하기
        </button>
      </p>
    </div>
  );
}

function Connect({ v, hidden, onAway, onBack, onEnd }: { v: Provider; hidden: boolean; onAway: () => void; onBack: () => void; onEnd?: () => void }) {
  const { state, act, toast, showTab } = useApp();
  const profiles = state.config?.profiles ?? [];
  const now = useRef(profiles);
  now.current = profiles;
  const agent = agentOf(profiles, v);
  const installOf = (x: Way) => installFor(x, state.installs);
  // Opened again while it installs, or after that ended: that way is shown.
  const [wayAt, setWayAt] = useState(() => {
    const running = v.ways.findIndex((x) => installOf(x)?.state === 'running');
    if (running >= 0) return running;
    if (agent) return Math.max(0, v.ways.findIndex((x) => usesWay(agent, x)));
    const ended = v.ways.findIndex((x) => failedInstall(x, state) || (installOf(x)?.state === 'done' && !needs(x, state.tools)));
    return Math.max(0, ended);
  });
  const w = v.ways[wayAt];
  const connected = !!agent?.enabled && usesWay(agent, w);
  const tool = w.tool;
  const program = tool && TOOLS[tool];
  const account = w.kind === 'cli' || w.kind === 'app';
  const lacks = needs(w, state.tools);
  const install = installOf(w);
  const notInstalled = (why?: string): Phase => ({ at: 'error', text: `${program!.name} 설치가 끝나지 못했어요.\n${why ?? ''}` });
  const [phase, setPhase] = useState<Phase>(() => (install?.state === 'running' ? { at: 'install' } : failedInstall(w, state) ? notInstalled(install?.error) : { at: 'idle' }));
  /** What runs now; a newer step or leaving makes an older one's answer count for nothing. */
  const turn = useRef('');
  const begin = () => (turn.current = `connect-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stop = () => {
    const id = turn.current;
    turn.current = '';
    if (id) void call('agents.checkCancel', { checkId: id }).catch(() => undefined);
  };
  useEffect(() => stop, []);

  const fail = (id: string, e: any, methods?: LoginMethod[]) => {
    if (turn.current === id) setPhase({ at: 'error', text: String(e?.message ?? e), methods });
  };

  /** Puts the agent in the list, switched on. */
  const save = async (id: string, profile: AgentProfile, models?: string[], key?: { name: string; value: string }) => {
    // Stopped while the check was on its way back.
    if (turn.current !== id) return;
    await call('agents.save', { profiles: withProfile(now.current, profile), key });
    if (turn.current === id) setPhase({ at: 'done', id: profile.id, models });
  };

  // ---------------------------------------------------------------- with an account

  /** Logged in already: switched on. Else the login starts, in the browser or the terminal. */
  const signIn = async (after?: 'terminal') => {
    const id = begin();
    setPhase({ at: 'check' });
    try {
      const profile = connectedProfile(now.current, v, w);
      const info = await call<LoginInfo>('agents.loginInfo', { profile });
      if (turn.current !== id) return;
      if (info.status === 'authenticated') return await save(id, profile);
      if (!info.status) {
        try {
          await call('agents.check', { profile, checkId: id });
          return await save(id, profile);
        } catch (e: any) {
          if (!/로그인이 필요해요/.test(String(e?.message ?? e))) throw e;
        }
      }
      if (turn.current !== id) return;
      const { main } = splitLogin(info.methods, !!state.room);
      if (after || !main || (main.kind === 'terminal' && !state.room)) return setPhase({ at: 'methods', methods: info.methods, note: after && '아직 로그인되지 않았어요.' });
      await logIn(main, info.methods);
    } catch (e) {
      fail(id, e);
    }
  };

  const logIn = async (m: LoginMethod, methods: LoginMethod[]) => {
    const id = begin();
    setPhase({ at: 'login' });
    try {
      const profile = connectedProfile(now.current, v, w);
      const r = await call<{ terminal?: string; notYet?: string }>('agents.login', { profile, methodId: m.id, loginId: id });
      if (turn.current !== id) return;
      if (r.terminal) {
        setPhase({ at: 'terminal' });
        onAway();
        showTab('term');
        toast(`오른쪽 터미널에서 ${v.name}의 로그인 안내를 따라 주세요. 끝나면 왼쪽 아래 버튼으로 돌아오면 돼요.`, 'info');
        return;
      }
      if (r.notYet) return setPhase({ at: 'methods', methods, note: `로그인했지만 아직 쓸 수 없어요 (${m.name}).\n${r.notYet}` });
      await save(id, profile);
    } catch (e) {
      fail(id, e, methods);
    }
  };

  /** The install before the one asked for here: how that ended is not this one's answer. */
  const last = useRef<number | undefined>(undefined);
  const updating = useRef(false);
  /** The program was put in on this way: that is the first of the steps shown. */
  const [installed, setInstalled] = useState(install?.state === 'running');
  const startInstall = (update = false) => {
    last.current = install?.startedAt;
    updating.current = update;
    setInstalled(true);
    setPhase({ at: 'install' });
    void call('tools.install', { tool, app: w.kind === 'app' }).catch((e) => setPhase({ at: 'error', text: String(e?.message ?? e) }));
  };
  const startAccount = () => (lacks ? startInstall() : void signIn());
  // Installed: straight on to the login. An update of a program in use only says it is done.
  useEffect(() => {
    if (phase.at !== 'install' || !install || install.startedAt === last.current) return;
    if (install.state === 'done') {
      if (updating.current) {
        updating.current = false;
        setPhase({ at: 'idle' });
        toast(`${program!.name} 업데이트를 마쳤어요. 다음에 시작할 때부터 새 버전이에요.`, 'info');
      } else void signIn();
    } else if (install.state === 'failed') setPhase(notInstalled(install.error));
    else if (install.state === 'cancelled') setPhase({ at: 'idle' });
  }, [install?.state, install?.startedAt, phase.at]);
  // Back from the terminal: the login is checked without another click.
  useEffect(() => {
    if (!hidden && phase.at === 'terminal') void signIn('terminal');
  }, [hidden]);

  // ---------------------------------------------------------------- with a key, or a server on this computer

  const [key, setKey] = useState('');
  // An agent that is there already may keep its key under a name of its own.
  const ref = connectedProfile(profiles, v, w, { newKey: !!key.trim() }).apiKeyRef;
  const keySaved = !!ref && state.secretNames.includes(ref);
  const keyToSave = () => (key.trim() && ref ? { name: ref, value: key.trim() } : undefined);

  const withKey = async () => {
    const id = begin();
    setPhase({ at: 'check' });
    try {
      const profile = connectedProfile(now.current, v, w, { newKey: !!key.trim() });
      const r = await call<{ models: { id: string }[] }>('agents.check', { profile, apiKey: key.trim(), checkId: id });
      if (turn.current !== id) return;
      const all = r.models.map((m) => m.id);
      const models = chatModels(all);
      if (!models.length) throw new Error(`키는 확인했는데 ${v.name}에서 쓸 수 있는 대화 모델이 없어요. 키의 권한이나 요금제를 확인해 주세요.`);
      const model = profile.model && all.includes(profile.model) ? profile.model : recommendModel(all, w.prefer);
      if (!model) return setPhase({ at: 'pick', models, model: '' });
      await save(id, { ...profile, model }, models, keyToSave());
      setKey('');
    } catch (e) {
      fail(id, e);
    }
  };

  const [servers, setServers] = useState<LocalServer[] | null>(null);
  const [server, setServer] = useState('');
  const find = async () => {
    setServers(null);
    setPhase({ at: 'idle' });
    const list = await call<LocalServer[]>('local.find').catch(() => []);
    setServers(list);
    const first = list.find((x) => x.models.length) ?? list[0];
    setServer(first?.id ?? '');
    const kept = first && agent && usesWay(agent, w) && first.models.includes(agent.model ?? '') ? agent.model! : undefined;
    setPhase({ at: 'pick', models: first?.models ?? [], model: kept ?? first?.models[0] ?? '' });
  };
  useEffect(() => {
    if (w.kind === 'local') void find();
  }, [w.kind]);

  const withModel = async (model: string) => {
    const id = begin();
    const models = phase.at === 'pick' ? phase.models : undefined;
    try {
      const baseUrl = w.kind === 'local' ? servers?.find((x) => x.id === server)?.baseUrl : undefined;
      const profile = connectedProfile(now.current, v, w, { model, baseUrl, newKey: !!key.trim() });
      await save(id, profile, models, keyToSave());
      setKey('');
      // The sidebar's model list comes from a check.
      if (w.kind === 'local') void call('agents.check', { profile }).catch(() => undefined);
    } catch (e) {
      fail(id, e);
    }
  };

  // ---------------------------------------------------------------- the view

  const leave = () => {
    stop();
    setPhase({ at: 'idle' });
  };
  const pickWay = (n: number) => {
    leave();
    setWayAt(n);
  };
  const busy = phase.at === 'install' || phase.at === 'check' || phase.at === 'login';
  const chosen = agent && profiles.find((p) => p.id === (phase.at === 'done' ? phase.id : agent.id));
  const site = (url: string, label: string, primary = false) => (
    <button className={`btn${primary ? ' primary' : ''}`} onClick={() => window.open(url, '_blank', 'noopener')} title={url}>
      {label} <Icon name="external" size={13} />
    </button>
  );
  const ownCopy = v.ways.findIndex((x) => x.kind === 'app');
  const halt = () => (phase.at === 'install' ? void act('tools.cancel', { tool }) : leave());

  return (
    <div className="ai-one">
      <div className="ai-head">
        <button className="icon-btn" title="목록으로" aria-label="목록으로" onClick={onBack} disabled={phase.at === 'login' || phase.at === 'check'}>
          <Icon name="back" />
        </button>
        <Avatar name={v.name} color={v.color} icon={aiIcon(v.id)} size={28} />
        <b>{v.name}</b>
        {connected && !lacks && phase.at !== 'done' && <span className="ai-state">✓ 연결됨</span>}
      </div>

      {phase.at === 'done' ? (
        <>
          <p className="ai-done">
            <span className="ok">✓</span> {object(v.name)} 추가했어요
          </p>
          {phase.models && phase.models.length > 0 && chosen && (
            <label className="ai-join">
              <span>모델</span>
              <select className="sel" value={chosen.model ?? ''} onChange={(e) => void act('agents.setModel', { id: chosen.id, model: e.target.value })}>
                {phase.models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
          )}
          {/* The guide has its own next step, and says who takes part later. */}
          {onEnd && state.room && chosen && <Joins p={chosen} />}
          {onEnd && (
            <button className="btn primary ai-go" onClick={onEnd}>
              완료
            </button>
          )}
          <button className="btn ghost ai-more" onClick={onBack}>
            AI 더 추가하기
          </button>
        </>
      ) : (
        <>
          {v.ways.filter((x) => x.kind !== 'app').length > 1 && phase.at !== 'terminal' && (
            <div className="ai-ways" role="group" aria-label="추가하는 방법">
              {v.ways.map((x, n) =>
                x.kind === 'app' ? null : (
                  <button key={x.kind} type="button" aria-pressed={account ? x.kind === 'cli' : n === wayAt} disabled={busy} onClick={() => pickWay(n)}>
                    {TAKES[x.kind]}
                  </button>
                ),
              )}
            </div>
          )}

          {account && program && (
            <>
              {phase.at === 'idle' && (
                <>
                  <p>
                    {w.about}
                    {!lacks && !connected && ' 이미 로그인돼 있으면 바로 추가돼요.'}
                  </p>
                  {lacks && (
                    <p className="ai-first">
                      {w.kind === 'app'
                        ? `버튼을 누르면 npm의 공식 패키지(${program.npm!.pkg}, ${program.npm!.size})로 먼저 설치해요.`
                        : lacks === 'update'
                          ? `이 PC의 ${program.name}는 버전이 낮아요. 버튼을 누르면 ${program.from}의 공식 설치 프로그램으로 먼저 업데이트해요.${program.updateNote ? ` ${program.updateNote}` : ''}`
                          : `이 PC에 ${program.name}가 없어요. 버튼을 누르면 ${program.from}의 공식 설치 프로그램으로 먼저 설치해요.`}
                    </p>
                  )}
                  <button className={`btn ai-go${connected && !lacks ? '' : ' primary'}`} disabled={!state.tools} onClick={startAccount}>
                    {lacks ? (lacks === 'update' ? '업데이트하고 추가하기' : '설치하고 추가하기') : connected ? '연결 다시 확인하기' : `${v.name} 추가하기`}
                  </button>
                  {(lacks || ownCopy >= 0) && (
                    <details className="ai-detail">
                      <summary>자세히</summary>
                      {lacks && w.kind !== 'app' && (
                        <p>
                          설치 프로그램은 {new URL(program.installer).host}에서 받아요. 관리자 권한은 쓰지 않고, 앱 밖에서도 쓸 수 있어요.
                          {lacks === 'update' && ` 지금 버전은 ${state.tools![tool].version}이고, ${program.min} 이상이 필요해요.`}
                        </p>
                      )}
                      {ownCopy >= 0 &&
                        (w.kind === 'app' ? (
                          <p>
                            관리자 권한은 쓰지 않아요.{' '}
                            <button className="link" onClick={() => pickWay(v.ways.findIndex((x) => x.kind === 'cli'))}>
                              이 PC의 {program.name}로 쓰기
                            </button>
                          </p>
                        ) : (
                          <p>
                            PC에 깔린 것과 섞이지 않게 이 앱에만 따로 둘 수도 있어요.{' '}
                            <button className="link" onClick={() => pickWay(ownCopy)}>
                              앱 전용으로 설치
                            </button>
                          </p>
                        ))}
                    </details>
                  )}
                </>
              )}
              {busy && (
                <>
                  <Steps
                    list={[...(installed ? [`${program.name} ${updating.current ? '업데이트' : '설치'}`] : []), ...(updating.current ? [] : [phase.at === 'login' ? '브라우저에서 로그인해 주세요' : '로그인 확인']), '완료']}
                    now={phase.at === 'install' || !installed ? 0 : 1}
                  />
                  {phase.at === 'install' && (
                    <p>
                      <Elapsed from={install?.startedAt} /> 지났어요. 인터넷 속도에 따라 몇 분 걸려요. 창을 닫아도 계속돼요.
                    </p>
                  )}
                  {phase.at === 'login' && <p>로그인하면 저절로 넘어가요.</p>}
                  <button className="btn ai-stop" onClick={halt}>
                    멈추기
                  </button>
                </>
              )}
              {phase.at === 'terminal' && (
                <div className="ai-row">
                  <span className="hint">{MANUAL_NOTE}</span>
                  <button className="btn primary" onClick={() => void signIn('terminal')}>
                    확인
                  </button>
                </div>
              )}
              {phase.at === 'methods' && (
                <>
                  {phase.note && <div className="guide-note">{phase.note}</div>}
                  {!state.room && phase.methods.some((m) => m.kind === 'terminal') && <div className="guide-note">로그인은 앱의 터미널에서 해요. 프로젝트 폴더를 먼저 열어 주세요.</div>}
                  {!phase.methods.length && <div className="guide-note">이 프로그램은 앱에서 로그인할 방법을 알려 주지 않아요. 터미널에서 {program.name}를 직접 켜서 로그인한 뒤 「다시 확인」을 눌러 주세요.</div>}
                  <div className="ai-row">
                    <LoginChoices methods={phase.methods} canTerminal={!!state.room} onRun={(m) => void logIn(m, phase.methods)} />
                    <button className="btn small ghost" title={MANUAL_NOTE} onClick={() => void signIn('terminal')}>
                      다시 확인
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {w.kind === 'api' && phase.at !== 'pick' && (
            <>
              <p>{w.about}</p>
              <div className="ai-key">
                <input
                  className="inp"
                  type="password"
                  autoComplete="off"
                  aria-label={`${v.name} API 키`}
                  placeholder={keySaved ? '저장된 키가 있어요 (바꾸려면 붙여넣기)' : 'API 키 붙여넣기'}
                  value={key}
                  disabled={busy}
                  onChange={(e) => setKey(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (key.trim() || keySaved) && void withKey()}
                />
                <button className="btn primary" disabled={busy || (!key.trim() && !keySaved)} onClick={() => void withKey()}>
                  추가하기
                </button>
              </div>
              <div className="ai-row">
                {site(w.keyUrl!, 'API 키 만들러 가기')}
                <span className="hint">키는 이 PC에 암호화해서 저장해요.</span>
              </div>
            </>
          )}

          {w.kind === 'local' && <p>{w.about}</p>}
          {w.kind === 'local' && phase.at !== 'error' && !servers && <div className="hint">내 컴퓨터에서 찾는 중…</div>}
          {w.kind === 'local' && servers && !servers.length && (
            <>
              <div className="guide-note">켜져 있는 Ollama나 LM Studio를 찾지 못했어요. 설치했다면 켜 주세요. LM Studio는 Developer 탭에서 서버도 켜야 해요.</div>
              <div className="ai-row">
                {LOCAL_SERVERS.map((s) => (
                  <span key={s.id}>{site(s.site, `${s.name} 받기`)}</span>
                ))}
                <button className="btn primary" onClick={() => void find()}>
                  다시 찾기
                </button>
              </div>
            </>
          )}
          {phase.at === 'pick' && (w.kind !== 'local' || !!servers?.length) && (
            <>
              <div className="ai-key">
                {servers && servers.length > 1 && (
                  <select
                    className="sel"
                    aria-label="서버"
                    value={server}
                    onChange={(e) => {
                      const s = servers.find((x) => x.id === e.target.value)!;
                      setServer(s.id);
                      setPhase({ at: 'pick', models: s.models, model: s.models[0] ?? '' });
                    }}
                  >
                    {servers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                <select className="sel" aria-label="모델" value={phase.model} onChange={(e) => setPhase({ ...phase, model: e.target.value })}>
                  <option value="" disabled>
                    {phase.models.length ? '모델 고르기' : '받아 둔 모델이 없어요'}
                  </option>
                  {phase.models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
                <button className="btn primary" disabled={!phase.model} onClick={() => void withModel(phase.model)}>
                  추가하기
                </button>
              </div>
              {w.kind === 'local' && (
                <div className="hint">
                  {servers!.find((s) => s.id === server)?.name ?? '서버'}에서 찾았어요. {phase.models.length ? '도구를 쓸 줄 아는 모델을 골라 주세요. ' : '모델을 하나 받은 뒤 다시 찾아 주세요. '}
                  {server === 'ollama' && phase.models.length > 0 && 'Ollama 설정에서 Context length를 64k 이상으로 올려야 파일 작업이 잘 돼요. '}
                  <button className="btn small ghost" onClick={() => void find()}>
                    다시 찾기
                  </button>
                </div>
              )}
            </>
          )}

          {phase.at === 'check' && !account && (
            <div className="ai-wait">
              <span className="spin" />
              {'키를 확인하는 중…'}
              <button className="btn small ghost" onClick={leave}>
                멈추기
              </button>
            </div>
          )}
          {phase.at === 'error' && (
            <>
              <div className="guide-note bad">{phase.text}</div>
              {(account || w.kind === 'local') && (
                <div className="ai-row">
                  <button className="btn" onClick={account ? startAccount : () => void find()}>
                    {account ? '다시 하기' : '다시 찾기'}
                  </button>
                  {(phase.methods?.length ?? 0) > 1 && (
                    <button className="btn ghost" onClick={() => setPhase({ at: 'methods', methods: phase.methods! })}>
                      다른 방법으로 로그인
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {!busy && phase.at !== 'terminal' && connected && (
            <div className="ai-foot">
              {connected && w.kind === 'app' && state.tools?.[tool!].app && (
                <button className="btn small ghost" title={`지금 ${state.tools[tool!].app}`} onClick={() => startInstall(true)}>
                  {program!.name} 업데이트
                </button>
              )}
              {connected && (
                <button className="btn small ghost" onClick={() => void act('agents.save', { profiles: profiles.map((p) => (p.id === agent!.id ? { ...p, enabled: false } : p)) })}>
                  연결 끄기
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Whether it takes part in the conversation that is open, and as what: it joined when it was added. */
function Joins({ p }: { p: AgentProfile }) {
  const { state } = useApp();
  const on = membersOf(state.config?.profiles ?? [], state.room!.settings).some((x) => x.id === p.id);
  return (
    <div className="ai-join">
      <span>「{state.sessions?.list.find((x) => x.id === state.room!.sessionId)?.title || '새 세션'}」에 참가</span>
      {on && <RoleChip p={p} />}
      <JoinSwitch p={p} on={on} />
    </div>
  );
}

/** What happens by itself, one after the other: done, under way, still to come. */
function Steps({ list, now }: { list: string[]; now: number }) {
  return (
    <ol className="ai-steps">
      {list.map((t, i) => (
        <li key={i} className={i < now ? 'ok' : i === now ? 'now' : undefined} aria-current={i === now ? 'step' : undefined}>
          {i === now ? <span className="spin" /> : <span className="ai-num">{i < now ? '✓' : i + 1}</span>}
          {t}
        </li>
      ))}
    </ol>
  );
}

function Elapsed({ from }: { from?: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!from) return null;
  const s = Math.max(0, Math.round((Date.now() - from) / 1000));
  return <>{s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`}</>;
}

/** The AI 추가하기 window. */
export function AiConnectWindow({ hidden, onClose, onAway }: { hidden: boolean; onClose: () => void; onAway: () => void }) {
  const { openAgent } = useApp();
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, hidden ? () => undefined : onClose);
  return (
    <div ref={back} className={hidden ? 'guide-hidden' : 'modal-back'} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal guide connect" role="dialog" aria-label="AI 추가하기">
        <button className="icon-btn guide-x" title="닫기 (Esc)" aria-label="닫기" onClick={onClose}>
          <Icon name="close" />
        </button>
        <h2>AI 추가하기</h2>
        <AiConnect
          hidden={hidden}
          onAway={onAway}
          onEnd={onClose}
          onManual={() => {
            onClose();
            openAgent('new');
          }}
        />
      </div>
    </div>
  );
}
