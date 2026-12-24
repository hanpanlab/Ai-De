import { useEffect, useRef, useState } from 'react';
import { call, windowId } from './api';
import { editedFiles } from './openfiles';
import { Mascot } from './Mascot';
import { longDraft, unsavedForms } from './unsaved';
import { useApp, useModalKeys } from './util';

export function UpdatePanel({ onClose }: { onClose: () => void }) {
  const { state, act, confirm, toast } = useApp();
  const u = state.update;
  const [asked, setRestarting] = useState(false);
  // An error after that: the new version couldn't be started, and this one goes on.
  const restarting = asked && !u?.error;
  /** The version that asked for the update came back: the setup program couldn't install the new one. */
  const [failed, setFailed] = useState(false);
  const from = useRef<string>(undefined);
  /** What the server said last before it ended. */
  const gone = useRef<typeof state.config>(undefined);
  useEffect(() => {
    if (!asked) return;
    if (!state.connected) gone.current ??= state.config;
    else if (gone.current && gone.current !== state.config) {
      // Another build reloads the page, or says so when something in it isn't saved (App).
      gone.current = undefined;
      setFailed(state.buildId === from.current);
      setRestarting(false);
    }
  }, [asked, state.connected, state.config]);

  const apply = async () => {
    // The window itself may be closed for the new version's.
    const lost = [...editedFiles().map((e) => `${e.rel} 편집`), ...unsavedForms(), ...(longDraft() ? ['쓰고 있던 글'] : [])];
    if (lost.length && !(await confirm({ title: '저장 안 한 내용', body: `저장하지 않은 것이 있어요: ${lost.join(', ')}\n업데이트하면 앱이 다시 시작되면서 사라질 수 있어요.`, ok: '그래도 업데이트', danger: true }))) return;
    setFailed(false);
    gone.current = undefined;
    from.current = state.buildId;
    for (let stopCommands = false, loseOthers = false; ; ) {
      try {
        const r = await call<{ restarting: boolean }>('update.apply', { stopCommands, loseOthers, win: windowId });
        return void (r?.restarting && setRestarting(true));
      } catch (e: any) {
        if (e?.code === 'UNSAVED') {
          if (!(await confirm({ title: '저장 안 한 내용', body: e.message, ok: '그래도 업데이트', danger: true }))) return;
          loseOthers = true;
        } else if (e?.code === 'COMMANDS') {
          if (!(await confirm({ title: '돌고 있는 명령', body: e.message, ok: '멈추고 업데이트', danger: true }))) return;
          stopCommands = true;
        } else return toast(e);
      }
    }
  };

  const busy = !!u?.checking || !!u?.applying || restarting;
  const canApply = !!u?.supported && ((u?.behind ?? 0) > 0 || !!u?.unfinished) && !u?.dirty && !u?.ahead && !busy;

  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal">
        <div className="about-head">
          <Mascot pose="star" size={64} />
          <div>
            <h2>Ai-De</h2>
            <div className="hint">여러 AI가 한 대화방에서 같이 일하는 IDE예요.</div>
          </div>
        </div>
        <div className="form" style={{ gridTemplateColumns: '120px 1fr' }}>
          <label>현재 버전</label>
          <div>
            {u?.mode === 'release' ? `v${u.current} (설치본)` : (u?.current ?? state.buildId?.slice(0, 7) ?? '알 수 없음')}
            {u?.mode === 'git' && <span className="hint"> · git 폴더</span>}
          </div>
          <label>마지막 확인</label>
          <div>{u?.checkedAt ? new Date(u.checkedAt).toLocaleString('ko-KR') : '아직 안 함'}</div>
        </div>

        <div style={{ marginTop: 14 }}>
          {!u || (!u.supported && u.reason) ? (
            <div className="note">{u?.reason ?? '업데이트 정보를 불러오는 중이에요.'}</div>
          ) : restarting || (!state.connected && u.applying) ? (
            <div className="note">새 버전으로 다시 시작하는 중이에요. 잠시 뒤 창이 저절로 새로고침돼요.</div>
          ) : u.applying ? (
            <div className="note">업데이트하는 중이에요. 끝나면 앱이 다시 시작돼요.</div>
          ) : u.checking ? (
            <div className="note">업데이트를 확인하는 중…</div>
          ) : u.behind > 0 ? (
            <>
              <div className="note">{u.mode === 'release' ? `새 버전 ${u.latest}이 나왔어요.` : `새 커밋 ${u.behind}개가 있어요.`}</div>
              <div className="update-log">{u.commits.join('\n')}</div>
              {u.dirty && <div className="note" style={{ marginTop: 8, color: 'var(--warn)' }}>앱 폴더에 커밋하지 않은 수정이 있어서 자동 업데이트를 못 해요. 수정을 커밋하거나 되돌려 주세요.</div>}
              {u.ahead > 0 && <div className="note" style={{ marginTop: 8, color: 'var(--warn)' }}>앱 폴더에 GitHub에 없는 커밋이 {u.ahead}개 있어서 자동 업데이트를 못 해요. 직접 git pull 해 주세요.</div>}
            </>
          ) : u.unfinished ? (
            <div className="note">지난 업데이트에서 새 버전은 받았지만 설치나 빌드를 끝내지 못했어요. 업데이트를 누르면 이어서 해요.</div>
          ) : u.checkedAt && !u.error ? (
            <div className="note">최신 버전이에요.</div>
          ) : null}
          {failed && <div className="note" style={{ marginTop: 8, color: 'var(--err)' }}>새 버전을 설치하지 못해서 지금 버전으로 다시 시작했어요. 잠시 뒤에 다시 업데이트해 주세요.</div>}
          {u?.error && <div className="note" style={{ marginTop: 8, color: 'var(--err)', whiteSpace: 'pre-wrap' }}>{u.error}</div>}
          {!!u?.log.length && <div className="update-log">{u.log.join('\n')}</div>}
        </div>

        <div className="modal-foot">
          {/* Shown only when there is something to install; up to date, it would be a dead primary button. */}
          {(canApply || (u?.behind ?? 0) > 0 || !!u?.unfinished) && (
            <button className="btn primary" disabled={!canApply} onClick={apply} title="새 버전을 받아 설치하고 앱을 다시 시작해요. 진행 중인 대화 턴은 멈춰요.">
              업데이트하고 다시 시작
            </button>
          )}
          <button className="btn" disabled={busy || (!!u && !u.supported && !!u.reason)} onClick={() => act('update.check')}>
            업데이트 확인
          </button>
          <div className="spacer" />
          <button className="btn ghost" disabled={busy} onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
