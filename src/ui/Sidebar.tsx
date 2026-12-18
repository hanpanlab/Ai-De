import { useEffect, useState } from 'react';
import type { AgentProfile } from '../core/types';
import { Avatar, ROLE_LABEL, roleOf, useApp } from './util';

export function Sidebar({ selectedFile }: { selectedFile: string | null }) {
  const { state, act, openAgent } = useApp();
  const profiles = state.config?.profiles ?? [];
  const room = state.room;
  const [treeKey, setTreeKey] = useState(0);

  const saveProfiles = (next: AgentProfile[]) => act('agents.save', { profiles: next });
  const toggleEnabled = (p: AgentProfile) => saveProfiles(profiles.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x)));
  const toggleExecutor = (id: string) => {
    if (!room) return;
    const cur = room.settings.executorIds;
    act('room.settings', { patch: { executorIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] } });
  };

  return (
    <aside className="sidebar">
      <div className="side-section">
        <div className="side-title">
          에이전트
          <button className="icon-btn" title="에이전트 추가" onClick={() => openAgent('new')}>
            ＋
          </button>
        </div>
        <div className="agent-list">
          {profiles.map((p) => {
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
                    {p.model ? ` · ${p.model}` : ''}
                  </div>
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
        </div>
      </div>
      <div className="side-section files">
        <div className="side-title">
          파일
          {room && (
            <button className="icon-btn" title="새로고침" onClick={() => setTreeKey((k) => k + 1)}>
              ↻
            </button>
          )}
        </div>
        <div className="tree">{room ? <TreeDir key={`${room.projectDir}-${treeKey}`} rel="" depth={0} open selected={selectedFile} /> : <div className="hint" style={{ padding: '0 8px' }}>프로젝트를 열면 보여.</div>}</div>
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
  const { act, openFile } = useApp();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (initialOpen) act<Entry[]>('fs.list', { rel }).then((r) => setEntries(r ?? []));
  }, [rel]);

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
            {e.dir ? '📁' : '📄'} {e.name}
          </div>
          {e.dir && open[e.rel] && <TreeDir rel={e.rel} depth={depth + 1} open selected={selected} />}
        </div>
      ))}
    </>
  );
}
