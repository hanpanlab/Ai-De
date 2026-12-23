// Over a conversation opened from the map: which session it is, how it stands, and the way back.
import { Icon } from './icons';
import { MenuButton } from './Menu';
import { standing } from './SessionMap';
import { nowIn, useSessionActs } from './sessions';
import { useApp } from './util';

export function SessionBar({ onBack }: { onBack: () => void }) {
  const { state } = useApp();
  const { menu } = useSessionActs();
  const x = state.sessions?.list.find((s) => s.id === state.sessions?.activeId);
  const says = x && standing(state, x, nowIn(state, x));
  return (
    <div className="session-bar">
      <button type="button" className="head-btn" title="지도로 돌아가기 (Ctrl+M)" onClick={onBack}>
        <Icon name="back" />
        지도
      </button>
      {x && (
        <>
          <b title={x.title}>{x.title}</b>
          {says?.tone && (
            <span className={`says ${says.tone}`}>
              <i className="dot" />
              <span>{says.text}</span>
            </span>
          )}
          <div className="spacer" />
          <MenuButton title={`${x.title} 메뉴`} items={menu(x)} />
        </>
      )}
    </div>
  );
}
