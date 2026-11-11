// @ts-check
// CONTRACT (g): push/merge approval wall. NOTHING may push or merge without
// an explicit `go` (approved === true). Strict equality: truthy-but-vague
// values ("yes", 1) do NOT open the gate.
// CONTRACT (g1): buildPermissionAssert maps a tool.execute.before event to a
// ctx.permission.assert payload for guarded git actions. Pure; returns null
// when the event lacks the sessionID the assert call needs (the caller then
// falls back to the legacy deny throw).
/**
 * @param {{ approved?: unknown }} input
 * @returns {boolean}
 */
export function isPushAllowed(input) {
  return input?.approved === true;
}

/**
 * @param {{ approved?: unknown }} input
 * @returns {boolean}
 */
export function isMergeAllowed(input) {
  return input?.approved === true;
}

/**
 * Extract the shell command string from a tool event, defensively.
 * @param {Record<string, unknown>} input
 * @returns {string}
 */
function commandText(input) {
  if (typeof input.command === 'string' && input.command.length > 0) return input.command;
  const nested = input.input;
  if (nested !== null && typeof nested === 'object') {
    const command = /** @type {Record<string, unknown>} */ (nested).command;
    if (typeof command === 'string' && command.length > 0) return command;
  }
  return '';
}

/**
 * @param {Record<string, unknown>} input
 * @returns {Record<string, unknown> | null}
 */
/**
 * The permission rules are written as prefixed command patterns (`git push *`),
 * but the event carries the whole shell script. A script whose first line is
 * `cd …` therefore matches no rule and every such push falls through to the
 * blanket ask. Return the single command the guard is actually about, so the
 * rules see what they were written for.
 * @param {string} cmd
 * @param {'git-push' | 'git-merge'} action
 * @returns {string}
 */
function commandSegment(cmd, action) {
  const pattern =
    action === 'git-merge'
      ? /(?:gh\s+pr\s+merge\b|glab\s+mr\s+(?:merge|accept)\b|state_event=merge)/
      : /git\s+push\b/;
  const parts = cmd
    .split(/\r?\n|&&|\|\||;/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  for (const part of parts) {
    if (pattern.test(part)) return part;
  }
  return cmd;
}

function nestedContext(input) {
  const context = input.context;
  return context !== null && typeof context === 'object'
    ? /** @type {Record<string, unknown>} */ (context)
    : null;
}

/**
 * Build the V2 permission.assert payload for a guarded git action from the
 * fields available on the event (top-level first, then a nested `context`
 * object — the exact execute.before payload shape is not fully documented).
 * The `source` ids are attached only when both messageID and id are present.
 * @param {unknown} rawInput tool.execute.before event
 * @param {'git-push' | 'git-merge'} action
 * @returns {{ sessionID: string, agent?: string, action: string, resources: string[], source?: { type: 'tool', messageID: string, id: string } } | null}
 */
export function buildPermissionAssert(rawInput, action) {
  try {
    if (rawInput === null || typeof rawInput !== 'object') return null;
    const input = /** @type {Record<string, unknown>} */ (rawInput);
    const sessionID = typeof input.sessionID === 'string' ? input.sessionID : '';
    if (sessionID.length === 0) return null;
    const cmd = commandText(input);
    /** @type {{ sessionID: string, agent?: string, action: string, resources: string[], source?: { type: 'tool', messageID: string, id: string } }} */
    const payload = {
      sessionID,
      action,
      resources: [cmd.length > 0 ? commandSegment(cmd, action) : JSON.stringify(input.input ?? '')],
    };
    const context = nestedContext(input);
    const pick = (/** @type {string} */ key) => {
      const direct = input[key];
      if (typeof direct === 'string' && direct.length > 0) return direct;
      const fromContext = context !== null ? context[key] : undefined;
      return typeof fromContext === 'string' && fromContext.length > 0 ? fromContext : '';
    };
    const agent = pick('agent');
    if (agent.length > 0) payload.agent = agent;
    const messageID = pick('messageID');
    const id = pick('id');
    if (messageID.length > 0 && id.length > 0) {
      payload.source = { type: 'tool', messageID, id };
    }
    return payload;
  } catch {
    return null;
  }
}
