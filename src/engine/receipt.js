// Receipts: canonical JSON + SHA-256.
// A receipt pins the audit result to a hash of the exact issue content that
// was audited. If that content changes, the receipt becomes "stale".

import { audit, ENGINE_VERSION } from './audit.js';
import { createHash } from 'node:crypto';

export const RECEIPT_SCHEMA = 'receipts-for-jira/receipt/v1';

/** Canonical JSON: object keys sorted, no whitespace, undefined dropped. */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map((v) => (v === undefined ? 'null' : canonicalize(v))).join(',') + ']';
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Hash of the audited content. The issue's own status, timestamps and
 * comments written by this app are excluded, so moving the issue to Done or
 * posting the app's own comment does not invalidate the receipt.
 */
export function inputHash(snapshot) {
  const s = snapshot || {};
  const material = {
    key: s.key || null,
    description: s.description || null,
    comments: (s.comments || []).filter((c) => !c.fromApp).map((c) => ({ id: String(c.id), body: c.body || null })),
    attachments: (s.attachments || []).map((a) => ({ id: String(a.id), filename: a.filename })),
    remoteLinks: (s.remoteLinks || []).map((r) => ({ id: String(r.id), url: r.url, title: r.title || '', ...(r.summary ? { summary: r.summary } : {}) })),
    issueLinks: (s.issueLinks || []).map((l) => ({ key: l.key, relation: l.relation || '', statusCategory: l.statusCategory || '' })),
    subtasks: (s.subtasks || []).map((t) => ({ key: t.key, statusCategory: t.statusCategory || '' })),
  };
  // Order-independent for collections that Jira may return in any order.
  for (const k of ['attachments', 'remoteLinks', 'issueLinks', 'subtasks']) {
    material[k].sort((a, b) => canonicalize(a).localeCompare(canonicalize(b)));
  }
  return sha256(canonicalize(material));
}

/**
 * Build a receipt from an audit result.
 * @param {object} result audit() output
 * @param {object} snapshot the snapshot that was audited
 * @param {object} meta { generatedAt (ISO string), generatedBy ('user' or 'app', never an account id), via, prevHash }
 */
export function buildReceipt(result, snapshot, meta = {}) {
  const body = {
    schema: RECEIPT_SCHEMA,
    issueKey: result.issueKey,
    verdict: result.verdict,
    summary: result.summary,
    engineVersion: result.engineVersion,
    inputHash: inputHash(snapshot),
    // Include unmatched sources too. An existing comment naming AC2 must
    // not silently cover an AC2 that did not exist at the last review.
    revision: result.revision,
    origins: result.origins,
    sourceKeys: [
      ...(snapshot.comments || []).filter(c => !c.fromApp).map(c => 'comment ' + c.id),
      ...(snapshot.attachments || []).map(a => 'attachment ' + a.id),
      ...(snapshot.remoteLinks || []).map(r => 'remote-link ' + r.id),
    ].sort(),
    criteria: result.criteria.map((c) => ({
      id: c.id,
      ...(c.itemId ? { itemId: c.itemId } : {}),
      since: c.since,
      text: c.text,
      status: c.status,
      evidence: c.evidence.map((e) => ({
        kind: e.kind, ref: e.ref, source: e.source, ...(e.sourceId ? { sourceId: e.sourceId } : {}), ...(e.carried ? { carried: true } : {}),
      })),
    })),
    blockers: result.findings.filter((f) => f.severity === 'blocker').map((f) => f.message),
    generatedAt: meta.generatedAt || null,
    generatedBy: meta.generatedBy || null,
    via: meta.via || null,
    prevHash: meta.prevHash || null,
  };
  return { ...body, receiptHash: sha256(canonicalize(body)) };
}

/** Recompute the hash of a stored receipt; true when it was not altered. */
export function verifyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || !receipt.receiptHash) return false;
  const { receiptHash, ...body } = receipt;
  return sha256(canonicalize(body)) === receiptHash;
}

/**
 * Status of a stored receipt against the current snapshot.
 * Returns 'none' | 'tampered' | 'stale' | 'valid'.
 */
export function receiptStatus(receipt, snapshot) {
  if (!receipt) return 'none';
  if (!verifyReceipt(receipt)) return 'tampered';
  if (receipt.inputHash !== inputHash(snapshot)) return 'stale';
  // Earlier engines could interpret AC numbers inside a URL as assertions.
  if (receipt.engineVersion !== ENGINE_VERSION && receipt.verdict === 'PASS' && audit(snapshot, receipt).verdict !== 'PASS') return 'stale';
  return 'valid';
}

/** Gate used by the workflow validator. */
export function gate(receipt, snapshot) {
  const status = receiptStatus(receipt, snapshot);
  if (status === 'none') return { allow: false, status, reason: 'No receipt yet. Run the Receipts audit and add evidence until it passes.' };
  if (status === 'tampered') return { allow: false, status, reason: 'The stored receipt does not match its hash. Run the audit again.' };
  if (status === 'stale') return { allow: false, status, reason: 'The issue or evidence rules changed after the last receipt. Run the audit again.' };
  if (receipt.verdict !== 'PASS') {
    const why = (receipt.blockers || []).slice(0, 3).join(' ');
    return { allow: false, status, reason: `Latest receipt is HOLD. ${why}`.trim() };
  }
  return { allow: true, status, reason: `Receipt ${receipt.receiptHash.slice(0, 12)} is PASS.` };
}
