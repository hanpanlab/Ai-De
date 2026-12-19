import type { ReactNode } from 'react';

// The app's mascot, 모아: a small robot with three orbs (one per agent) above its head.
// The poses are pictures drawn with Gemini (src/ui/assets/mascot); MascotFace is a small SVG of its face for tight spots.

export type MascotPose = 'hello' | 'clean' | 'tasks' | 'plugin' | 'look' | 'star';

export function Mascot({ pose, size, className }: { pose: MascotPose; size: number; className?: string }) {
  return <img className={`mascot ${className ?? ''}`} src={`/assets/mascot/${pose}.png`} alt="" draggable={false} style={{ height: size }} />;
}

/** The mascot's face. `busy` makes it bob, for while an agent is working. */
export function MascotFace({ size = 16, busy = false }: { size?: number; busy?: boolean }) {
  return (
    <svg className={`mascot-face${busy ? ' busy' : ''}`} width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="9.5" cy="4" r="2.6" fill="#d97757" />
      <circle cx="16" cy="3.4" r="2.6" fill="#4285f4" />
      <circle cx="22.5" cy="4" r="2.6" fill="#10a37f" />
      <rect x="3.5" y="8.5" width="25" height="21.5" rx="7.5" fill="#e3e7ef" />
      <rect x="7" y="12.5" width="18" height="12" rx="4.5" fill="#151922" />
      <ellipse className="eye" cx="12.6" cy="18.5" rx="1.9" ry="2.5" fill="#6ea8fe" />
      <ellipse className="eye" cx="19.4" cy="18.5" rx="1.9" ry="2.5" fill="#6ea8fe" />
    </svg>
  );
}

/** A centered empty screen: a mascot pose (or its face) above a short explanation. */
export function EmptyState({ pose, size = 112, face, children }: { pose?: MascotPose; size?: number; face?: boolean; children: ReactNode }) {
  return (
    <div className="empty-state">
      {pose ? <Mascot pose={pose} size={size} /> : face ? <MascotFace size={44} /> : null}
      <div className="empty-text">{children}</div>
    </div>
  );
}
