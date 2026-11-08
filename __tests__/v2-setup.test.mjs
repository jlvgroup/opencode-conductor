// @ts-check
// Integration: V2 setup wiring for the P1-P4 feature ports against a fake
// ctx. Verifies hook registration, permission routing, durable continuation,
// idle-nudge streak semantics, evidence recording, and the cleanup function.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import plugin from '../src/plugin.js';
import { evidenceSnapshot } from '../src/evidence.js';

/** @typedef {Parameters<typeof plugin.setup>[0]} Ctx */
/** @typedef {{ name: string, fn: (input: Record<string, unknown>) => Promise<unknown> }} CapturedHook */

/**
 * Push-to-async-iterable channel for faking ctx.event.subscribe.
 * @returns {{ push: (v: unknown) => void, end: () => void, iterable: AsyncIterable<unknown> }}
 */
function makeChannel() {
  /** @type {unknown[]} */
  const queue = [];
  /** @type {Array<(result: IteratorResult<unknown>) => void>} */
  const waiters = [];
  let ended = false;
  const settle = () => {
    while (waiters.length > 0 && (queue.length > 0 || ended)) {
      const resolve = waiters.shift();
      if (resolve === undefined) break;
      if (queue.length > 0) resolve({ value: queue.shift(), done: false });
      else resolve({ value: undefined, done: true });
    }
  };
  return {
    push: (value) => {
      queue.push(value);
      settle();
    },
    end: () => {
      ended = true;
      settle();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            waiters.push(resolve);
          });
        },
      }),
    },
  };
}

/**
 * Fake V2 ctx capturing registrations and API calls.
 * @param {{ permission?: boolean, assertRejects?: boolean }} [opts]
 */
function makeCtx(opts = {}) {
  /** @type {CapturedHook[]} */
  const toolHooks = [];
  /** @type {CapturedHook[]} */
  const sessionHooks = [];
  /** @type {Array<{ sessionID: string, text: string }>} */
  const synthetics = [];
  /** @type {Array<{ sessionID: string, key: string, value: string }>} */
  const puts = [];
  /** @type {Array<{ sessionID: string, key: string }>} */
  const removes = [];
  /** @type {Array<Record<string, unknown>>} */
  const asserts = [];
  const idle = makeChannel();
  const all = makeChannel();
  /** @type {Ctx} */
  const ctx = {
    tool: {
      hook: async (name, fn) => {
        toolHooks.push({
          name,
          fn: /** @type {(input: Record<string, unknown>) => Promise<unknown>} */ (fn),
        });
      },
    },
    session: {
      hook: async (name, fn) => {
        sessionHooks.push({
          name,
          fn: /** @type {(input: Record<string, unknown>) => Promise<unknown>} */ (fn),
        });
      },
      synthetic: async (input) => {
        synthetics.push(input);
      },
      instructions: {
        entry: {
          put: async (input) => {
            puts.push(input);
          },
          remove: async (input) => {
            removes.push(input);
          },
        },
      },
    },
    event: {
      subscribe: (subscribeOpts) =>
        subscribeOpts &&
        subscribeOpts.types &&
        subscribeOpts.types.includes('session.idle')
          ? idle.iterable
          : all.iterable,
    },
  };
  if (opts.permission !== false) {
    ctx.permission = {
      assert: async (input) => {
        asserts.push(input);
        if (opts.assertRejects === true) throw new Error('denied by rule');
      },
    };
  }
  return { ctx, toolHooks, sessionHooks, synthetics, puts, removes, asserts, idle, all };
}

/** Let the for-await loops drain queued events. @returns {Promise<void>} */
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** @param {CapturedHook[] } hooks @param {string} name */
function findHook(hooks, name) {
  const hook = hooks.find((h) => h.name === name);
  assert.ok(hook, `${name} hook not registered`);
  return hook;
}

describe('opencode-conductor V2 setup wiring (P1-P4)', () => {
  it('registers the documented hooks and returns a cleanup function', async () => {
    const h = makeCtx();
    const cleanup = await plugin.setup(h.ctx);
    assert.equal(typeof cleanup, 'function');
    assert.deepEqual(
      h.toolHooks.map((x) => x.name).sort(),
      ['execute.after', 'execute.before'],
    );
    assert.ok(h.sessionHooks.some((x) => x.name === 'compaction'));
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: git push routes through permission.assert when available', async () => {
    const h = makeCtx({ permission: true });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    await before.fn({
      tool: 'bash',
      agent: 'junior',
      sessionID: 'ses_1',
      messageID: 'msg_1',
      id: 'call_1',
      input: { command: 'git push origin main' },
    });
    assert.equal(h.asserts.length, 1);
    assert.equal(h.asserts[0].action, 'git-push');
    assert.equal(h.asserts[0].sessionID, 'ses_1');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: gh pr merge routes through permission.assert with git-merge action', async () => {
    const h = makeCtx({ permission: true });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    await before.fn({
      tool: 'bash',
      agent: 'junior',
      sessionID: 'ses_1',
      input: { command: 'gh pr merge 42 --squash' },
    });
    assert.equal(h.asserts.length, 1);
    assert.equal(h.asserts[0].action, 'git-merge');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: approved pushes skip the guard entirely', async () => {
    const h = makeCtx({ permission: true });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    await before.fn({
      tool: 'bash',
      agent: 'junior',
      sessionID: 'ses_1',
      approved: true,
      input: { command: 'git push' },
    });
    assert.equal(h.asserts.length, 0, 'explicit go must not consult permissions');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: a permission rejection propagates as a deny (not swallowed)', async () => {
    const h = makeCtx({ permission: true, assertRejects: true });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    let threw = false;
    try {
      await before.fn({ tool: 'bash', agent: 'junior', sessionID: 'ses_1', input: { command: 'git push' } });
    } catch (err) {
      threw = true;
      assert.match(String(err), /permission denied/);
    }
    assert.ok(threw, 'assert rejection must propagate out of the hook');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: without ctx.permission the legacy deny throw is the fallback', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    // Legacy fallback is logged-and-swallowed by the wrapper (existing behaviour).
    await before.fn({ tool: 'bash', agent: 'junior', sessionID: 'ses_1', input: { command: 'git push' } });
    assert.equal(h.asserts.length, 0);
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P1: read-only agents keep the deny throw and never consult permissions', async () => {
    const h = makeCtx({ permission: true });
    const cleanup = await plugin.setup(h.ctx);
    const before = findHook(h.toolHooks, 'execute.before');
    await before.fn({ tool: 'write', agent: 'oracle', sessionID: 'ses_1', input: { command: 'x' } });
    assert.equal(h.asserts.length, 0, 'read-only deny must not become a permission prompt');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P2: publishes the durable continuation entry when persisted state exists', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const stateFile = fileURLToPath(new URL('../state/migrated-boulder-v2.json', import.meta.url));
    if (existsSync(stateFile)) {
      assert.equal(h.puts.length, 1, 'exactly one entry (the active continuation) is published');
      assert.equal(h.puts[0].key, 'conductor-continuation');
      assert.equal(typeof h.puts[0].value, 'string');
      assert.match(h.puts[0].sessionID, /^ses_/);
      h.idle.end();
      h.all.end();
      cleanup();
      assert.equal(h.removes.length, 1, 'cleanup removes the published entry');
      assert.equal(h.removes[0].key, 'conductor-continuation');
    } else {
      assert.equal(h.puts.length, 0, 'no persisted state -> no publish');
      h.idle.end();
      h.all.end();
      cleanup();
    }
  });

  it('P3: nudges once per idle streak and resets on non-idle activity', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const compaction = findHook(h.sessionHooks, 'compaction');
    await compaction.fn({
      sessionID: 'ses_nudge',
      runState: {
        kind: 'valid',
        runs: [{ id: 'r1', status: 'running' }],
        continuation: { sessionID: 'ses_nudge', summary: 'work pending' },
      },
    });
    h.idle.push({ type: 'session.idle', sessionID: 'ses_nudge' });
    await settle();
    h.idle.push({ type: 'session.idle', sessionID: 'ses_nudge' });
    await settle();
    assert.equal(h.synthetics.length, 1, 'must nudge at most once per idle streak');
    assert.match(h.synthetics[0].text, /ses_nudge/);
    assert.equal(h.synthetics[0].sessionID, 'ses_nudge');
    // Non-idle activity for the session resets the guard...
    h.all.push({ type: 'message.updated', sessionID: 'ses_nudge' });
    await settle();
    // ...and the compaction hook still holds the session's run state.
    h.idle.push({ type: 'session.idle', sessionID: 'ses_nudge' });
    await settle();
    assert.equal(h.synthetics.length, 2, 'guard must reset after non-idle activity');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P3: no nudge when the run state has only terminal runs', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const compaction = findHook(h.sessionHooks, 'compaction');
    await compaction.fn({
      sessionID: 'ses_done',
      runState: {
        kind: 'valid',
        runs: [{ id: 'r1', status: 'completed' }],
        continuation: { sessionID: 'ses_done', summary: 'done work' },
      },
    });
    h.idle.push({ type: 'session.idle', sessionID: 'ses_done' });
    await settle();
    assert.equal(h.synthetics.length, 0, 'terminal work must not nudge');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P3: a cleared run state resets the nudge guard', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const compaction = findHook(h.sessionHooks, 'compaction');
    await compaction.fn({
      sessionID: 'ses_clear',
      runState: {
        kind: 'valid',
        runs: [{ id: 'r1', status: 'running' }],
        continuation: { sessionID: 'ses_clear', summary: 'pending' },
      },
    });
    h.idle.push({ type: 'session.idle', sessionID: 'ses_clear' });
    await settle();
    assert.equal(h.synthetics.length, 1);
    // Shimmed/absent state on the next compaction clears the session entry.
    await compaction.fn({ sessionID: 'ses_clear', runState: { kind: 'missing' } });
    h.idle.push({ type: 'session.idle', sessionID: 'ses_clear' });
    await settle();
    assert.equal(h.synthetics.length, 1, 'cleared run state must not nudge again');
    h.idle.end();
    h.all.end();
    cleanup();
  });

  it('P4: execute.after records evidence into the ring', async () => {
    const h = makeCtx({ permission: false });
    const cleanup = await plugin.setup(h.ctx);
    const after = findHook(h.toolHooks, 'execute.after');
    const before = evidenceSnapshot().length;
    await after.fn({ tool: 'bash', status: 'completed' });
    const snap = evidenceSnapshot();
    assert.equal(snap.length, before + 1);
    assert.equal(snap[snap.length - 1].tool, 'bash');
    assert.equal(snap[snap.length - 1].status, 'completed');
    h.idle.end();
    h.all.end();
    cleanup();
  });
});
