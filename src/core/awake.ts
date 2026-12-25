// A wait for something that comes back by itself, such as a window that lost its server. Time in which nothing here ran
// doesn't count: after the PC has slept a plain timer is due at once, before the other side had a moment to come back.

/**
 * Calls `then` once `ms` have gone by without a break. Looks every `step`; one that comes more than a step late means the
 * PC slept (or this program stood still), and the wait starts over. A page that isn't shown gets its timers once a minute
 * at worst, so its step can't be shorter than that. Returns what calls it off.
 */
export function afterAwake(ms: number, step: number, then: () => void): () => void {
  let from = performance.now();
  let last = from;
  const timer = setInterval(() => {
    const now = performance.now();
    if (now - last > 2 * step) from = now;
    last = now;
    if (now - from < ms) return;
    clearInterval(timer);
    then();
  }, step);
  return () => clearInterval(timer);
}
