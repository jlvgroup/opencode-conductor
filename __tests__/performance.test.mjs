// @ts-check
// PERFORMANCE contract (h): justify opencode-conductor overhead with numbers.
// Measures delegation, boulder migration, compaction injection, and
// the opt-in per-hook timing instrumentation (OPENCODE_CONDUCTOR_TIMING=1).
// Thresholds are generous (correctness + order-of-magnitude proof, not tuning).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { buildDelegationRequest } from '../src/delegation.js';
import { migrateDocuments } from '../src/boulder.js';
import plugin, { getHookNames, hooks, timed } from '../src/plugin.js';

/** @param {number} ms */
function fmt(ms) {
  return `${ms.toFixed(2)}ms`;
}

test('perf: delegation request build is negligible', () => {
  const N = 10_000;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    buildDelegationRequest({ agent: 'oracle', task: `task-${i}` });
  }
  const total = performance.now() - t0;
  console.log(`  delegation: ${N} builds in ${fmt(total)} (${fmt(total / N)}/op)`);
  assert.ok(total < 1000, `delegation too slow: ${fmt(total)}`);
});

test('perf: boulder migration handles the full Mac corpus', () => {
  const dir = new URL('../../../.omo/run-continuation/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  const raws = files.map(
    /** @param {string} f */
    (f) => ({ name: f, raw: readFileSync(new URL(f, dir), 'utf8') })
  );
  const boulderRaw = readFileSync(
    new URL('../../../.omo/boulder.json', import.meta.url),
    'utf8',
  );
  const t0 = performance.now();
  const result = migrateDocuments([{ name: 'boulder.json', raw: boulderRaw }, ...raws]);
  const total = performance.now() - t0;
  const migrated = result.report.filter((r) => r.status === 'migrated').length;
  console.log(
    `  boulder: ${raws.length + 1} docs (${migrated} migrated) in ${fmt(total)} (${fmt(total / (raws.length + 1))}/doc)`,
  );
  assert.ok(migrated > 0, 'expected migrated entries');
  assert.ok(total < 2000, `migration too slow: ${fmt(total)}`);
});

test('perf: compaction hook injects continuation inline', async () => {
  const hook =
    hooks[/** @type {keyof typeof hooks} */ ('experimental.session.compacting')];
  assert.equal(typeof hook, 'function');
  assert.deepEqual(getHookNames().sort(), [
    'event',
    'experimental.session.compacting',
    'tool.execute.after',
    'tool.execute.before',
  ]);
  const t0 = performance.now();
  const out = await hook({ runState: { kind: 'missing' } });
  const total = performance.now() - t0;
  console.log(`  compaction (shimmed input): ${fmt(total)} -> ${JSON.stringify(out)}`);
  assert.equal(out, undefined);
  assert.ok(total < 100, `compaction hook too slow: ${fmt(total)}`);
});

test('perf: opt-in hook timing reports a duration and is silent when disabled', async () => {
  /** @type {string[]} */
  const stderr = [];
  const originalError = console.error;
  console.error = (...args) => {
    stderr.push(args.map(String).join(' '));
  };
  const hadFlag = 'OPENCODE_CONDUCTOR_TIMING' in process.env;
  const prevFlag = process.env.OPENCODE_CONDUCTOR_TIMING;
  try {
    // Enabled: exactly one stderr line per call, carrying the hook's own name.
    process.env.OPENCODE_CONDUCTOR_TIMING = '1';
    const enabled = timed('test:timing', async () => 42);
    assert.equal(await enabled({}), 42);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /^\[opencode-conductor\] hook test:timing \d+(\.\d+)?ms$/);

    // Errors still propagate through the wrapper (try/finally, not catch) —
    // the permission-deny rethrow contract is untouched, and the timing line
    // is still emitted for the failing call.
    const throwing = timed('test:throw', async () => {
      throw new Error('boom');
    });
    await assert.rejects(throwing({}), /boom/);
    assert.equal(stderr.length, 2);
    assert.match(stderr[1], /^\[opencode-conductor\] hook test:throw \d+(\.\d+)?ms$/);

    // Disabled: timed() returns the hook untouched — same function reference,
    // no wrapper allocation, and no output beyond what already happened.
    delete process.env.OPENCODE_CONDUCTOR_TIMING;
    const plain = async () => 7;
    assert.equal(timed('test:timing', plain), plain);
    assert.equal(await plain({}), 7);
    assert.equal(stderr.length, 2);
  } finally {
    if (hadFlag) process.env.OPENCODE_CONDUCTOR_TIMING = prevFlag;
    else delete process.env.OPENCODE_CONDUCTOR_TIMING;
    console.error = originalError;
  }
});
