// @ts-check
// CONTRACT (P3): idle-nudge decision logic — pure functions, never throw.
// An idle session whose run state shows unfinished work gets at most ONE
// synthetic nudge per idle streak; the guard resets when non-idle activity
// is observed for that session or its run state is cleared (see plugin.js).

/** Run statuses that mean "nothing left to continue". */
const TERMINAL_RUN_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'canceled',
  'failed',
  'aborted',
  'closed',
]);

/**
 * Pure decision: should an idle session be nudged about unfinished work?
 * Unfinished means: a loaded (non-shimmed) state with a continuation and, when
 * run statuses are known, at least one non-terminal run. A continuation
 * without run details counts as unfinished (cannot prove otherwise).
 * @param {import('./boulder.js').RunStateResult | null | undefined} state run state for the idle session
 * @param {boolean} seen true when a nudge was already sent in this idle streak
 * @returns {boolean}
 */
export function shouldNudge(state, seen) {
  try {
    if (seen) return false;
    if (state === null || state === undefined) return false;
    if (state.shimmed) return false;
    const cont = state.continuation;
    if (cont === null || typeof cont.sessionID !== 'string' || cont.sessionID.length === 0) {
      return false;
    }
    // Upstream #4744: a completed work never restarts its continuation on
    // idle, even when other runs still show unfinished work.
    if (typeof cont.status === 'string' && cont.status.toLowerCase() === 'completed') {
      return false;
    }
    const runs = Array.isArray(state.runs) ? state.runs : [];
    if (runs.length > 0) {
      const unfinished = runs.some((run) => {
        if (run === null || typeof run !== 'object') return false;
        const status = /** @type {Record<string, unknown>} */ (run).status;
        const normalized = typeof status === 'string' ? status.toLowerCase() : '';
        return !TERMINAL_RUN_STATUSES.has(normalized);
      });
      if (!unfinished) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function recordOf(value) {
  return value !== null && typeof value === 'object'
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * Defensive session-id extraction from an event payload of unknown shape.
 * The session.idle payload shape is not documented, so try, in order:
 * ev.sessionID, ev.properties.sessionID, ev.session.id, ev.session.sessionID.
 * Returns '' when nothing usable is found.
 * @param {unknown} ev
 * @returns {string}
 */
export function extractSessionID(ev) {
  if (ev === null || typeof ev !== 'object') return '';
  const record = /** @type {Record<string, unknown>} */ (ev);
  const properties = recordOf(record.properties);
  const session = recordOf(record.session);
  /** @type {unknown[]} */
  const candidates = [
    record.sessionID,
    properties !== null ? properties.sessionID : undefined,
    session !== null ? session.id : undefined,
    session !== null ? session.sessionID : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return '';
}

/**
 * @param {string} sessionID
 * @param {string} summary
 * @returns {string}
 */
export function buildNudgeText(sessionID, summary) {
  return `[opencode-conductor] session ${sessionID} is idle with unfinished work — ${summary}. Continue it or wrap it up.`;
}
