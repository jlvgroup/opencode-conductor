// @ts-check
// CONTRACT (P4): bounded in-memory evidence ring for tool executions.
// Pure helpers plus a module-scoped live buffer; nothing here ever throws.
// No persistent write path exists for the run-state file
// (state/migrated-boulder-v2.json is a read-only migration artifact), so
// evidence is kept in memory only.

/** Maximum number of retained evidence entries (ring cap). */
export const EVIDENCE_CAP = 50;

/** @typedef {{ tool: string, status: string, ts: string }} EvidenceEntry */

/**
 * Pure: append an entry to a bounded evidence log (newest last, oldest
 * dropped once the cap is exceeded). Invalid caps fall back to EVIDENCE_CAP.
 * @param {EvidenceEntry[]} log
 * @param {EvidenceEntry} entry
 * @param {number} [cap]
 * @returns {EvidenceEntry[]}
 */
export function pushEvidence(log, entry, cap = EVIDENCE_CAP) {
  const size = Number.isInteger(cap) && cap > 0 ? cap : EVIDENCE_CAP;
  return [...log, entry].slice(-size);
}

/**
 * Pure: map a tool.execute.after event to an evidence entry, or null when
 * the event carries no tool name. Missing status defaults to 'unknown'.
 * @param {Record<string, unknown>} input
 * @returns {EvidenceEntry | null}
 */
export function evidenceFromToolEvent(input) {
  const tool = typeof input.tool === 'string' ? input.tool : '';
  if (tool.length === 0) return null;
  const status =
    typeof input.status === 'string' && input.status.length > 0 ? input.status : 'unknown';
  return { tool, status, ts: new Date().toISOString() };
}

/** Live in-memory buffer (module-scoped). @type {EvidenceEntry[]} */
let buffer = [];

/**
 * Record one tool execution from a tool.execute.after event of any shape.
 * Never throws.
 * @param {unknown} input
 */
export function recordToolEvidence(input) {
  try {
    if (input === null || typeof input !== 'object') return;
    const entry = evidenceFromToolEvent(/** @type {Record<string, unknown>} */ (input));
    if (entry !== null) buffer = pushEvidence(buffer, entry);
  } catch {
    // Non-fatal by contract.
  }
}

/**
 * Snapshot of the most recent evidence entries (newest last).
 * @returns {EvidenceEntry[]}
 */
export function evidenceSnapshot() {
  return [...buffer];
}
