import { useEffect, useRef, useState } from 'react';
import { FilePane } from './FileEditor';
import { editedIn } from './openfiles';
import { Icon } from './icons';
import { EmptyState } from './Mascot';
import { MenuButton } from './Menu';
import { Preview } from './Preview';
import { TasksPanel } from './Tasks';
import { TerminalPanel } from './Terminal';
import { Files } from './Sidebar';
import { toldError } from '../core/types';
import type { GitFile, GitStatus } from '../server/gitops';
import { call } from './api';
import { answering } from './sessions';
import { bumpGit, DiffView, LoadFailed, membersOf, NoRepo, useApp, useDraft, useGitVersion, type RightTab } from './util';

const TABS: { id: RightTab; label: string }[] = [
  { id: 'diff', label: '변경' },
  { id: 'tasks', label: '작업' },
  { id: 'preview', label: '미리보기' },
  { id: 'term', label: '터미널' },
  // These two show only while there is something in them: an open file, or the logs asked for in the ⋯ menu.
  { id: 'file', label: '파일' },
  { id: 'logs', label: '로그' },
];

/** `tree`: the project's files are shown here, there is no list on the left that has them. */
export function RightPanel({ tab, setTab, fileRel, tree }: { tab: RightTab; setTab: (t: RightTab) => void; fileRel: string | null; tree?: boolean }) {
  const { state } = useApp();
  const running = state.room?.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length ?? 0;
  // The preview stays loaded behind other tabs once opened, so the page keeps its state; a new project starts over.
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  useEffect(() => {
    if (tab === 'preview' && state.room) setPreviewFor(state.room.projectDir);
  }, [tab, state.room?.projectDir]);
  return (
    <aside className="right">
      <div className="tabs">
        {TABS.filter((t) => (t.id === 'file' ? tree || !!fileRel || tab === 'file' : t.id !== 'logs' || tab === 'logs')).map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
            {t.label}
            {t.id === 'tasks' && running > 0 && <span className="count">{running}</span>}
            {t.id === 'file' && tab !== 'file' && editedIn(state.room?.projectDir).length > 0 && <i className="dirty-dot" role="img" aria-label="저장 안 한 파일이 있어요" title="저장 안 한 파일이 있어요" />}
          </button>
        ))}
      </div>
      <div className={`tab-body ${tab === 'preview' || tab === 'term' ? 'flush' : ''}`}>
        {state.room && previewFor === state.room.projectDir && <Preview key={previewFor} hidden={tab !== 'preview'} />}
        {/* The editor stays behind other tabs too, so a look at the diff or the terminal keeps unsaved edits. */}
        {state.room && (
          <div className="file-pane" hidden={tab !== 'file'}>
            {tree && <Files selectedFile={fileRel} shown={tab === 'file'} />}
            <FilePane key={state.room.projectDir} project={state.room.projectDir} />
          </div>
        )}
        {tab === 'preview' && state.room ? null : !state.room && tab !== 'logs' ? (
          <div className="hint">프로젝트를 열면 보여요.</div>
        ) : tab === 'diff' ? (
          <WorkingDiff key={state.room!.projectDir} />
        ) : tab === 'tasks' ? (
          <TasksPanel key={state.room!.projectDir} />
        ) : tab === 'file' ? null : tab === 'term' ? (
          <TerminalPanel fallback={<div style={{ padding: '10px 12px', overflow: 'auto' }}><Terminal /></div>} />
        ) : (
          <Logs />
        )}
      </div>
    </aside>
  );
}

const XY_LABEL = (xy: string) => (xy === '??' ? '새 파일' : xy.includes('D') ? '삭제' : xy.includes('R') ? '이름 바뀜' : xy.includes('A') ? '추가' : '수정');

const NONE: string[] = [];

/** Commit the chosen files, make a branch, push, open a pull request. */
function GitFlow({ viewed, onView, onFiles, onReady, onDone, onReload }: { viewed?: GitFile; onView: (f: GitFile | undefined) => void; onFiles: (l: GitFile[]) => void; onReady: () => void; onDone: () => void; onReload: () => void }) {
  const { state, act, toast, promptText, confirm } = useApp();
  const room = state.room!;
  const members = membersOf(state.config?.profiles ?? [], room.settings);
  const gv = useGitVersion();
  const [st, setSt] = useState<GitStatus | null>(null);
  // Files start checked, so what is kept is the ones the user unchecked.
  const [off, setOff] = useDraft<string[]>('commit.off', NONE);
  const [msg, setMsg] = useDraft('commit.msg', '');
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void act<GitStatus>('git.status').then((r) => {
      if (!live) return;
      onReady();
      if (!r) return;
      setSt(r);
      onFiles(r.files);
      setOff((old) => (old.length ? old.filter((p) => r.files.some((f) => f.path === p)) : old));
    });
    return () => {
      live = false;
    };
  }, [gv]);
  if (!st?.isRepo) return null;
  const picked = new Set(st.files.map((f) => f.path).filter((p) => !off.includes(p)));
  const other = answering(state);
  const turnBusy = !!room.activeAgentId || room.queue.length > 0 || !!other;
  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await f();
    } finally {
      setBusy(null);
      bumpGit();
      onDone();
    }
  };
  const commit = () =>
    run('커밋', async () => {
      const r = await act<{ commit: string }>('git.commit', { message: msg, paths: [...picked], branch: st.branch });
      if (r) {
        setMsg((now) => (now === msg ? '' : now));
        toast(`커밋했어요 (${r.commit})`, 'info');
      }
    });
  const draft = (agentId: string) =>
    run('초안', async () => {
      const r = await act<string>('git.draft', { agentId, paths: [...picked] });
      // Typed while the agent was writing: kept, with the draft after it.
      if (r) setMsg((now) => (now === msg || !now.trim() ? r : `${now}\n\n${r}`));
    });
  const branch = async () => {
    const name = await promptText({ title: '새 브랜치', body: '지금 상태 그대로 새 브랜치로 옮겨요. 바뀐 파일은 그대로 남아요.', placeholder: 'feature/할-일', ok: '만들기' });
    if (name) await run('브랜치', async () => (await act('git.branch', { name })) !== undefined && toast(`브랜치 ${name}로 옮겼어요`, 'info'));
  };
  const doPush = () => run('push', async () => (await act('git.push', { branch: st.branch })) !== undefined && toast('올렸어요', 'info'));
  const pr = async () => {
    if (st.branch === 'main' || st.branch === 'master') {
      if (!(await confirm({ title: 'PR 만들기', body: `지금 브랜치가 ${st.branch}예요. 보통은 새 브랜치를 만들어 커밋한 뒤에 PR을 만들어요. 그래도 만들어 볼까요?`, ok: '만들기' }))) return;
    }
    await run('PR', async () => {
      const url = await act<string>('git.pr', { branch: st.branch });
      if (url) {
        toast('PR을 만들었어요', 'info');
        if (/^https:\/\//.test(url)) window.open(url, '_blank', 'noopener');
      }
    });
  };
  const all = st.files.length > 0 && st.files.every((f) => picked.has(f.path));
  const canPush = !busy && !turnBusy && st.hasRemote && !st.unborn;
  return (
    <div className="gitflow">
      {other && <div className="hint">「{other.title}」 세션에서 AI가 답하는 중이에요. 끝나면 커밋할 수 있어요.</div>}
      <div className="git-head">
        {st.files.length > 0 ? (
          <label className="check all">
            <input type="checkbox" checked={all} onChange={() => setOff(all ? st.files.map((f) => f.path) : NONE)} />
            바뀐 파일 {st.files.length}개{!all && ` 중 ${picked.size}개`}
          </label>
        ) : (
          <span className="hint">바뀐 파일 없음</span>
        )}
        <div className="spacer" />
        {st.behind > 0 && (
          <span className="hint" title="원격 브랜치에 아직 받지 않은 커밋이 있어요">
            원격이 {st.behind}개 앞섬
          </span>
        )}
        {st.ahead > 0 && st.hasRemote && (
          <button className="btn small" disabled={!canPush} onClick={doPush} title="지금 브랜치를 원격에 올려요 (강제 push는 안 해요)">
            <Icon name="push" size={14} />
            {busy === 'push' ? '올리는 중…' : `푸시 (${st.ahead})`}
          </button>
        )}
        <MenuButton
          title="git 메뉴"
          items={[
            { text: `브랜치 ${st.detached ? '(브랜치 아님)' : st.branch}${st.upstream ? ` · 원격 ${st.upstream}` : ''}` },
            { label: '새 브랜치', icon: 'branch', disabled: !!busy || turnBusy, title: '지금 상태 그대로 새 브랜치로 옮겨요', onClick: () => void branch() },
            { label: busy === 'push' ? '올리는 중…' : '푸시', icon: 'push', disabled: !canPush, title: st.hasRemote ? '지금 브랜치를 원격에 올려요 (강제 push는 안 해요)' : '원격 저장소가 없어요', onClick: () => void doPush() },
            { label: busy === 'PR' ? '만드는 중…' : 'PR 만들기', icon: 'pr', disabled: !!busy || turnBusy || !st.upstream, title: st.upstream ? 'GitHub CLI(gh)로 이 브랜치의 PR을 만들어요' : '먼저 푸시해 주세요', onClick: () => void pr() },
            'line',
            { label: '새로고침', icon: 'refresh', onClick: onReload },
          ]}
        />
      </div>
      {st.operation && <div className="note">진행 중인 git 작업({st.operation})이 있어서 커밋할 수 없어요.</div>}
      {st.files.length > 0 && (
        <>
          <div className="git-files">
            {st.files.map((f) => (
              <div key={f.path} className={`gf${viewed?.path === f.path ? ' on' : ''}`}>
                <input
                  type="checkbox"
                  title="커밋에 넣기"
                  aria-label={`${f.path} 커밋에 넣기`}
                  checked={picked.has(f.path)}
                  onChange={() => setOff((o) => (o.includes(f.path) ? o.filter((p) => p !== f.path) : [...o, f.path]))}
                />
                <button type="button" title={`${f.from ? `${f.from} → ${f.path}` : f.path}\n누르면 이 파일의 변경만 보여요`} aria-pressed={viewed?.path === f.path} onClick={() => onView(viewed?.path === f.path ? undefined : f)}>
                  <span className="p">{f.path}</span>
                  {XY_LABEL(f.xy) !== '수정' && <span className={`xy ${f.xy === '??' ? 'new' : ''}`}>{XY_LABEL(f.xy)}</span>}
                </button>
              </div>
            ))}
          </div>
          <textarea className="inp commit-msg" placeholder="커밋 메시지" value={msg} onChange={(e) => setMsg(e.target.value)} rows={2} />
          <div className="row">
            <MenuButton
              className="btn small"
              align="start"
              title="고른 파일의 변경을 보고 AI가 커밋 메시지를 써요. 파일은 고치지 않아요."
              disabled={!!busy || turnBusy || !picked.size || !members.length}
              button={
                <>
                  <Icon name="pencil" size={14} />
                  {busy === '초안' ? '쓰는 중…' : 'AI가 쓰기'}
                </>
              }
              items={members.map((p) => ({ label: `${p.name}에게 맡기기`, onClick: () => void draft(p.id) }))}
            />
            <div className="spacer" />
            <button className="btn small primary" disabled={!!busy || turnBusy || !picked.size || !msg.trim() || !!st.operation} onClick={commit}>
              {busy === '커밋' ? '커밋하는 중…' : '커밋'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** What a diff says of one file. */
function partOf(diff: string, path: string): string {
  const parts = diff.split(/^(?=diff --git )/m);
  return parts.find((p) => p.slice(0, p.indexOf('\n')).endsWith(` b/${path}`)) ?? '';
}

/** One changed file. A new one has nothing to be compared with, so git's diff leaves it out: all of it is shown as added. */
function OneFile({ f, diff, again, onAll }: { f: GitFile; diff: string; again: unknown; onAll: () => void }) {
  const { openFile } = useApp();
  const [read, setRead] = useState<{ path: string; text?: string; say?: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const fresh = f.xy === '??';
  // In braces: newer browsers answer a scroll with a promise, which React would take for a clean-up.
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
  }, [f.path]);
  useEffect(() => {
    if (!fresh) return;
    let live = true;
    call<{ text: string; binary: boolean; truncated: boolean }>('fs.read', { rel: f.path })
      .then((r) => {
        if (!live) return;
        const lines = r.text.replace(/\r?\n$/, '').split(/\r?\n/);
        if (r.binary) setRead({ path: f.path, say: '글로 된 파일이 아니라서 내용을 보여 줄 수 없어요.' });
        else if (!r.text) setRead({ path: f.path, say: '빈 파일이에요.' });
        else setRead({ path: f.path, text: [`diff --git a/${f.path} b/${f.path}`, 'new file', '--- /dev/null', `+++ b/${f.path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n'), say: r.truncated ? '파일이 커서 앞부분만 보여요.' : undefined });
      })
      .catch((e) => live && setRead({ path: f.path, say: toldError(e).text }));
    return () => {
      live = false;
    };
  }, [f.path, fresh, again]);
  const now = fresh ? (read?.path === f.path ? read : null) : { text: partOf(diff, f.path), say: undefined };
  return (
    <div className="one-file" ref={box}>
      <div className="row">
        <button type="button" className="btn small" onClick={onAll}>
          전체 변경 보기
        </button>
        <div className="spacer" />
        {!f.xy.includes('D') && (
          <button type="button" className="btn small ghost" onClick={() => openFile(f.path)}>
            파일 열기
          </button>
        )}
      </div>
      {!now ? <div className="hint">불러오는 중…</div> : now.text ? <DiffView key={f.path} diff={now.text} /> : !now.say && <div className="hint">이 파일의 변경은 여기에 보여 줄 수 없어요.</div>}
      {now?.say && <div className="hint">{now.say}</div>}
    </div>
  );
}

function WorkingDiff() {
  const { state, act } = useApp();
  const [viewed, setViewed] = useState<GitFile>();
  const [data, setData] = useState<{ diff: string; status: string; isRepo: boolean } | null>(null);
  // A commit may be made while the first is still being read: only the latest counts.
  const asked = useRef(0);
  const [failed, setFailed] = useState(false);
  const load = () => {
    const mine = ++asked.current;
    return act<{ diff: string; status: string; isRepo: boolean }>('git.diff').then((r) => {
      if (mine !== asked.current) return;
      setFailed(!r);
      if (r) setData(r);
    });
  };
  // Both are asked for at once, and the diff waits for the list above it: nothing jumps.
  const [ready, setReady] = useState(false);
  const lastActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    void load();
  }, []);
  // Refresh when an agent finishes a turn.
  useEffect(() => {
    if (lastActive.current && !state.room?.activeAgentId) {
      void load();
      bumpGit();
    }
    lastActive.current = state.room?.activeAgentId;
  }, [state.room?.activeAgentId]);
  if (data && !data.isRepo) return <NoRepo>바뀐 내용은 git 저장소에서만 볼 수 있어요.</NoRepo>;
  return (
    <>
      <GitFlow
        viewed={viewed}
        onView={setViewed}
        // Committed or put back meanwhile, or no longer a new file.
        onFiles={(l) => setViewed((v) => v && l.find((f) => f.path === v.path))}
        onReady={() => setReady(true)}
        onDone={load}
        onReload={() => {
          void load();
          bumpGit();
        }}
      />
      {ready && failed ? (
        <LoadFailed again={() => void load()} />
      ) : !ready || !data ? (
        <div className="hint">불러오는 중…</div>
      ) : viewed ? (
        <OneFile f={viewed} diff={data.diff} again={data} onAll={() => setViewed(undefined)} />
      ) : data.diff.trim() ? (
        <DiffView diff={data.diff} />
      ) : data.status.trim() ? (
        // Only new files: git diff HEAD leaves them out, but they are listed above.
        <div className="hint">새로 만든 파일이에요. 위에서 이름을 누르면 내용을 볼 수 있어요.</div>
      ) : (
        <EmptyState pose="clean" size={104}>
          커밋하지 않은 변경이 없어요.
          <br />
          AI가 파일을 고치면 여기에서 바로 볼 수 있어요.
        </EmptyState>
      )}
    </>
  );
}

function Terminal() {
  const { state, act, dispatch } = useApp();
  const [cmd, setCmd] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [hIdx, setHIdx] = useState(-1);
  const run = async () => {
    const c = cmd.trim();
    if (!c) return;
    setHistory((h) => [c, ...h.filter((x) => x !== c)].slice(0, 50));
    setHIdx(-1);
    setCmd('');
    const r = await act<{ id: string }>('term.run', { command: c });
    if (r) dispatch({ type: 'term-start', id: r.id, command: c });
  };
  return (
    <>
      <div className="tab-tools" style={{ flexWrap: 'nowrap' }}>
        <input
          className="inp"
          style={{ flex: 1, fontFamily: 'var(--mono)' }}
          placeholder="PowerShell 명령 (프로젝트 폴더에서 실행)"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') void run();
            if (e.key === 'ArrowUp' && history.length) {
              const i = Math.min(history.length - 1, hIdx + 1);
              setHIdx(i);
              setCmd(history[i]);
            }
            if (e.key === 'ArrowDown') {
              const i = hIdx - 1;
              setHIdx(i);
              setCmd(i >= 0 ? history[i] : '');
            }
          }}
        />
        <button className="btn small" onClick={run}>
          실행
        </button>
      </div>
      <div className="hint" style={{ marginBottom: 8 }}>
        대화형 입력은 안 돼요. 결과만 보여 주는 실행창이에요.
      </div>
      {[...state.terms].reverse().map((t) => (
        <div key={t.id}>
          <div className="term-cmd">
            <span>&gt; {t.command}</span>
            {t.done ? (
              <span className="hint">종료 코드 {t.code ?? '?'}</span>
            ) : (
              <button className="btn small danger" onClick={() => act('term.kill', { id: t.id })}>
                중지
              </button>
            )}
          </div>
          <div className="term-out">{t.output || (t.done ? '(출력 없음)' : '…')}</div>
        </div>
      ))}
    </>
  );
}

function Logs() {
  const { state, act } = useApp();
  const profiles = state.config?.profiles ?? [];
  const [agentId, setAgentId] = useState(profiles[0]?.id ?? '');
  const [initial, setInitial] = useState<string[]>([]);
  useEffect(() => {
    if (agentId) act<string[]>('agents.logs', { agentId }).then((r) => setInitial(r ?? []));
  }, [agentId]);
  const live = state.logs[agentId] ?? [];
  const lines = live.length ? live : initial;
  return (
    <>
      <div className="tab-tools">
        <select className="sel" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="hint">AI 프로세스 로그 (문제 진단용)</span>
      </div>
      {lines.length ? (
        <div className="log-view">{lines.join('\n')}</div>
      ) : (
        <EmptyState face>아직 기록된 로그가 없어요. AI가 실행되면 여기에 쌓여요.</EmptyState>
      )}
    </>
  );
}
