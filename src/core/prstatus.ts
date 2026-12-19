import type { PrStatus } from './types';

const PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);

/**
 * What `gh pr view --json state,reviewDecision,statusCheckRollup` says, in counts. The rollup holds two shapes: a CheckRun
 * (GitHub Actions and other apps: status, then a conclusion once COMPLETED) and a StatusContext (older commit statuses:
 * context and state).
 */
export function summarizePr(json: any, now = Date.now()): PrStatus {
  const out: PrStatus = { state: String(json?.state ?? '').toUpperCase() || 'UNKNOWN', pass: 0, fail: 0, pending: 0, failed: [], at: now };
  const review = String(json?.reviewDecision ?? '').toUpperCase();
  if (review) out.review = review;
  for (const c of Array.isArray(json?.statusCheckRollup) ? json.statusCheckRollup : []) {
    let verdict: 'pass' | 'fail' | 'pending';
    let name: string;
    if (c?.__typename === 'StatusContext' || ('context' in (c ?? {}) && !('conclusion' in (c ?? {})))) {
      const st = String(c.state ?? '').toUpperCase();
      verdict = st === 'SUCCESS' ? 'pass' : st === 'FAILURE' || st === 'ERROR' ? 'fail' : 'pending';
      name = String(c.context ?? '');
    } else {
      const status = String(c?.status ?? '').toUpperCase();
      const conclusion = String(c?.conclusion ?? '').toUpperCase();
      verdict = status !== 'COMPLETED' ? 'pending' : PASS.has(conclusion) ? 'pass' : FAIL.has(conclusion) ? 'fail' : 'pending';
      name = String(c?.name ?? '');
    }
    out[verdict]++;
    if (verdict === 'fail' && name && out.failed.length < 5) out.failed.push(name);
  }
  return out;
}
