import { useEffect, useMemo, useState } from 'react';
import type { AgentProfile, UsageInfo } from '../core/types';
import { Avatar, bumpFs, exportConversation, focusMessage, money, ROLE_LABEL, roleOf, timeText, tokens, usageText, useApp, useFsVersion } from './util';

export function Sidebar({ selectedFile }: { selectedFile: string | null }) {
  const { state, act, openAgent, openFile, promptText } = useApp();
  const profiles = state.config?.profiles ?? [];
  const room = state.room;
  const [treeKey, setTreeKey] = useState(0);
  // Switched-off agents are folded under one line, so the list shows the agents that take part.
  const [showOff, setShowOff] = useState(false);
  const offCount = profiles.filter((p) => !p.enabled).length;

  const create = async (dir: boolean) => {
    const base = selectedFile?.includes('/') ? selectedFile.slice(0, selectedFile.lastIndexOf('/') + 1) : '';
    const rel = await promptText({
      title: dir ? '새 폴더' : '새 파일',
      body: '프로젝트 폴더 기준 경로예요. 중간 폴더는 자동으로 만들어요.',
      value: base,
      placeholder: dir ? 'src/utils' : 'src/main.ts',
      ok: '만들기',
    });
    if (!rel) return;
    const r = await act<{ rel: string }>('fs.create', { rel, dir });
    if (r) {
      bumpFs();
      if (!dir) openFile(r.rel);
    }
  };

  const modelLists = state.config?.modelLists ?? {};
  // Each agent's latest context report in this conversation.
  const usage = useMemo(() => {
    const out = new Map<string, UsageInfo>();
    for (const m of room?.messages ?? []) if (m.usage && (m.usage.used || m.usage.cost || m.usage.output)) out.set(m.author, m.usage);
    return out;
  }, [room?.messages]);
  const saveProfiles = (next: AgentProfile[]) => act('agents.save', { profiles: next });
  const toggleEnabled = (p: AgentProfile) => saveProfiles(profiles.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x)));
  const toggleExecutor = (id: string) => {
    if (!room) return;
    const cur = room.settings.executorIds;
    act('room.settings', { patch: { executorIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] } });
  };

  return (
    <aside className="sidebar">
      {room && <Sessions />}
      <div className="side-section">
        <div className="side-title">
          에이전트
          <button className="icon-btn" title="에이전트 추가" onClick={() => openAgent('new')}>
            ＋
          </button>
        </div>
        <div className="agent-list">
          {[...profiles.filter((p) => p.enabled), ...(showOff ? profiles.filter((p) => !p.enabled) : [])].map((p) => {
            const role = room ? roleOf(profiles, room.settings, p.id) : undefined;
            const busy = room?.activeAgentId === p.id;
            const queued = room?.queue.includes(p.id);
            return (
              <div key={p.id} className={`agent ${p.enabled ? '' : 'off'}`} onClick={() => openAgent(p.id)} title={p.note ?? ''}>
                <Avatar name={p.name} color={p.color} />
                <div className="meta">
                  <div className="name">
                    {p.name}
                    {p.enabled && role && <span className={`badge ${role}`}>{ROLE_LABEL[role]}</span>}
                    {busy && <span className="badge busy">응답 중</span>}
                    {!busy && queued && <span className="badge queued">대기</span>}
                  </div>
                  <div className="sub">
                    @{p.id} · {p.driver === 'acp' ? 'CLI' : 'API'}
                    {!(modelLists[p.id]?.length && p.enabled) && p.model ? ` · ${p.model}` : ''}
                  </div>
                  {p.enabled && !!modelLists[p.id]?.length && <ModelPick p={p} models={modelLists[p.id]} busy={busy} />}
                  {p.enabled && usage.get(p.id) && <ContextMeter u={usage.get(p.id)!} />}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
                  <button className={`toggle ${p.enabled ? 'on' : ''}`} title={p.enabled ? '끄기' : '켜기'} onClick={() => toggleEnabled(p)} />
                  {room?.settings.mode === 'chat' && p.enabled && (
                    <label className="check" style={{ fontSize: 11 }} title="그룹 채팅에서 파일 수정·명령 실행을 허용">
                      <input type="checkbox" checked={room.settings.executorIds.includes(p.id)} onChange={() => toggleExecutor(p.id)} />
                      실행
                    </label>
                  )}
                </div>
              </div>
            );
          })}
          {offCount > 0 && (
            <button className="agent-off-toggle" onClick={() => setShowOff((x) => !x)} title="꺼 둔 에이전트예요. 펼쳐서 켜거나 설정할 수 있어요.">
              {showOff ? '꺼진 에이전트 접기 ▴' : `꺼진 에이전트 ${offCount}개 ▾`}
            </button>
          )}
        </div>
      </div>
      <div className="side-section files">
        <div className="side-title">
          파일
          {room && (
            <span style={{ display: 'flex', gap: 2 }}>
              <button className="icon-btn" title="새 파일" onClick={() => create(false)}>
                ＋
              </button>
              <button className="icon-btn" title="새 폴더" onClick={() => create(true)}>
                ⊞
              </button>
              <button className="icon-btn" title="새로고침" onClick={() => setTreeKey((k) => k + 1)}>
                ↻
              </button>
            </span>
          )}
        </div>
        <div className="tree">{room ? <TreeDir key={`${room.projectDir}-${treeKey}`} rel="" depth={0} open selected={selectedFile} /> : <div className="hint" style={{ padding: '0 8px' }}>프로젝트를 열면 보여요.</div>}</div>
      </div>
    </aside>
  );
}

interface Entry {
  name: string;
  rel: string;
  dir: boolean;
}

function TreeDir({ rel, depth, open: initialOpen, selected }: { rel: string; depth: number; open?: boolean; selected: string | null }) {
  const { act, openFile, confirm, promptText } = useApp();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const fsVersion = useFsVersion();

  useEffect(() => {
    if (initialOpen) act<Entry[]>('fs.list', { rel }).then((r) => setEntries(r ?? []));
  }, [rel, fsVersion]);

  const rename = async (e: Entry) => {
    const to = await promptText({ title: '이름 바꾸기 / 옮기기', body: '프로젝트 폴더 기준 경로예요.', value: e.rel, ok: '바꾸기' });
    if (!to || to === e.rel) return;
    const r = await act<{ rel: string }>('fs.rename', { from: e.rel, to });
    if (r) {
      bumpFs();
      if (selected === e.rel) openFile(r.rel);
    }
  };
  const remove = async (e: Entry) => {
    const ok = await confirm({
      title: e.dir ? '폴더 삭제' : '파일 삭제',
      body: `${e.rel}${e.dir ? ' 폴더와 안의 파일 전부를' : '을(를)'} 휴지통으로 옮길까요? 휴지통에서 되살릴 수 있어요.`,
      ok: '휴지통으로',
      danger: true,
    });
    if (!ok) return;
    const r = await act('fs.delete', { rel: e.rel });
    if (r !== undefined) {
      bumpFs();
      if (selected && (selected === e.rel || selected.startsWith(e.rel + '/'))) openFile(null);
    }
  };

  if (!entries) return null;
  return (
    <>
      {entries.map((e) => (
        <div key={e.rel}>
          <div
            className={`tree-row ${selected === e.rel ? 'sel' : ''}`}
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={() => (e.dir ? setOpen((o) => ({ ...o, [e.rel]: !o[e.rel] })) : openFile(e.rel))}
            title={e.rel}
          >
            <span className="caret">{e.dir ? (open[e.rel] ? '▾' : '▸') : ''}</span>
            <span className="r-name">
              {e.dir ? '📁' : '📄'} {e.name}
            </span>
            <span className="r-acts" onClick={(ev) => ev.stopPropagation()}>
              <button className="icon-btn" title="이름 바꾸기" onClick={() => rename(e)}>
                ✎
              </button>
              <button className="icon-btn" title="휴지통으로" onClick={() => remove(e)}>
                🗑
              </button>
            </span>
          </div>
          {e.dir && open[e.rel] && <TreeDir rel={e.rel} depth={depth + 1} open selected={selected} />}
        </div>
      ))}
    </>
  );
}

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}일 전`;
  return new Date(ts).toLocaleDateString('ko-KR');
}

/** The agent's model; a running session switches without starting over when the agent allows it. */
function ModelPick({ p, models, busy }: { p: AgentProfile; models: { id: string; name: string }[]; busy: boolean }) {
  const { act } = useApp();
  const known = models.some((m) => m.id === p.model);
  return (
    <select
      className="sel model-pick"
      value={p.model ?? ''}
      disabled={busy}
      title={busy ? '답하는 중에는 모델을 바꿀 수 없어요' : '모델 (대화는 이어져요)'}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => void act('agents.setModel', { id: p.id, model: e.target.value })}
    >
      {p.driver === 'acp' && <option value="">기본 모델</option>}
      {p.model && !known && <option value={p.model}>{p.model}</option>}
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </select>
  );
}

function ContextMeter({ u }: { u: UsageInfo }) {
  const pct = u.used && u.size ? Math.min(100, (u.used / u.size) * 100) : undefined;
  return (
    <div className="ctx-meter" title={usageText(u)}>
      {pct !== undefined && (
        <span className="bar">
          <span style={{ width: `${pct}%`, background: pct > 85 ? 'var(--err)' : pct > 60 ? 'var(--warn)' : 'var(--accent)' }} />
        </span>
      )}
      <span className="t">
        {pct !== undefined ? `${Math.round(pct)}%` : u.used ? tokens(u.used) : ''}
        {u.cost ? ` · ${money(u.cost)}` : ''}
      </span>
    </div>
  );
}

type Hit = { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string };

function Sessions() {
  const { state, act, confirm, promptText, toast } = useApp();
  const sessions = state.sessions;
  const room = state.room;
  const busy = !!room?.activeAgentId || (room?.queue.length ?? 0) > 0;
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits(null);
      return;
    }
    const t = window.setTimeout(() => void act<Hit[]>('session.search', { query: q }).then((r) => setHits(r ?? [])), 250);
    return () => window.clearTimeout(t);
  }, [query]);
  if (!sessions) return null;

  const open = async (h: Hit) => {
    if (h.sessionId !== sessions.activeId) {
      if (busy) {
        toast('에이전트가 답하는 중에는 다른 대화로 옮길 수 없어요');
        return;
      }
      if ((await act('session.switch', { id: h.sessionId })) === undefined) return;
    }
    if (h.messageId) focusMessage(h.messageId);
  };
  const nameOf = (author: string) => (author === 'user' ? '나' : author === 'system' ? '알림' : (state.config?.profiles.find((p) => p.id === author)?.name ?? author));

  const rename = async (id: string, title: string) => {
    const t = await promptText({ title: '대화 이름 바꾸기', value: title, ok: '바꾸기' });
    if (t) await act('session.rename', { id, title: t });
  };
  const remove = async (id: string, title: string) => {
    const ok = await confirm({ title: '대화 삭제', body: `"${title}" 대화 기록을 지울까요? 되돌릴 수 없어요. (병렬 작업과 파일은 그대로예요)`, ok: '삭제', danger: true });
    if (ok) await act('session.delete', { id });
  };

  return (
    <div className="side-section sessions">
      <div className="side-title">
        대화
        <button className="icon-btn" title="새 대화 (Ctrl+N)" disabled={busy} onClick={() => act('session.new')}>
          ＋
        </button>
      </div>
      <div className="session-search">
        <input className="inp" placeholder="대화 검색" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
      </div>
      {hits && (
        <div className="search-hits">
          {hits.length === 0 && <div className="hint">찾은 게 없어요</div>}
          {hits.map((h, i) => (
            <button key={`${h.sessionId}:${h.messageId}:${i}`} className="hit" onClick={() => open(h)} title={h.title}>
              <span className="h-top">
                <b>{h.title}</b>
                {h.messageId && (
                  <span className="hint">
                    {' '}
                    · {nameOf(h.author)} · {timeText(h.ts)}
                  </span>
                )}
              </span>
              {h.snippet && <span className="h-snip">{h.snippet}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="session-list" style={hits ? { display: 'none' } : undefined}>
        {sessions.list.map((x) => (
          <div
            key={x.id}
            className={`session ${x.id === sessions.activeId ? 'on' : ''}`}
            title={`${x.title}\n메시지 ${x.count}개`}
            onClick={() => x.id !== sessions.activeId && act('session.switch', { id: x.id })}
          >
            <span className="s-title">{x.title}</span>
            <span className="s-meta">{ago(x.updatedAt)}</span>
            <span className="s-acts" onClick={(e) => e.stopPropagation()}>
              <button className="icon-btn" title="이름 바꾸기" onClick={() => rename(x.id, x.title)}>
                ✎
              </button>
              <button className="icon-btn" title="Markdown으로 내보내기" onClick={() => void exportConversation(act, x.id)}>
                ⤓
              </button>
              <button className="icon-btn" title="삭제" onClick={() => remove(x.id, x.title)}>
                🗑
              </button>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
