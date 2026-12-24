import { useEffect, useRef, useState } from 'react';
import { MenuButton } from './Menu';
import { call } from './api';
import { createEditor, type EditorHandle } from './codemirror';
import { EmptyState } from './Mascot';
import { Icon } from './icons';
import { tabNames } from './filetabs';
import { closeFiles, dropKept, hasEdits, keepEdits, keptEdits, renameFiles, setEdited, showFile, takePlace, useOpenFiles, watchEdits } from './openfiles';
import { placeIn, type Place } from './place';
import { findAgain } from './FindText';
import { bumpFs, useApp, useFsVersion } from './util';

interface FileData {
  text: string;
  truncated: boolean;
  binary: boolean;
  /** Not UTF-8 (CP949 and the like): read-only, since saving would replace its characters. */
  legacy?: boolean;
  size: number;
  mtimeMs: number;
  eol: 'crlf' | 'lf';
  bom: boolean;
}

/** With the line ends of the editor, which knows one kind (`eol` is the file's): else an edit taken back would still count as one. */
const readFile = async (rel: string): Promise<FileData> => {
  const r = await call<FileData>('fs.read', { rel });
  return { ...r, text: r.text.replace(/\r\n?/g, '\n') };
};

/** The open files: a tab each, and the editor of the one that shows. The others stay behind it as they were left. */
export function FilePane({ project }: { project: string }) {
  const files = useOpenFiles(project)!;
  const now = files.recent[0];
  // An editor begins when its file is first looked at: files open since the last time cost nothing until then.
  const begun = useRef(new Set<string>());
  if (now) begun.current.add(now);
  for (const x of begun.current) if (!files.list.includes(x)) begun.current.delete(x);
  if (!now)
    return (
      <EmptyState pose="look" size={104}>
        「파일」을 펼쳐서 고르거나 Ctrl+P로 찾아 주세요. 파일 안의 글자는 Ctrl+Shift+F로 찾아요.
        <br />
        여기에서 바로 읽고 고칠 수 있어요.
      </EmptyState>
    );
  return (
    <>
      <FileTabs project={project} list={files.list} now={now} />
      {files.list.map((rel) => begun.current.has(rel) && <FileEditor key={rel} project={project} rel={rel} hidden={rel !== now} />)}
    </>
  );
}

function FileTabs({ project, list, now }: { project: string; list: string[]; now: string }) {
  const { confirm } = useApp();
  const row = useRef<HTMLDivElement>(null);
  const names = tabNames(list);
  useEffect(() => {
    row.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [now, list]);
  const close = async (rel: string) => {
    if (hasEdits(project, rel) && !(await confirm({ title: '저장 안 한 편집', body: `${rel}\n저장하지 않은 편집을 버리고 닫을까요?`, ok: '버리고 닫기', danger: true }))) return;
    closeFiles(project, rel);
  };
  return (
    <div ref={row} className="file-tabs" role="group" aria-label="열어 둔 파일" onWheel={(e) => !e.deltaX && row.current?.scrollBy({ left: e.deltaY })}>
      {list.map((rel, i) => {
        const unsaved = hasEdits(project, rel);
        return (
          <span
            key={rel}
            className={`file-tab${rel === now ? ' on' : ''}`}
            title={rel}
            // The middle button closes, as in a browser; pressed down it would begin to scroll.
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => e.button === 1 && void close(rel)}
          >
            <button type="button" className="row-main" aria-current={rel === now || undefined} onClick={() => showFile(project, rel)}>
              {names[i]}
            </button>
            {unsaved && <i className="dirty-dot" role="img" aria-label="저장 안 됨" title="저장 안 됨" />}
            <button type="button" className="x" title="닫기" aria-label={`${names[i]} 닫기`} onClick={() => void close(rel)}>
              <Icon name="close" size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/** Where one comes for something, and the file on the disk then: what was found was found in that. */
interface Went {
  at: Place;
  disk?: string;
}

/** A file that is not edited here, with the place one came for marked. `cut`: only its first part. */
function PlainText({ text, went, cut }: { text: string; went?: Went; cut?: boolean }) {
  const here = useRef<HTMLElement>(null);
  useEffect(() => {
    here.current?.scrollIntoView({ block: 'center' });
  }, [went]);
  const p = went && placeIn(text, went.at);
  if (!p || p.gone)
    return (
      <>
        {went && (
          <div className="hint" style={{ marginBottom: 6 }}>
            {cut ? '찾은 곳은 여기에 안 보이는 뒷부분에 있어요.' : '찾은 곳이 지금은 이 파일에 없어요.'}
          </div>
        )}
        <div className="file-view">{text}</div>
      </>
    );
  return (
    <div className="file-view">
      {text.slice(0, p.from)}
      <mark ref={here}>{text.slice(p.from, p.to)}</mark>
      {text.slice(p.to)}
    </div>
  );
}

function FileEditor({ project, rel, hidden }: { project: string; rel: string; hidden: boolean }) {
  const { state, act, toast, confirm, promptText } = useApp();
  const [data, setDataState] = useState<FileData | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loadId, setLoadId] = useState(0);
  const [dirty, setDirtyState] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const [saving, setSaving] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const ed = useRef<EditorHandle | null>(null);
  const savedText = useRef('');
  /** What the editor begins with: the file, or the edits kept from before. */
  const startText = useRef('');
  const dataRef = useRef<FileData | null>(null);
  const setData = (d: FileData) => {
    dataRef.current = d;
    setDataState(d);
  };
  // Counts up whenever what is being read is no longer wanted: the file closed, a newer read, a save. An answer that comes
  // after that would put old text over new.
  const turn = useRef(0);
  const savingRef = useRef(false);

  const dirtyRef = useRef(false);
  const setDirty = (v: boolean) => {
    dirtyRef.current = v;
    setEdited(project, rel, v);
    setDirtyState(v);
  };

  const editable = !!data && !data.binary && !data.truncated && !data.legacy;

  const load = async (path: string) => {
    const mine = ++turn.current;
    try {
      const r = await readFile(path);
      if (mine !== turn.current) return;
      turn.current++;
      savedText.current = r.text;
      // Edits kept since the panel was closed, or another project opened: they are back in the editor.
      const back = !r.binary && !r.truncated && !r.legacy ? keptEdits(project, path) : undefined;
      const edited = !!back && back.text !== r.text;
      startText.current = edited ? back.text : r.text;
      setData(edited ? { ...r, mtimeMs: back.mtimeMs } : r);
      setLoadErr(null);
      setDirty(edited);
      if (back) dropKept(project, path);
      setChangedOnDisk(edited && Math.abs(r.mtimeMs - back.mtimeMs) > 1);
      setLoadId((n) => n + 1);
    } catch (e: any) {
      if (mine !== turn.current) return;
      // Reading it again failed: what is in the editor stays.
      if (dataRef.current) return toast(e);
      setLoadErr(e?.message ?? String(e));
    }
  };

  useEffect(() => {
    void load(rel);
    const edits = () => (dirtyRef.current && dataRef.current ? { rel, text: ed.current?.getText() ?? startText.current, mtimeMs: dataRef.current.mtimeMs } : undefined);
    const unwatch = watchEdits(project, edits);
    return () => {
      turn.current++;
      unwatch();
      // The panel was closed or another project is open. (A file that is closed has let go of its edits before this.)
      const e = edits();
      if (e) keepEdits(project, e);
    };
  }, []);

  const save = async () => {
    // One at a time: two at once could reach the disk in the wrong order.
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      for (let force = false; ; force = true) {
        const h = ed.current;
        const d = dataRef.current;
        if (!d || !h) return;
        const text = h.getText();
        const mine = ++turn.current;
        try {
          const r = await call<{ mtimeMs: number; size: number }>('fs.write', { rel, text, baseMtime: force ? undefined : d.mtimeMs, eol: d.eol, bom: d.bom });
          toast('저장했어요', 'info');
          findAgain();
          // Its editor is gone by now, and what it left behind is this text.
          if (keptEdits(project, rel)?.text === text) dropKept(project, rel);
          if (mine !== turn.current || ed.current !== h) return;
          turn.current++;
          savedText.current = text;
          setData({ ...d, mtimeMs: r.mtimeMs, size: r.size, text });
          // Typing went on while it was being written: that part is not saved yet.
          setDirty(h.getText() !== text);
          setChangedOnDisk(false);
          return;
        } catch (e: any) {
          if (e?.code !== 'CONFLICT') {
            toast(e);
            return;
          }
          const ow = await confirm({
            title: '디스크의 파일이 바뀌었어요',
            body: `${e.message}\n내 편집으로 덮어쓸까요? 취소하면 편집 내용은 그대로 남아요.`,
            ok: '덮어쓰기',
            danger: true,
          });
          if (!ow || ed.current !== h) return;
        }
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // (Re)create the editor for each load.
  useEffect(() => {
    if (!editable || !holder.current) return;
    const h = createEditor(holder.current, {
      text: startText.current,
      rel,
      onChange: (t) => setDirty(t !== savedText.current),
      onSave: () => void saveRef.current(),
    });
    ed.current = h;
    return () => {
      h.destroy();
      ed.current = null;
    };
  }, [loadId, editable]);

  /** Reads the file again, and shows it when it has changed and holds no edits. Tells what the disk has. */
  const pickUp = async (live = () => true): Promise<FileData | undefined> => {
    const mine = turn.current;
    const r = await readFile(rel);
    const d = dataRef.current;
    if (!live() || mine !== turn.current || !d) return;
    if (Math.abs(r.mtimeMs - d.mtimeMs) <= 1) return r;
    if (dirtyRef.current) {
      setChangedOnDisk(true);
      return r;
    }
    savedText.current = startText.current = r.text;
    setData(r);
    const canEdit = (f: FileData) => !f.binary && !f.truncated && !f.legacy;
    if (ed.current && canEdit(r) && canEdit(d)) ed.current.setText(r.text);
    else setLoadId((n) => n + 1);
    setDirty(false);
    return r;
  };

  const [went, setWent] = useState<Went>();
  const going = useRef(0);
  // Where a search or a link leads, once the text is there: the one on the disk, which another program may have saved.
  useEffect(() => {
    if (hidden || !data) return;
    const at = takePlace(project, rel);
    if (!at) return;
    const mine = ++going.current;
    const go = (disk?: string) => mine === going.current && setWent({ at, disk });
    pickUp().then(
      (r) => go(r?.text),
      () => go(),
    );
  });
  // The editor of this very draw is made by now, above.
  useEffect(() => {
    if (!went || !ed.current) return;
    if (!ed.current.reveal(went.at, went.disk ?? savedText.current) && went.at.hit) toast('찾은 글자가 지금 고치고 있는 글에는 없어요', 'info');
  }, [went]);

  // Agents edit files too: when a turn or task ends, pick up changes on disk.
  const taskSig = state.room?.tasks.map((t) => t.status).join(',');
  const fsVersion = useFsVersion(); // files put back from a checkpoint, renamed, created
  useEffect(() => {
    if (!dataRef.current) return;
    let live = true;
    pickUp(() => live).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [state.room?.activeAgentId, taskSig, fsVersion]);

  const rename = async () => {
    if (dirty) {
      toast('먼저 저장하거나 되돌려 주세요');
      return;
    }
    const to = await promptText({ title: '이름 바꾸기 / 옮기기', body: '프로젝트 폴더 기준 경로예요.', value: rel, ok: '바꾸기' });
    if (!to || to === rel) return;
    const r = await act<{ rel: string }>('fs.rename', { from: rel, to });
    if (r) {
      renameFiles(project, rel, r.rel);
      bumpFs();
    }
  };

  const remove = async () => {
    const ok = await confirm({ title: '파일 삭제', body: `${rel}\n휴지통으로 옮길까요? 휴지통에서 되살릴 수 있어요.${dirtyRef.current || hasEdits(project, rel) ? '\n\n저장하지 않은 편집은 사라져요.' : ''}`, ok: '휴지통으로', danger: true });
    if (!ok) return;
    const r = await act('fs.delete', { rel });
    if (r !== undefined) {
      closeFiles(project, rel);
      bumpFs();
      toast('휴지통으로 옮겼어요', 'info');
    }
  };

  const revert = async () => {
    if (dirty && !(await confirm({ title: '되돌리기', body: '저장하지 않은 편집을 버리고 디스크의 내용으로 다시 열까요?', ok: '되돌리기', danger: true }))) return;
    await load(rel);
  };

  /** Edits kept for a file that isn't there any more, by this name. */
  const left = loadErr ? keptEdits(project, rel) : undefined;
  return (
    <div className="file-editor" hidden={hidden}>
      <div className="tab-tools">
        <b className="file-name" title={rel}>
          {rel}
        </b>
        {dirty && <span className="dirty-dot" title="저장 안 됨" />}
        {editable && (
          <button className="btn small primary" disabled={!dirty || saving} onClick={() => save()} title="Ctrl+S">
            저장
          </button>
        )}
        <MenuButton
          title="파일 메뉴"
          items={[
            editable && { label: '디스크에서 다시 읽기', icon: 'refresh', disabled: saving, onClick: () => void revert() },
            {
              label: 'VS Code로 열기',
              icon: 'external',
              onClick: async () => {
                const opened = await act<boolean>('fs.openInCode', { rel });
                if (opened === false) toast('VS Code(code 명령)를 못 찾아서 탐색기로 열었어요', 'info');
              },
            },
            { label: '탐색기에서 보기', icon: 'folder', onClick: () => void act('fs.reveal', { rel }) },
            'line',
            { label: '이름 바꾸기 / 옮기기', icon: 'pencil', onClick: () => void rename() },
            { label: '휴지통으로', icon: 'trash', danger: true, onClick: () => void remove() },
          ]}
        />
      </div>
      {changedOnDisk && (
        <div className="note warn-note">
          이 파일이 디스크에서 바뀌었어요 (AI가 고쳤을 수 있어요). 저장하면 덮어쓸지 물어볼게요. 디스크 내용을 보려면 ⋯ 메뉴의 「디스크에서 다시 읽기」를 눌러 주세요.
        </div>
      )}
      {loadErr ? (
        <>
          <div className="hint">열지 못했어요: {loadErr}</div>
          {left && (
            <>
              <div className="note warn-note" style={{ margin: '6px 0' }}>
                저장하지 않은 글은 남아 있어요. 파일 이름이 바뀌었거나 지워졌다면 글을 복사해서 새 자리에 붙여 넣어 주세요.{' '}
                <button className="btn small" onClick={() => void navigator.clipboard.writeText(left.text).then(() => toast('글을 복사했어요', 'info'), () => toast('복사하지 못했어요. 아래 글을 직접 골라서 복사해 주세요.'))}>
                  글 복사
                </button>
              </div>
              <PlainText text={left.text} />
            </>
          )}
        </>
      ) : !data ? (
        <div className="hint">불러오는 중…</div>
      ) : data.binary ? (
        <div className="hint">바이너리 파일이에요 ({data.size.toLocaleString()} 바이트). 앱에서는 편집할 수 없어요.</div>
      ) : data.truncated ? (
        <>
          <div className="hint" style={{ marginBottom: 6 }}>200KB가 넘는 파일이라 앞부분만 읽기 전용으로 보여 드려요. 편집은 VS Code로 해 주세요.</div>
          <PlainText text={data.text} went={went} cut />
        </>
      ) : data.legacy ? (
        <>
          <div className="hint" style={{ marginBottom: 6 }}>
            UTF-8이 아닌 파일이에요 (CP949 같은 옛 인코딩으로 보여 드려요). 앱에서 저장하면 글자가 깨져서 읽기 전용이에요. 편집은 VS Code로 해 주세요.
          </div>
          <PlainText text={data.text} went={went} />
        </>
      ) : (
        <>
          <div className="cm-holder" ref={holder} />
          <div className="hint editor-foot">
            {data.eol.toUpperCase()}
            {data.bom ? ' · BOM' : ''} · UTF-8 · Ctrl+S 저장 · Ctrl+F 찾기
          </div>
        </>
      )}
    </div>
  );
}
