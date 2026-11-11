// @ts-check
// CONTRACT (f): compaction-context injection point exists.
// P2 runtime shape: the compaction event carries sessionID/agent/tools/model/
// system/messages and NO run-state payload — the hook must re-inject tracked
// continuations from its own registry as synthetic parts carrying the
// upstream OMO compaction marker (metadata.compaction_continue === true).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const IMPL = '../../src/plugin.js';
const ALLOWED_HOOKS = new Set([
  'tool.execute.before',
  'tool.execute.after',
  'event',
  'experimental.session.compacting',
]);

describe('opencode-conductor compaction injection (f)', () => {
  it('exposes experimental.session.compacting handler', async () => {
    const mod = await import(IMPL);
    const hooks = mod.getHookNames();
    assert.ok(
      hooks.includes('experimental.session.compacting'),
      'missing compaction hook',
    );
  });

  it('uses only documented V2 hooks', async () => {
    const mod = await import(IMPL);
    for (const h of mod.getHookNames()) {
      assert.ok(ALLOWED_HOOKS.has(h), `undocumented hook: ${h}`);
    }
  });
});

describe('injectContinuationMessage (P2 runtime shape)', () => {
  it('appends a synthetic user part carrying the compaction_continue marker', async () => {
    const { injectContinuationMessage } = await import(IMPL);
    const event = { sessionID: 'ses_1', messages: [{ info: { id: 'm1' }, parts: [] }] };
    const ok = injectContinuationMessage(event, 'ses_1', 'resume ses_1 — deploy pending');
    assert.equal(ok, true);
    assert.equal(event.messages.length, 2);
    const msg = event.messages[1];
    assert.equal(msg.info.sessionID, 'ses_1');
    assert.equal(msg.info.role, 'user');
    const part = msg.parts[0];
    assert.equal(part.type, 'text');
    assert.equal(part.synthetic, true);
    assert.equal(part.metadata.compaction_continue, true, 'upstream OMO marker required');
    assert.match(part.text, /resume ses_1/);
  });

  it('synthesizes text when the summary is empty', async () => {
    const { injectContinuationMessage } = await import(IMPL);
    const event = { sessionID: 'ses_2', messages: [] };
    assert.equal(injectContinuationMessage(event, 'ses_2', ''), true);
    assert.match(event.messages[0].parts[0].text, /ses_2/);
  });

  it('is inert when the event has no message array', async () => {
    const { injectContinuationMessage } = await import(IMPL);
    assert.equal(injectContinuationMessage({ sessionID: 'ses_3' }, 'ses_3', 'x'), false);
    assert.equal(injectContinuationMessage({ messages: 'nope' }, 'ses_3', 'x'), false);
  });
});

describe('compaction hook wiring (P2 registry re-injection)', () => {
  /** Minimal V2 ctx: hooks captured, event channels end immediately. */
  async function makeHookCtx() {
    const mod = await import(IMPL);
    const sessionHooks = [];
    const puts = [];
    const ended = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ value: undefined, done: true }),
      }),
    };
    const ctx = {
      tool: { hook: async () => undefined },
      session: {
        hook: async (name, fn) => sessionHooks.push({ name, fn }),
        synthetic: async () => undefined,
        instructions: { entry: { put: async (i) => puts.push(i), remove: async () => undefined } },
      },
      event: { subscribe: async () => ended },
    };
    const cleanup = await mod.default.setup(ctx);
    const compaction = sessionHooks.find((x) => x.name === 'compaction');
    assert.ok(compaction, 'compaction hook not registered');
    return { mod, compaction, puts, cleanup };
  }

  it('re-injects a tracked session continuation from the registry', async () => {
    const { mod, compaction, cleanup } = await makeHookCtx();
    mod.seedRunState('ses_wire', {
      shimmed: false,
      runs: [{ id: 'r1', status: 'running' }],
      continuation: { sessionID: 'ses_wire', summary: 'work pending' },
    });
    const event = { sessionID: 'ses_wire', messages: [] };
    await compaction.fn(event);
    assert.equal(event.messages.length, 1, 'continuation message must be injected');
    assert.equal(event.messages[0].parts[0].metadata.compaction_continue, true);
    mod.seedRunState('ses_wire', null);
    cleanup();
  });

  it('skips untracked sessions without throwing', async () => {
    const { compaction, cleanup } = await makeHookCtx();
    const event = { sessionID: 'ses_untracked', messages: [] };
    await compaction.fn(event);
    assert.equal(event.messages.length, 0);
    cleanup();
  });

  it('is inert for events without a message array', async () => {
    const { mod, compaction, cleanup } = await makeHookCtx();
    mod.seedRunState('ses_nomsg', {
      shimmed: false,
      runs: [],
      continuation: { sessionID: 'ses_nomsg', summary: 'pending' },
    });
    await compaction.fn({ sessionID: 'ses_nomsg' });
    mod.seedRunState('ses_nomsg', null);
    cleanup();
  });
});
