# opencode-conductor

Minimal self-owned [OpenCode V2](https://opencode.ai/v2/docs) orchestration plugin. Successor-in-spirit to the V1-only `oh-my-openagent` workflow it replaces — background delegation and continuation resume — without OMO's V1 hook surface, which has no V2 equivalent.

## Status

Staged for OpenCode 2.x release day. V1 binary (1.18.x) cannot load this config or plugin.

## Scope

- Read-only permission denials (`src/permissions.js`)
- Background delegation shapes (`background: true`, `sessionID` continuation)
- Boulder/run-continuation migrate-or-shim (`src/boulder.js`, `state/` — machine-local, never committed)
- Push/merge approval guard (`src/approval.js`)
- Compaction-context injection via `experimental.session.compacting`

## Non-goals

V1 hooks with no V2 equivalent are intentionally absent: `chat.params`, `chat.message`, `messages-transform`, `system-transform`. Agent/model routing lives in `opencode.json`, not here.

## Runtime API notes

Verified against the running OpenCode binary (commit `1bc4da8`) — the npm `@opencode-ai/plugin` `.d.ts` files are stale/incomplete and are **not** a reliable contract; check the binary or this file before calling any runtime API.

- `ctx.session.instructions.entry.put/remove/list` are **live** runtime APIs: the binary re-exposes `experimental.session.instructions.entry` at `ctx.session.instructions.entry`. Call shape: `{sessionID, key, value}`, HTTP-backed.
- The runtime compaction event (`ctx.session.hook("compaction")`) carries `sessionID`/`agent`/`tools`/`model`/`system`/`messages` and **no `runState` payload**. Conductor re-injects tracked continuations from its registry as synthetic user parts carrying `metadata.compaction_continue === true` (upstream OMO marker).
- Upstream alignment (oh-my-openagent through v5.1.106): upstream's OpenCode v2 entry (PR #10439, merged 2026-10-18) is a **load-only stub** — `Plugin.define({ id, setup })` from `@opencode/plugin@2.0.32` spread onto its V1 exports, with agents/tools/hooks inactive on v2 and a toast pointing to OmO Native; the only later upstream commit in that path is a formatting chore, and the parity slices remain open. Conductor deliberately diverges: v2-only, plain-object `{ id, setup }` (upstream's `Plugin.define` is an identity function, so this is the same host contract) with functional hooks. The shape is pinned by `__tests__/v2-export-shape.test.mjs` — do not add V1 `server`/`tui` keys or switch to the stub without a deliberate decision. Cherry-picked from upstream since the fork: the #4744 guard (a `completed` boulder work never restarts its continuation on idle — `src/nudge.js` + status carried by `src/boulder.js`); upstream's delegate-task empty-output fix does not apply (Conductor builds delegation shapes only, it does not format task results). Watch: upstream v2 slices #9415 (tools/hooks subsystem) and #9016 (dual-host single export) are still open — revisit hook coverage when they merge; open upstream v2 bugs #10585/#10615/#10617/#10624 are lessons already embodied here (host decides compaction, wake path independent of any todo enforcer, evidence ring stays append-only, nudge guard resets on non-idle activity).

## Test

```bash
node --test __tests__/
```

88 tests, 14 suites. Fixtures are sanitized (secret-scan asserted).
