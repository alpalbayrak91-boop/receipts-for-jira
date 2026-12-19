// Jira + storage glue. Everything that talks to the network lives here;
// the engine in ./engine stays pure and testable.

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { audit } from './engine/audit.js';
import { toSnapshot } from './engine/snapshot.js';
import { buildReceipt, receiptStatus, gate } from './engine/receipt.js';

export const PROPERTY_KEY = 'receipts-for-jira';
const HISTORY_MAX = 50;
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Pick the requester: 'user' honours the caller's Jira permissions. */
function requester(as) {
  return as === 'app' ? api.asApp() : api.asUser();
}

async function getJson(as, r) {
  const res = await requester(as).requestJira(r, { headers: { Accept: 'application/json' } });
  if (res.status === 404) throw new Error('Issue not found, or you do not have permission to see it.');
  if (!res.ok) throw new Error(`Jira returned ${res.status} for ${r.value || 'request'}.`);
  return res.json();
}

/** Resolve an issue key from action input or the Rovo/Jira context. */
export function resolveIssueKey(payload) {
  const fromInput = payload && typeof payload.issueKey === 'string' ? payload.issueKey.trim().toUpperCase() : '';
  if (KEY_RE.test(fromInput)) return fromInput;
  const ctx = payload && payload.context && payload.context.jira;
  if (ctx && typeof ctx.issueKey === 'string' && KEY_RE.test(ctx.issueKey)) return ctx.issueKey;
  return null;
}

/** Load everything the engine needs for one issue. */
export async function loadSnapshot(issueKey, as = 'user') {
  const fields = 'summary,status,description,comment,attachment,issuelinks,subtasks';
  const issue = await getJson(as, route`/rest/api/3/issue/${issueKey}?fields=${fields}`);
  // The issue endpoint embeds at most a page of comments; fetch all when needed.
  const embedded = issue.fields && issue.fields.comment;
  if (embedded && embedded.total > (embedded.comments || []).length) {
    const all = [];
    let startAt = 0;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await getJson(as, route`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=100`);
      all.push(...(page.comments || []));
      startAt += (page.comments || []).length;
      if (startAt >= page.total || (page.comments || []).length === 0) break;
    }
    issue.fields.comment.comments = all;
  }
  const remote = await getJson(as, route`/rest/api/3/issue/${issueKey}/remotelink`);
  return toSnapshot(issue, Array.isArray(remote) ? remote : []);
}

const latestKey = (issueId) => `receipt-latest-${issueId}`;
const historyKey = (issueId) => `receipt-history-${issueId}`;

/** The stored receipt lives in app storage, which users cannot edit. */
export async function getStoredReceipt(issueId) {
  return (await kvs.get(latestKey(issueId))) || null;
}

export async function getHistory(issueId) {
  return (await kvs.get(historyKey(issueId))) || [];
}

/** Audit and (optionally) record a new receipt. */
export async function runAudit(issueKey, { record = true, as = 'user', via = 'panel' } = {}) {
  const snapshot = await loadSnapshot(issueKey, as);
  const result = audit(snapshot);
  const previous = await getStoredReceipt(snapshot.id);
  let receipt = previous;
  if (record) {
    receipt = buildReceipt(result, snapshot, {
      generatedAt: new Date().toISOString(),
      // No account ids or other personal data are stored in receipts.
      generatedBy: as === 'app' ? 'app' : 'user',
      via,
      prevHash: previous ? previous.receiptHash : null,
    });
    await kvs.set(latestKey(snapshot.id), receipt);
    const history = await getHistory(snapshot.id);
    history.unshift({ hash: receipt.receiptHash, verdict: receipt.verdict, at: receipt.generatedAt, via });
    await kvs.set(historyKey(snapshot.id), history.slice(0, HISTORY_MAX));
    // Public mirror on the issue, readable by other tools and JQL.
    await requester('app').requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        verdict: receipt.verdict,
        receiptHash: receipt.receiptHash,
        inputHash: receipt.inputHash,
        generatedAt: receipt.generatedAt,
        proven: result.counts.proven,
        criteria: result.counts.criteria,
      }),
    });
  }
  return { snapshot, result, receipt, receiptStatus: receiptStatus(receipt, snapshot) };
}

/** Read-only view: live audit + stored receipt status, nothing written. */
export async function viewIssue(issueKey, as = 'user') {
  const { snapshot, result, receipt, receiptStatus: status } = await runAudit(issueKey, { record: false, as });
  const history = await getHistory(snapshot.id);
  return { issueKey: snapshot.key, summary: snapshot.summary, status: snapshot.status, result, receipt, receiptStatus: status, history: history.slice(0, 10) };
}

/** Workflow gate: allow only a current, untampered PASS receipt. */
export async function checkGate(issueKey) {
  const snapshot = await loadSnapshot(issueKey, 'app');
  const receipt = await getStoredReceipt(snapshot.id);
  return gate(receipt, snapshot);
}

/** Post a comment that lists what is missing. Written by the app. */
export async function postMissingEvidenceComment(issueKey, as = 'user') {
  const snapshot = await loadSnapshot(issueKey, as); // permission check as the caller
  const result = audit(snapshot);
  const blockers = result.findings.filter((f) => f.severity === 'blocker');
  if (blockers.length === 0) return { posted: false, message: 'Nothing is missing: the audit passes.' };
  const text = (s) => ({ type: 'text', text: s });
  const item = (s) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [text(s)] }] });
  const body = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Receipts for Jira: evidence needed before Done', marks: [{ type: 'strong' }] }] },
      { type: 'bulletList', content: blockers.map((b) => item(b.message)) },
      {
        type: 'paragraph',
        content: [text('To attach evidence, comment with the criterion number and a link, for example "AC2: <link to test run or PR>", or add a remote link titled "AC2 ...". Then run the audit again.')],
      },
    ],
  };
  const res = await requester('app').requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`Could not post the comment (Jira returned ${res.status}).`);
  const created = await res.json();
  return { posted: true, commentId: created.id, items: blockers.map((b) => b.message) };
}

/** Compact, agent-friendly view of an audit. */
export function compact(result, receipt, status) {
  return {
    issueKey: result.issueKey,
    verdict: result.verdict,
    summary: result.summary,
    criteria: result.criteria.map((c) => ({
      id: c.id,
      text: c.text,
      status: c.status,
      evidence: c.evidence.map((e) => e.ref),
      problems: c.problems,
    })),
    blockers: result.findings.filter((f) => f.severity === 'blocker').map((f) => f.message),
    warnings: result.findings.filter((f) => f.severity !== 'blocker').map((f) => f.message),
    receipt: receipt ? { hash: receipt.receiptHash, verdict: receipt.verdict, generatedAt: receipt.generatedAt, status } : { status: 'none' },
    note: 'Receipts checks that evidence exists and is linked to each criterion. It does not open links or judge whether the evidence is correct.',
  };
}
