// @ts-check
// CONTRACT (P3): idle-nudge decision logic (pure functions).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldNudge, extractSessionID, buildNudgeText } from '../src/nudge.js';

/** A loaded run state with unfinished work (persisted-artifact shape). */
const UNFINISHED = {
  shimmed: false,
  runs: [{ id: 'r1', status: 'running' }],
  continuation: { sessionID: 'ses_1', summary: 's' },
};

describe('opencode-conductor idle nudge decisions (P3)', () => {
  it('nudges when unfinished work exists and no nudge was sent', () => {
    assert.equal(shouldNudge(UNFINISHED, false), true);
  });

  it('never nudges twice in one idle streak', () => {
    assert.equal(shouldNudge(UNFINISHED, true), false);
  });

  it('skips shimmed, missing, or continuation-less states', () => {
    assert.equal(shouldNudge(null, false), false);
    assert.equal(shouldNudge(undefined, false), false);
    assert.equal(shouldNudge({ shimmed: true, runs: [], continuation: null }, false), false);
    assert.equal(shouldNudge({ shimmed: false, runs: [], continuation: null }, false), false);
  });

  it('skips when every run is terminal', () => {
    assert.equal(
      shouldNudge(
        {
          shimmed: false,
          runs: [
            { id: 'r1', status: 'completed' },
            { id: 'r2', status: 'FAILED' },
          ],
          continuation: { sessionID: 'ses_1', summary: 's' },
        },
        false,
      ),
      false,
    );
  });

  it('treats a continuation without run details as unfinished', () => {
    assert.equal(
      shouldNudge({ shimmed: false, runs: [], continuation: { sessionID: 'ses_1', summary: 's' } }, false),
      true,
    );
  });

  it('extracts session ids defensively from many payload shapes', () => {
    assert.equal(extractSessionID({ sessionID: 'ses_top' }), 'ses_top');
    assert.equal(extractSessionID({ properties: { sessionID: 'ses_prop' } }), 'ses_prop');
    assert.equal(extractSessionID({ session: { id: 'ses_obj' } }), 'ses_obj');
    assert.equal(extractSessionID({ session: { sessionID: 'ses_obj2' } }), 'ses_obj2');
    assert.equal(extractSessionID({ type: 'session.idle' }), '');
    assert.equal(extractSessionID('garbage'), '');
    assert.equal(extractSessionID(null), '');
    assert.equal(extractSessionID(42), '');
  });

  it('prefers top-level ids over nested ones', () => {
    assert.equal(extractSessionID({ sessionID: 'a', properties: { sessionID: 'b' } }), 'a');
    assert.equal(
      extractSessionID({ properties: { sessionID: 'b' }, session: { id: 'c' } }),
      'b',
    );
  });

  it('builds a nudge text naming the session and the work', () => {
    const text = buildNudgeText('ses_9', 'finish the port');
    assert.match(text, /ses_9/);
    assert.match(text, /finish the port/);
  });
});
