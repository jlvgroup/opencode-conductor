// @ts-check
// CONTRACT (P4): bounded evidence ring (pure helpers + live buffer).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  pushEvidence,
  evidenceFromToolEvent,
  recordToolEvidence,
  evidenceSnapshot,
  EVIDENCE_CAP,
} from '../src/evidence.js';

describe('opencode-conductor evidence ring (P4)', () => {
  it('caps the log at 50 entries, dropping the oldest', () => {
    /** @type {import('../src/evidence.js').EvidenceEntry[]} */
    let log = [];
    for (let i = 0; i < 60; i++) {
      log = pushEvidence(log, { tool: `t${i}`, status: 'completed', ts: String(i) });
    }
    assert.equal(log.length, EVIDENCE_CAP);
    assert.equal(log[0].tool, 't10');
    assert.equal(log[log.length - 1].tool, 't59');
  });

  it('honours custom caps and ignores invalid caps', () => {
    let log = pushEvidence([], { tool: 'a', status: 'completed', ts: '1' }, 2);
    log = pushEvidence(log, { tool: 'b', status: 'error', ts: '2' }, 2);
    log = pushEvidence(log, { tool: 'c', status: 'completed', ts: '3' }, 2);
    assert.equal(log.length, 2);
    assert.deepEqual(
      log.map((entry) => entry.tool),
      ['b', 'c'],
    );
    const invalid = pushEvidence([], { tool: 'x', status: 'completed', ts: '0' }, 0);
    assert.equal(invalid.length, 1, 'invalid cap must fall back to the default cap');
  });

  it('maps tool events to entries and defaults the status', () => {
    const e1 = evidenceFromToolEvent({ tool: 'bash', status: 'error' });
    assert.ok(e1);
    assert.equal(e1.tool, 'bash');
    assert.equal(e1.status, 'error');
    assert.ok(!Number.isNaN(Date.parse(e1.ts)), 'ts must be an ISO timestamp');
    const e2 = evidenceFromToolEvent({ tool: 'bash' });
    assert.ok(e2);
    assert.equal(e2.status, 'unknown');
    assert.equal(evidenceFromToolEvent({ status: 'completed' }), null);
  });

  it('records into the live buffer without ever throwing', () => {
    const before = evidenceSnapshot().length;
    recordToolEvidence({ tool: 'read', status: 'completed' });
    recordToolEvidence({ tool: 'bash', status: 'error' });
    recordToolEvidence('garbage');
    recordToolEvidence(null);
    const snap = evidenceSnapshot();
    assert.equal(snap.length, before + 2);
    assert.equal(snap[snap.length - 2].tool, 'read');
    assert.equal(snap[snap.length - 1].tool, 'bash');
    assert.equal(snap[snap.length - 1].status, 'error');
  });

  it('returns snapshots that do not alias the live buffer', () => {
    const snap = evidenceSnapshot();
    const before = snap.length;
    recordToolEvidence({ tool: 'probe', status: 'completed' });
    assert.equal(snap.length, before, 'snapshot must be a copy');
  });
});
