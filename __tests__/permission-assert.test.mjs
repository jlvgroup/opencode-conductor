// @ts-check
// CONTRACT (g1): buildPermissionAssert maps tool events to assert payloads.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPermissionAssert } from '../src/approval.js';

describe('opencode-conductor permission assert payload (g1)', () => {
  it('returns null when the event lacks sessionID', () => {
    assert.equal(
      buildPermissionAssert({ tool: 'bash', input: { command: 'git push' } }, 'git-push'),
      null,
    );
  });

  it('builds a payload with the command string as the resource', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        agent: 'junior',
        input: { command: 'git push origin main' },
      },
      'git-push',
    );
    assert.ok(payload);
    assert.equal(payload.sessionID, 'ses_1');
    assert.equal(payload.agent, 'junior');
    assert.equal(payload.action, 'git-push');
    assert.deepEqual(payload.resources, ['git push origin main']);
    assert.equal(payload.source, undefined);
  });

  it('attaches tool source ids when messageID and id are present', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        messageID: 'msg_9',
        id: 'call_7',
        input: { command: 'gh pr merge 42' },
      },
      'git-merge',
    );
    assert.ok(payload);
    assert.equal(payload.action, 'git-merge');
    assert.deepEqual(payload.source, { type: 'tool', messageID: 'msg_9', id: 'call_7' });
  });

  it('reads ids from a nested context when top-level ones are absent', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        context: { agent: 'junior', messageID: 'msg_2', id: 'call_2' },
        input: { command: 'git push' },
      },
      'git-push',
    );
    assert.ok(payload);
    assert.equal(payload.agent, 'junior');
    assert.deepEqual(payload.source, { type: 'tool', messageID: 'msg_2', id: 'call_2' });
  });

  it('omits source when only one of messageID/id is present', () => {
    const payload = buildPermissionAssert(
      { tool: 'bash', sessionID: 'ses_1', messageID: 'msg_9', input: { command: 'git push' } },
      'git-push',
    );
    assert.ok(payload);
    assert.equal(payload.source, undefined);
  });

  it('falls back to serialized input when no command string is available', () => {
    const payload = buildPermissionAssert(
      { tool: 'bash', sessionID: 'ses_1', input: { cmd: 'git push' } },
      'git-push',
    );
    assert.ok(payload);
    assert.equal(payload.resources[0], JSON.stringify({ cmd: 'git push' }));
  });

  it('never throws on garbage input', () => {
    assert.equal(buildPermissionAssert('garbage', 'git-push'), null);
    assert.equal(buildPermissionAssert(null, 'git-push'), null);
  });

  it('extracts the git push segment from a multi-line script', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        input: { command: 'cd ~/repo\nnpm run build\ngit push origin feat/x' },
      },
      'git-push',
    );
    assert.ok(payload);
    assert.deepEqual(payload.resources, ['git push origin feat/x']);
  });

  it('extracts the git push segment across && and ; separators', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        input: { command: 'cd ~/repo && git pull --rebase; git push' },
      },
      'git-push',
    );
    assert.ok(payload);
    assert.deepEqual(payload.resources, ['git push']);
  });

  it('extracts the glab merge segment for the git-merge action', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        input: { command: 'cd ~/repo\nglab mr merge 12' },
      },
      'git-merge',
    );
    assert.ok(payload);
    assert.deepEqual(payload.resources, ['glab mr merge 12']);
  });

  it('keeps the full script when no segment matches', () => {
    const payload = buildPermissionAssert(
      {
        tool: 'bash',
        sessionID: 'ses_1',
        input: { command: 'cd ~/repo\necho hello' },
      },
      'git-push',
    );
    assert.ok(payload);
    assert.deepEqual(payload.resources, ['cd ~/repo\necho hello']);
  });
});
