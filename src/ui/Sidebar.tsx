import { useEffect, useRef, useState } from 'react';
import { closeFiles, editedIn, renameFiles } from './openfiles';
import { Chevron, Icon } from './icons';
import { findAgain, FindText, takeAsked } from './FindText';
import { MenuButton } from './Menu';
import { nowIn, standing, useSessionActs, useSessionHits, type Hit } from './sessions';
import { ago, bumpFs, focusMessage, onUiCommand, timeText, useApp, useDraft, useFsVersion } from './util';

/** Whether the file tree is unfolded: folded the first time, then as the user left it. */
const FILES_KEY = 'ai-de.files';

/** `files`: not when the right panel has them. */
export function Sidebar({ selectedFile, files }: { selectedFile: string | null; files: boolean }) {
  const { state } = useApp();
  return (
    <aside className="sidebar">
      <Sessions />
      {files && state.room && <Files selectedFile={selectedFile} shown />}
    </aside>
  );
}

/** The project's files, which fold away: the tree, or what a search in them found. */
export function Files({ selectedFile, shown }: { selectedFile: string | null; shown: boolean }) {
  const { state, act, openFile, promptText } = useApp();
  const room = state.room!;
  const [treeKey, setTreeKey] = useState(0);
  const [filesOpen, setFilesOpen] = useState(() => localStorage.getItem(FILES_KEY) === '1');
  const fold = (open: boolean) => {
    localStorage.setItem(FILES_KEY, open ? '1' : '0');
    setFilesOpen(open);
  };
  /** What is looked for in the files; null: the tree shows. Not a bare text: that would count as unsaved (see drafted). */
  const [find, setFind] = useDraft<{ text: string } | null>('files.find', null);
  const finding = filesOpen && find !== null;
  const findBox = useRef<HTMLInputElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const [toBox, setToBox] = useState(0);
  const startFind = (text?: string) => {
    fold(true);
    setFind((was) => (text === undefined ? (was ?? { text: '' }) : { text }));
    setToBox((n) => n + 1);
  };
  const endFind = () => {
    setFind(null);
    findButton.current?.focus();
  };
  useEffect(() => {
    const take = () => {
      const a = takeAsked();
      if (a) startFind(a.text);
    };
    take();
    return onUiCommand((c) => c === 'find-text' && take());
  }, [room.projectDir]);
  useEffect(() => {
    if (!toBox) return;
    findBox.current?.focus();
    findBox.current?.select();
  }, [toBox]);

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
    <div className={`side-section files${filesOpen ? ' open' : ''}`}>
      <div className="side-title">
        <button type="button" className="side-fold" aria-expanded={filesOpen} onClick={() => fold(!filesOpen)}>
          <Chevron open={filesOpen} />
          파일
        </button>
        <span className="side-acts">
          <button
            ref={findButton}
            className={`icon-btn${finding ? ' on' : ''}`}
            title="파일 안에서 찾기 (Ctrl+Shift+F)"
            aria-label="파일 안에서 찾기"
            aria-expanded={finding}
            onClick={() => (finding ? endFind() : startFind())}
          >
            <Icon name="search" />
          </button>
          {filesOpen && (
            <>
              <button className="icon-btn" title="새 파일" aria-label="새 파일" onClick={() => create(false)}>
                <Icon name="filePlus" />
              </button>
              <button className="icon-btn" title="새 폴더" aria-label="새 폴더" onClick={() => create(true)}>
                <Icon name="folderPlus" />
              </button>
              <button className="icon-btn" title="새로고침" aria-label="새로고침" onClick={() => (finding ? findAgain() : setTreeKey((k) => k + 1))}>
                <Icon name="refresh" />
              </button>
            </>
          )}
        </span>
      </div>
      {finding && <FindText key={room.projectDir} shown={shown} query={find.text} setQuery={(q) => setFind({ text: q })} box={findBox} onClose={endFind} />}
      {/* It stays behind a search, with its folders as they were. */}
      {filesOpen && (
        <div className="tree" hidden={finding}>
          <TreeDir key={`${room.projectDir}-${treeKey}`} rel="" depth={0} open selected={selectedFile} />
        </div>
      )}
    </div>
  );
}

interface Entry {
  name: string;
  rel: string;
  dir: boolean;
}

function TreeDir({ rel, depth, open: initialOpen, selected }: { rel: string; depth: number; open?: boolean; selected: string | null }) {
  const { state, act, openFile, confirm, promptText, toast } = useApp();
  const project = state.room!.projectDir;
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const fsVersion = useFsVersion();

  useEffect(() => {
    if (initialOpen) act<Entry[]>('fs.list', { rel }).then((r) => setEntries(r ?? []));
  }, [rel, fsVersion]);

  const rename = async (e: Entry) => {
    // The editor would go on under the old name, and its save would make the old file again.
    const unsaved = editedIn(project, e.rel);
    if (unsaved.length) return toast(`${unsaved[0]}에 저장하지 않은 편집이 있어요. 저장하거나 되돌린 뒤에 이름을 바꿔 주세요.`);
    const to = await promptText({ title: '이름 바꾸기 / 옮기기', body: '프로젝트 폴더 기준 경로예요.', value: e.rel, ok: '바꾸기' });
    if (!to || to === e.rel) return;
    const r = await act<{ rel: string }>('fs.rename', { from: e.rel, to });
    if (r) {
      renameFiles(project, e.rel, r.rel);
      bumpFs();
    }
  };
  const remove = async (e: Entry) => {
    const unsaved = editedIn(project, e.rel);
    const ok = await confirm({
      title: e.dir ? '폴더 삭제' : '파일 삭제',
      body: `${e.rel}${e.dir ? ' 폴더와 안의 파일 전부를' : '을(를)'} 휴지통으로 옮길까요? 휴지통에서 되살릴 수 있어요.${unsaved.length ? `\n\n${unsaved.join(', ')}의 저장하지 않은 편집은 사라져요.` : ''}`,
      ok: '휴지통으로',
      danger: true,
    });
    if (!ok) return;
    const r = await act('fs.delete', { rel: e.rel });
    if (r !== undefined) {
      closeFiles(project, e.rel);
      bumpFs();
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

function Sessions() {
  const { state, act } = useApp();
  const { menu } = useSessionActs();
  const sessions = state.sessions;
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLButtonElement>(null);
  const endSearch = () => {
    setQuery('');
    setSearching(false);
  };
  const hits = useSessionHits(query);
  if (!sessions) return null;

  const open = async (h: Hit) => {
    if (h.sessionId !== sessions.activeId && (await act('session.switch', { id: h.sessionId })) === undefined) return;
    if (h.messageId) focusMessage(h.messageId);
  };
  const nameOf = (author: string) => (author === 'user' ? '나' : author === 'system' ? '알림' : (state.config?.profiles.find((p) => p.id === author)?.name ?? author));

  return (
    <div className="side-section sessions">
      <div className="side-title">
        세션
        <span className="side-acts">
          <button ref={searchRef} className={`icon-btn${searching ? ' on' : ''}`} title="모든 세션에서 찾기" aria-label="모든 세션에서 찾기" aria-expanded={searching} onClick={() => (searching ? endSearch() : setSearching(true))}>
            <Icon name="search" />
          </button>
          <button className="icon-btn" title="새 세션 (Ctrl+N)" aria-label="새 세션" onClick={() => act('session.new')}>
            <Icon name="plus" />
          </button>
        </span>
      </div>
      {searching && (
        <div className="session-search">
          <input
            className="inp"
            autoFocus
            placeholder="모든 세션에서 찾기"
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
        {sessions.list.map((x) => {
          const says = standing(state, x, nowIn(state, x));
          return (
            <div
              key={x.id}
              className={`session ${x.id === sessions.activeId ? 'on' : ''}`}
              title={`${x.title}\n메시지 ${x.count}개${says.tone ? ` · ${says.text}` : ''}`}
              onClick={() => x.id !== sessions.activeId && act('session.switch', { id: x.id })}
            >
              <button type="button" className="row-main s-title" aria-current={x.id === sessions.activeId || undefined}>
                {x.title}
              </button>
              {says.tone && (
                <span className={`says ${says.tone}`} role="img" aria-label={says.text}>
                  <i className="dot" />
                </span>
              )}
              <span className="s-meta">{ago(x.updatedAt)}</span>
              <MenuButton className="icon-btn row-more" title={`${x.title} 메뉴`} items={menu(x)} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
