import { useEffect, useRef, useState } from 'react';
import { editorGuard } from './FileEditor';
import { Chevron, Icon } from './icons';
import { MenuButton } from './Menu';
import { bumpFs, exportConversation, focusMessage, timeText, useApp, useFsVersion } from './util';

/** Whether the file tree is unfolded: folded the first time, then as the user left it. */
const FILES_KEY = 'ai-de.files';

export function Sidebar({ selectedFile }: { selectedFile: string | null }) {
  const { state, act, openFile, promptText } = useApp();
  const room = state.room;
  const [treeKey, setTreeKey] = useState(0);
  const [filesOpen, setFilesOpen] = useState(() => localStorage.getItem(FILES_KEY) === '1');
  const toggleFiles = () => {
    localStorage.setItem(FILES_KEY, filesOpen ? '0' : '1');
    setFilesOpen(!filesOpen);
  };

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

  return (
    <aside className="sidebar">
      <Sessions />
      {room && (
        <div className={`side-section files${filesOpen ? ' open' : ''}`}>
          <div className="side-title">
            <button type="button" className="side-fold" aria-expanded={filesOpen} onClick={toggleFiles}>
              <Chevron open={filesOpen} />
              파일
            </button>
            {filesOpen && (
              <span className="side-acts">
                <button className="icon-btn" title="새 파일" aria-label="새 파일" onClick={() => create(false)}>
                  <Icon name="filePlus" />
                </button>
                <button className="icon-btn" title="새 폴더" aria-label="새 폴더" onClick={() => create(true)}>
                  <Icon name="folderPlus" />
                </button>
                <button className="icon-btn" title="새로고침" aria-label="새로고침" onClick={() => setTreeKey((k) => k + 1)}>
                  <Icon name="refresh" />
                </button>
              </span>
            )}
          </div>
          {filesOpen && (
            <div className="tree">
              <TreeDir key={`${room.projectDir}-${treeKey}`} rel="" depth={0} open selected={selectedFile} />
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

interface Entry {
  name: string;
  rel: string;
  dir: boolean;
}

function TreeDir({ rel, depth, open: initialOpen, selected }: { rel: string; depth: number; open?: boolean; selected: string | null }) {
  const { act, openFile, confirm, promptText, toast } = useApp();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const fsVersion = useFsVersion();

  useEffect(() => {
    if (initialOpen) act<Entry[]>('fs.list', { rel }).then((r) => setEntries(r ?? []));
  }, [rel, fsVersion]);

  /** The file open in the editor is this entry, or in this folder. */
  const opened = (e: Entry) => !!selected && (selected === e.rel || (e.dir && selected.startsWith(e.rel + '/')));
  const rename = async (e: Entry) => {
    // The editor would go on under the old name, and its save would make the old file again.
    if (opened(e) && editorGuard.dirty) return toast(`${selected}에 저장하지 않은 편집이 있어요. 저장하거나 되돌린 뒤에 이름을 바꿔 주세요.`);
    const to = await promptText({ title: '이름 바꾸기 / 옮기기', body: '프로젝트 폴더 기준 경로예요.', value: e.rel, ok: '바꾸기' });
    if (!to || to === e.rel) return;
    const r = await act<{ rel: string }>('fs.rename', { from: e.rel, to });
    if (r) {
      bumpFs();
      if (opened(e)) openFile(r.rel + selected!.slice(e.rel.length));
    }
  };
  const remove = async (e: Entry) => {
    const ok = await confirm({
      title: e.dir ? '폴더 삭제' : '파일 삭제',
      body: `${e.rel}${e.dir ? ' 폴더와 안의 파일 전부를' : '을(를)'} 휴지통으로 옮길까요? 휴지통에서 되살릴 수 있어요.${opened(e) && editorGuard.dirty ? `\n\n${selected}의 저장하지 않은 편집은 사라져요.` : ''}`,
      ok: '휴지통으로',
      danger: true,
    });
    if (!ok) return;
    const r = await act('fs.delete', { rel: e.rel });
    if (r !== undefined) {
      bumpFs();
      if (opened(e)) {
        // Asked about above.
        editorGuard.dirty = false;
        openFile(null);
      }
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
            <span className="caret">{e.dir && <Chevron open={!!open[e.rel]} />}</span>
            <Icon name={e.dir ? 'folder' : 'file'} size={14} />
            {/* A button, so the keyboard reaches it; its click is the row's. */}
            <button type="button" className="row-main r-name" aria-expanded={e.dir ? !!open[e.rel] : undefined} aria-current={selected === e.rel || undefined}>
              {e.name}
            </button>
            <MenuButton
              className="icon-btn row-more"
              title={`${e.name} 메뉴`}
              items={[
                { label: '이름 바꾸기 / 옮기기', icon: 'pencil', onClick: () => void rename(e) },
                { label: '휴지통으로', icon: 'trash', danger: true, onClick: () => void remove(e) },
              ]}
            />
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

type Hit = { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string };

function Sessions() {
  const { state, act, confirm, promptText, toast } = useApp();
  const sessions = state.sessions;
  const room = state.room;
  const busy = !!room?.activeAgentId || (room?.queue.length ?? 0) > 0;
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLButtonElement>(null);
  const endSearch = () => {
    setQuery('');
    setSearching(false);
  };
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
        <span className="side-acts">
          <button ref={searchRef} className={`icon-btn${searching ? ' on' : ''}`} title="모든 대화에서 찾기" aria-label="모든 대화에서 찾기" aria-expanded={searching} onClick={() => (searching ? endSearch() : setSearching(true))}>
            <Icon name="search" />
          </button>
          <button className="icon-btn" title="새 대화 (Ctrl+N)" aria-label="새 대화" disabled={busy} onClick={() => act('session.new')}>
            <Icon name="plus" />
          </button>
        </span>
      </div>
      {searching && (
        <div className="session-search">
          <input
            className="inp"
            autoFocus
            placeholder="모든 대화에서 찾기"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              endSearch();
              searchRef.current?.focus();
            }}
          />
        </div>
      )}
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
            <button type="button" className="row-main s-title" aria-current={x.id === sessions.activeId || undefined}>
              {x.title}
            </button>
            <span className="s-meta">{ago(x.updatedAt)}</span>
            <MenuButton
              className="icon-btn row-more"
              title={`${x.title} 메뉴`}
              items={[
                { label: '이름 바꾸기', icon: 'pencil', onClick: () => void rename(x.id, x.title) },
                { label: 'Markdown으로 내보내기', icon: 'download', onClick: () => void exportConversation(act, x.id) },
                { label: '삭제', icon: 'trash', danger: true, onClick: () => void remove(x.id, x.title) },
              ]}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
