// What a window does when it is asked to close: kept apart from the window so that it can be tried without one.

export interface CloseFacts {
  /** 「종료」 in the menu or by the clock: the app ends, whatever 「창을 닫아도 계속 실행」 says. */
  quit: boolean;
  /** The server's answer. None when it took too long, or can't be reached. */
  said?: { work: string[]; keep: boolean };
  /** The server is there, as far as this window knows. */
  connected: boolean;
  /** 「창을 닫아도 계속 실행」 is on, as this window knows it. */
  keeps: boolean;
  /** What isn't saved. */
  lost: string[];
  /** What the user has just said yes to (the `about` of the question): asked again only when there is more to it by now. */
  agreed?: string[];
}

export type CloseStep = { do: 'hide' } | { do: 'close' } | { do: 'ask'; body: string; about: string[] };

export function closeStep(f: CloseFacts): CloseStep {
  // A server that is there but doesn't answer in time is busy: something may well be running. Nothing ends without a word.
  const silent = !f.said && f.connected;
  if (!f.quit && (f.said ? f.said.keep : silent && f.keeps)) return { do: 'hide' };
  const work = f.said?.work ?? [];
  const end = f.quit ? '끝내면' : '닫으면';
  const lines = [
    f.lost.length ? `저장하지 않은 것: ${f.lost.join(', ')}` : '',
    work.length ? `${end} 멈추는 것: ${work.join(', ')}` : '',
    silent ? `지금 돌고 있는 일이 있는지 확인하지 못했어요. ${end} 에이전트의 작업과 터미널 명령이 모두 멈춰요.` : '',
  ].filter(Boolean);
  const about = [...f.lost, ...work, ...(silent ? ['?'] : [])];
  return about.some((x) => !f.agreed?.includes(x)) ? { do: 'ask', body: lines.join('\n'), about } : { do: 'close' };
}
