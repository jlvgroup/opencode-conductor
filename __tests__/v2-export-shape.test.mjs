// @ts-check
// Export-shape contract for the OpenCode v2 host, mirroring upstream
// oh-my-openagent PR #10439 ("load on OpenCode 2"): the host rejects a
// plugin whose default export lacks an `id` plus a `setup` function
// (`PluginModule.LoadError: Plugin must export a default definition with
// an id and an effect or setup function`).
//
// Upstream's v2 entry is a load-only stub (agents/tools/hooks inactive,
// TUI toast pointing to OmO Native) and spreads `setup` onto its V1
// `{ id, server }` / `{ id, tui }` exports for dual-host support.
// Conductor is v2-only and deliberately functional: a plain-object
// `{ id, setup }` definition (upstream's `Plugin.define` from
// `@opencode/plugin` is an identity function, so the plain object is the
// same contract) whose setup registers real hooks. These tests pin that
// shape so a future edit cannot silently break host loading.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../src/plugin.js';
import entrypoint from '../index.js';

/** Minimal fake v2 ctx: registration sinks + an immediately-ending event stream. */
function makeCtx() {
  const toolHooks = [];
  const sessionHooks = [];
  const ctx = {
    tool: {
      hook: async (name) => {
        toolHooks.push(name);
      },
    },
    session: {
      hook: async (name) => {
        sessionHooks.push(name);
      },
      instructions: {
        entry: {
          put: async () => undefined,
          remove: async () => undefined,
        },
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: async function* () {
          // Ends immediately: setup loops drain and exit.
        },
      }),
    },
  };
  return { ctx, toolHooks, sessionHooks };
}

describe('opencode-conductor v2 export shape (upstream #10439 contract)', () => {
  it('default export carries a string id and a setup function', () => {
    assert.equal(typeof plugin.id, 'string');
    assert.ok(plugin.id.length > 0);
    assert.equal(plugin.id, 'opencode-conductor');
    assert.equal(typeof plugin.setup, 'function');
  });

  it('directory entrypoint (index.js) re-exports the same definition object', () => {
    assert.equal(entrypoint, plugin);
  });

  it('is v2-only: no V1 server/tui keys on the definition', () => {
    assert.equal('server' in plugin, false);
    assert.equal('tui' in plugin, false);
  });

  it('setup runs against a minimal ctx and returns a cleanup function', async () => {
    const h = makeCtx();
    const cleanup = await plugin.setup(h.ctx);
    assert.equal(typeof cleanup, 'function');
    assert.deepEqual(h.toolHooks.sort(), ['execute.after', 'execute.before']);
    assert.ok(h.sessionHooks.includes('compaction'));
    cleanup();
  });
});
