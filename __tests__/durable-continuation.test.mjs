// @ts-check
// CONTRACT (P2): pure helpers for the durable continuation entry.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContinuationEntry,
  runStatesFromSetupDoc,
  CONTINUATION_ENTRY_KEY,
} from '../src/boulder.js';

describe('opencode-conductor durable continuation (P2)', () => {
  it('maps a loaded run state to an instruction entry', () => {
    const entry = buildContinuationEntry({
      shimmed: false,
      runs: [{ id: 'r1', status: 'running' }],
      continuation: { sessionID: 'ses_1', summary: 'resume ses_1' },
    });
    assert.ok(entry);
    assert.equal(entry.key, CONTINUATION_ENTRY_KEY);
    assert.equal(entry.sessionID, 'ses_1');
    assert.equal(entry.value, 'resume ses_1');
  });

  it('returns null for shimmed states or missing continuations', () => {
    assert.equal(buildContinuationEntry({ shimmed: true, runs: [], continuation: null }), null);
    assert.equal(buildContinuationEntry({ shimmed: false, runs: [], continuation: null }), null);
    assert.equal(buildContinuationEntry(null), null);
    assert.equal(buildContinuationEntry('garbage'), null);
  });

  it('synthesizes a value when the continuation lacks a summary', () => {
    const entry = buildContinuationEntry({
      shimmed: false,
      runs: [],
      continuation: { sessionID: 'ses_2', summary: '' },
    });
    assert.ok(entry);
    assert.equal(entry.key, CONTINUATION_ENTRY_KEY);
    assert.match(entry.value, /ses_2/);
  });

  it('normalizes the persisted setup doc into per-session run states', () => {
    const states = runStatesFromSetupDoc({
      boulder: {
        shimmed: false,
        runs: [{ id: 'w1', status: 'running' }],
        continuation: { sessionID: 'ses_b', summary: 'boulder work' },
      },
      runs: [
        { file: 'a.json', shimmed: false, continuation: { sessionID: 'ses_a', summary: 'run a' } },
        { file: 'bad.json', shimmed: true, continuation: null },
      ],
    });
    assert.equal(states.length, 2);
    assert.equal(states[0].continuation?.sessionID, 'ses_b');
    assert.equal(states[1].continuation?.sessionID, 'ses_a');
  });

  it('falls back to loadRunState for a raw legacy state doc', () => {
    const states = runStatesFromSetupDoc({
      kind: 'valid',
      runs: [{ id: 'r1', status: 'running' }],
      continuation: { sessionID: 'ses_x', summary: 'legacy' },
    });
    assert.equal(states.length, 1);
    assert.equal(states[0].continuation?.sessionID, 'ses_x');
  });

  it('returns [] for garbage, empty, or continuation-less docs', () => {
    assert.deepEqual(runStatesFromSetupDoc(undefined), []);
    assert.deepEqual(runStatesFromSetupDoc('nonsense'), []);
    assert.deepEqual(runStatesFromSetupDoc({}), []);
    assert.deepEqual(
      runStatesFromSetupDoc({ boulder: { shimmed: true, runs: [], continuation: null } }),
      [],
    );
  });
});
