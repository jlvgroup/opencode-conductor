// @ts-check
// CONTRACT (f): plugin entry using ONLY documented V2 hooks.
// Allowed: tool.execute.before, tool.execute.after, event,
// experimental.session.compacting (+ shell.env only if ever needed —
// deliberately NOT wired: the contract allowlist excludes it).
// No OMO dependency. Every handler is wrapped so plugin failure is
// non-fatal and logged.
// NOTE: chat.params / chat.message / messages-transform / system-transform
// have no V2 equivalent and are intentionally left unimplemented.
// V2 feature ports:
//   P1 push/merge guard routes through ctx.permission.assert when available
//      (legacy deny throw kept as fallback; read-only denies unchanged).
//   P2 durable continuation: published once on setup via
//      ctx.session.instructions.entry.put (runtime-verified API), and
//      re-injected by the compaction hook as a synthetic part carrying the
//      upstream compaction_continue marker when the registry has the session.
//   P3 idle nudge: at most one synthetic nudge per idle streak for a session
//      with unfinished run-state work; never throws.
//   P4 evidence ring: bounded in-memory record of tool executions.
import { readFileSync } from 'node:fs';
import { canUseTool } from './permissions.js';
import { isPushAllowed, isMergeAllowed, buildPermissionAssert } from './approval.js';
import { runStatesFromSetupDoc, buildContinuationEntry } from './boulder.js';
import { shouldNudge, extractSessionID, buildNudgeText } from './nudge.js';
import { recordToolEvidence } from './evidence.js';

/** @typedef {Record<string, unknown>} HookInput */
/** @typedef {(input: HookInput) => unknown} HookFn */

/**
 * @typedef {object} GuardCtx
 * @property {{ hook: (name: string, fn: HookFn) => Promise<unknown> }} tool
 * @property {{
 *   hook: (name: string, fn: HookFn) => Promise<unknown>,
 *   synthetic?: (input: { sessionID: string, text: string }) => Promise<unknown>,
 *   instructions?: { entry?: {
 *     put?: (input: { sessionID: string, key: string, value: string }) => Promise<void>,
 *     remove?: (input: { sessionID: string, key: string }) => Promise<void>,
 *   } },
 * }} session
 * @property {{ subscribe: (opts: { types?: string[], signal: AbortSignal }) => AsyncIterable<unknown> }} event
 * @property {{ assert?: (input: Record<string, unknown>) => Promise<void> }} [permission]
 */

/** Prefix that marks a permission denial which must propagate out of a hook. */
const PERMISSION_DENIED = '[opencode-conductor] permission denied';

/** Per-session run-state registry: continuation-bearing states keyed by the session they belong to. */
const runStates = /** @type {Map<string, import('./boulder.js').RunStateResult>} */ (new Map());
/** Sessions already nudged in the current idle streak. */
const nudged = /** @type {Set<string>} */ (new Set());

/** Wrap a hook so failures log instead of breaking the session. */
function safe(/** @type {HookFn} */ fn) {
  return async (/** @type {unknown} */ raw) => {
    try {
      const input = /** @type {HookInput} */ (
        raw !== null && typeof raw === 'object' ? raw : {}
      );
      return await fn(input);
    } catch (err) {
      console.error('[opencode-conductor] hook failed (non-fatal):', err);
      return undefined;
    }
  };
}

/**
 * Like safe(), its own try/catch wrapper, but permission denials
 * (PERMISSION_DENIED prefix) rethrow so the deny reaches the tool call
 * instead of being swallowed. All other failures log and continue — the
 * same treatment the legacy safe() gives every throw.
 * @param {HookFn} fn
 */
function safeGuard(fn) {
  return async (/** @type {unknown} */ raw) => {
    try {
      const input = /** @type {HookInput} */ (
        raw !== null && typeof raw === 'object' ? raw : {}
      );
      return await fn(input);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(PERMISSION_DENIED)) throw err;
      console.error('[opencode-conductor] hook failed (non-fatal):', err);
      return undefined;
    }
  };
}

/**
 * Emit one per-hook timing line to stderr. No-op unless timing is
 * enabled (OPENCODE_CONDUCTOR_TIMING=1), so callers can call freely.
 * Format: `[opencode-conductor] hook <name> <duration_ms>ms`.
 * @param {string} name hook name to report
 * @param {number} startedAt performance.now() captured before the hook ran
 */
function logTiming(name, startedAt) {
  if (process.env.OPENCODE_CONDUCTOR_TIMING !== '1') return;
  console.error(
    `[opencode-conductor] hook ${name} ${(performance.now() - startedAt).toFixed(3)}ms`,
  );
}

/**
 * Opt-in per-hook latency instrumentation (diagnostics only — measures,
 * never changes behaviour). With OPENCODE_CONDUCTOR_TIMING=1 every call
 * of the wrapped hook logs one stderr line carrying the hook's own name;
 * errors and return values pass through unchanged (try/finally, so
 * permission denies still rethrow). With the flag unset — the default —
 * fn is returned untouched: zero overhead, no output.
 * @param {string} name hook name to report on each call
 * @param {HookFn} fn hook to measure
 * @returns {HookFn}
 */
export function timed(name, fn) {
  if (process.env.OPENCODE_CONDUCTOR_TIMING !== '1') return fn;
  return async (raw) => {
    const startedAt = performance.now();
    try {
      return await fn(raw);
    } finally {
      logTiming(name, startedAt);
    }
  };
}

/** @param {unknown} value */
function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Test/ops seam: seed or clear the per-session run-state registry used by
 * the compaction hook and the idle nudge. Not part of the runtime wiring —
 * runtime seeding happens once on setup from state/migrated-boulder-v2.json.
 * @param {string} sessionID
 * @param {import('./boulder.js').RunStateResult | null} state
 */
export function seedRunState(sessionID, state) {
  if (typeof sessionID !== 'string' || sessionID === '' || state === null) {
    runStates.delete(sessionID);
    return;
  }
  runStates.set(sessionID, state);
}

/**
 * Append the session's continuation to a compaction event as a synthetic
 * user message whose text part carries the upstream OMO compaction marker
 * (`metadata.compaction_continue === true`). Best-effort: returns false and
 * changes nothing when the event has no message array to append to.
 * @param {HookInput} event
 * @param {string} sessionID
 * @param {string} summary
 * @returns {boolean} whether a message was appended
 */
export function injectContinuationMessage(event, sessionID, summary) {
  const messages = event.messages;
  if (!Array.isArray(messages)) return false;
  const text =
    typeof summary === 'string' && summary.trim() !== ''
      ? summary
      : `resume session ${sessionID}`;
  messages.push({
    info: {
      id: `conductor-continuation-${sessionID}-${Date.now()}`,
      sessionID,
      role: 'user',
      agent: 'compaction',
      time: { created: Date.now() },
    },
    parts: [
      {
        type: 'text',
        text,
        synthetic: true,
        metadata: { compaction_continue: true },
      },
    ],
  });
  return true;
}

/**
 * The shell command this event runs, or '' when the tool takes no command.
 * Guarding on the raw `JSON.stringify(input.input)` misreads any tool whose
 * arguments merely CONTAIN the words "git push" or "glab mr merge" (a memory
 * write, a compress summary) as that action, and asks the user to approve a
 * merge that is not happening.
 * @param {Record<string, unknown>} input
 * @returns {string}
 */
function commandOf(input) {
  const direct = /** @type {Record<string, unknown>} */ (input).command;
  if (typeof direct === 'string' && direct.trim().length > 0) return direct;
  const nested = /** @type {Record<string, unknown>} */ (input).input;
  if (nested !== null && typeof nested === 'object') {
    const command = /** @type {Record<string, unknown>} */ (nested).command;
    if (typeof command === 'string' && command.trim().length > 0) return command;
  }
  return '';
}

/**
 * @param {unknown} ev
 * @returns {string}
 */
function eventType(ev) {
  if (ev !== null && typeof ev === 'object' && 'type' in ev) {
    const type = /** @type {Record<string, unknown>} */ (ev).type;
    return typeof type === 'string' ? type : '';
  }
  return '';
}

/**
 * Read the plugin-owned persisted run state (state/migrated-boulder-v2.json,
 * a read-only migration artifact) into per-session run states. A missing or
 * corrupt file yields [] — never throws.
 * @returns {import('./boulder.js').RunStateResult[]}
 */
function readSetupRunStates() {
  try {
    const raw = readFileSync(
      new URL('../state/migrated-boulder-v2.json', import.meta.url),
      'utf8',
    );
    return runStatesFromSetupDoc(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * Route a blocked git push/merge through the V2 permission flow
 * (ctx.permission.assert) when it is available and the event carries the
 * sessionID the call needs; otherwise fall back to the legacy deny throw.
 * A resolved assert means the action was allowed (rule or approval) — the
 * call proceeds. A rejected assert is rethrown with the PERMISSION_DENIED
 * prefix so safeGuard() propagates the deny.
 * @param {GuardCtx} ctx
 * @param {HookInput} input
 * @param {'git-push' | 'git-merge'} action
 * @param {string} fallbackMessage
 */
async function guardGitAction(ctx, input, action, fallbackMessage) {
  const assertFn = ctx.permission?.assert;
  const payload =
    typeof assertFn === 'function' ? buildPermissionAssert(input, action) : null;
  if (typeof assertFn === 'function' && payload !== null) {
    try {
      await assertFn(payload);
      return;
    } catch (err) {
      throw new Error(
        `${PERMISSION_DENIED}: ${action} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw new Error(fallbackMessage);
}

export const hooks = {
  'tool.execute.before': timed(
    'tool.execute.before',
    safe((input) => {
      const agent = asString(input.agent);
      const tool = asString(input.tool);
      if (agent && tool && !canUseTool(agent, tool)) {
        throw new Error(`[opencode-conductor] denied: ${agent} may not use ${tool}`);
      }
      if (input.operation === 'push' && !isPushAllowed(input)) {
        throw new Error('[opencode-conductor] denied: push requires explicit go');
      }
      if (input.operation === 'merge' && !isMergeAllowed(input)) {
        throw new Error('[opencode-conductor] denied: merge requires explicit go');
      }
      return undefined;
    }),
  ),
  'tool.execute.after': timed(
    'tool.execute.after',
    safe((input) => {
      recordToolEvidence(input);
      return undefined;
    }),
  ),
  event: timed('event', safe(() => undefined)),
  'experimental.session.compacting': timed(
    'experimental.session.compacting',
    safe(() => undefined),
  ),
};

/** @returns {string[]} */
export function getHookNames() {
  return Object.keys(hooks);
}

/**
 * V2 entrypoint. The V2 loader requires the default export to be a definition
 * with an `id` plus `effect` or `setup` (plain object suffices — no
 * `@opencode/plugin` dependency needed). The contract logic above is rewired:
 *   tool.execute.before -> ctx.tool.hook("execute.before")  [P1: permission.assert]
 *   tool.execute.after  -> ctx.tool.hook("execute.after")   [P4: evidence ring]
 *   event               -> ctx.event.subscribe              [P3: idle nudge + sink]
 *   experimental.session.compacting -> ctx.session.hook("compaction").
 * Compaction injection is best-effort: the V2 compaction event shape is not
 * fully documented, so continuation state is attached under a namespaced key
 * (ignored if unsupported, never throws thanks to safe()).
 * P2 publishes the setup-loaded continuation once via
 * ctx.session.instructions.entry.put; the compaction hook remains as the
 * fallback path. Every new registration is defensive: absent APIs or
 * differently-shaped payloads degrade to a no-op, never a crash.
 */
export default {
  id: 'opencode-conductor',
  /**
   * @param {GuardCtx} ctx
   * @returns {Promise<() => void>}
   */
  setup: async (ctx) => {
    const setupStartedAt = performance.now();
    /** Per-session run states (setup-seeded, refreshed by the compaction hook). */
    // Per-session run-state registry (setup-seeded, refreshed by the
    // compaction hook and the seedRunState test/ops seam) and the nudge
    // guard live at module scope: the plugin loads once per runtime.
    const controller = new AbortController();

    // P1: push/merge guard — permission.assert when possible, deny throw as
    // fallback. Read-only agent denies keep their existing behaviour.
    await ctx.tool.hook(
      'execute.before',
      timed(
        'execute.before',
        safeGuard(async (input) => {
          const tool = asString(input.tool);
          const agent = asString(input.agent);
          if (agent && tool && !canUseTool(agent, tool)) {
            throw new Error(`[opencode-conductor] denied: ${agent} may not use ${tool}`);
          }
          const cmd = commandOf(input);
          if (cmd.length > 0 && /git\s+push\b/.test(cmd) && !isPushAllowed(input)) {
            await guardGitAction(
              ctx,
              input,
              'git-push',
              '[opencode-conductor] denied: push requires explicit go',
            );
            return undefined;
          }
          if (cmd.length > 0 && /gh\s+pr\s+merge\b|glab\s+mr\s+(?:merge|accept)\b|state_event=merge/.test(cmd) && !isMergeAllowed(input)) {
            await guardGitAction(
              ctx,
              input,
              'git-merge',
              '[opencode-conductor] denied: merge requires explicit go',
            );
          }
          return undefined;
        }),
      ),
    );

    // P4: evidence ring for tool executions (bounded, in-memory only).
    await ctx.tool.hook(
      'execute.after',
      timed(
        'execute.after',
        safe((input) => {
          recordToolEvidence(input);
          return undefined;
        }),
      ),
    );

    // Compaction hook: re-inject the session's tracked continuation when the
    // runtime compacts it. The runtime event carries sessionID/agent/tools/
    // model/system/messages and no run-state payload (verified against the
    // running binary and dcp's use of the same hook), so state comes from the
    // setup-seeded registry. Injection mirrors upstream OMO's compaction
    // marker: a synthetic user text part with
    // metadata.compaction_continue === true. Unknown or continuation-less
    // sessions clear their registry entry and nudge guard (run state done).
    await ctx.session.hook(
      'compaction',
      timed(
        'compaction',
        safe((event) => {
          const sid = asString(event.sessionID);
          const state = sid !== '' ? (runStates.get(sid) ?? null) : null;
          const cont = state?.continuation ?? null;
          if (state === null || cont === null) {
            if (sid !== '') {
              runStates.delete(sid);
              nudged.delete(sid);
            }
            return undefined;
          }
          injectContinuationMessage(event, sid, asString(cont.summary));
          nudged.delete(sid); // fresh idle streak after compaction
          return undefined;
        }),
      ),
    );

    // P2: durable continuation — publish the setup-loaded continuation as a
    // session instruction entry. Only the first continuation (the active
    // work) is published; the per-session registry is seeded with all of
    // them for the idle nudge below.
    /** @type {{ sessionID: string, key: string, value: string } | null} */
    let publishedEntry = null;
    try {
      const setupStates = readSetupRunStates();
      for (const state of setupStates) {
        if (state.continuation !== null) runStates.set(state.continuation.sessionID, state);
      }
      const put = ctx.session.instructions?.entry?.put;
      if (typeof put === 'function' && setupStates.length > 0) {
        const entry = buildContinuationEntry(setupStates[0]);
        if (entry !== null) {
          await put({ sessionID: entry.sessionID, key: entry.key, value: entry.value });
          publishedEntry = entry;
        }
      }
    } catch (err) {
      console.error('[opencode-conductor] continuation publish failed (non-fatal):', err);
    }

    // P3: idle nudge — at most one synthetic nudge per idle streak for a
    // session with unfinished work. Its own try/catch loop: never throws.
    // The per-event handler is timed like every other hook when
    // OPENCODE_CONDUCTOR_TIMING=1 (identity pass-through otherwise).
    const onSessionIdle = timed('event:session.idle', async (/** @type {unknown} */ ev) => {
      const sid = extractSessionID(ev);
      if (sid === '') return;
      const state = runStates.get(sid) ?? null;
      if (shouldNudge(state, nudged.has(sid))) {
        const send = ctx.session.synthetic;
        if (typeof send === 'function') {
          const summary = asString(state?.continuation?.summary);
          await send({
            sessionID: sid,
            text: buildNudgeText(sid, summary !== '' ? summary : 'run pending'),
          });
        }
        nudged.add(sid);
      } else if (state === null || state.continuation === null) {
        nudged.delete(sid); // run state cleared for this session
      }
    });
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: ['session.idle'],
          signal: controller.signal,
        })) {
          try {
            await onSessionIdle(ev);
          } catch (err) {
            console.error('[opencode-conductor] idle nudge failed (non-fatal):', err);
          }
        }
      } catch {
        // Aborted on cleanup, or the event type is unsupported — non-fatal.
      }
    })();

    // All-events sink: resets the nudge guard when a session shows non-idle
    // activity (and doubles as the diagnostics sink). Per-event handling is
    // timed like every other hook when OPENCODE_CONDUCTOR_TIMING=1.
    const onAnyEvent = timed('event:sink', async (/** @type {unknown} */ ev) => {
      if (eventType(ev) === 'session.idle') return;
      const sid = extractSessionID(ev);
      if (sid !== '') nudged.delete(sid);
    });
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
          try {
            await onAnyEvent(ev);
          } catch {
            // Non-fatal.
          }
        }
      } catch {
        // Aborted on cleanup.
      }
    })();

    logTiming('setup', setupStartedAt);
    return () => {
      controller.abort();
      // Best-effort hygiene: remove the instruction entry we published.
      if (publishedEntry !== null) {
        try {
          const remove = ctx.session.instructions?.entry?.remove;
          if (typeof remove === 'function') {
            void remove({ sessionID: publishedEntry.sessionID, key: publishedEntry.key }).catch(
              () => undefined,
            );
          }
        } catch {
          // Non-fatal.
        }
      }
    };
  },
};
