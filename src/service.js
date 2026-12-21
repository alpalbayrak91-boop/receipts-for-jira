// Jira + storage glue. Everything that talks to the network lives here;
// the engine in ./engine stays pure and testable.

import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { audit, hiddenOrigins } from './engine/audit.js';
import { toSnapshot } from './engine/snapshot.js';
import { buildReceipt, receiptStatus, verifyReceipt, gate } from './engine/receipt.js';
import { createSamples, SAMPLE_LABEL } from './samples.js';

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
    if (all.length < embedded.total || new Set(all.map(c => c.id)).size !== all.length) {
      throw new Error('The comment list was incomplete or changed while loading. Retry after the discussion settles.');
    }
    issue.fields.comment.comments = all;
  }
  const remote = await getJson(as, route`/rest/api/3/issue/${issueKey}/remotelink`);
  return toSnapshot(issue, Array.isArray(remote) ? remote : []);
}

const latestKey = (issueId) => `receipt-latest-${issueId}`;
const hiddenKey = (issueId) => `receipt-hidden-${issueId}`;
const historyKey = (issueId) => `receipt-history-${issueId}`;

/** The stored receipt lives in app storage, which users cannot edit. */
export async function getStoredReceipt(issueId) {
  return (await kvs.get(latestKey(issueId))) || null;
}

export async function getHistory(issueId) {
  return (await kvs.get(historyKey(issueId))) || [];
}

// Tie the writer to Jira's stable ID, including when a project key was renamed.
// This only runs in synchronous Forge resolvers. The recovery TTL outlives
// their invocation limit. Never reuse an earlier snapshot after acquiring.
const writerKey = (issueId) => `receipt-writer-${issueId}`;

async function withWriter(issueId, work) {
  const key = writerKey(issueId);
  const owner = randomUUID();
  try {
    await kvs.set(key, owner, {
      keyPolicy: 'FAIL_IF_EXISTS',
      ttl: { unit: 'MINUTES', value: 5 },
    });
  } catch {
    // Includes storage unavailability. Never proceed on uncertain ownership.
    throw new Error('Cannot start a review right now. Another review may be saving. Refresh and retry.');
  }
  try {
    return await work();
  } finally {
    try {
      if ((await kvs.get(key)) === owner) await kvs.delete(key);
    } catch {
      // A missed release expires automatically. Do not retry a committed write.
      console.warn('Review lock cleanup skipped. Expiry will release it.');
    }
  }
}

async function evaluateCurrent(issueKey, as, expectedId, includeHistory = false, retried = false) {
  const snapshot = await loadSnapshot(issueKey, as);
  if (expectedId !== undefined && snapshot.id !== expectedId) {
    throw new Error('The work item changed during review. Reopen it and try again.');
  }
  const receipt = await getStoredReceipt(snapshot.id);
  const prior = verifyReceipt(receipt) ? receipt : null;
  const hidden = new Map((await kvs.get(hiddenKey(snapshot.id))) || []);
  const history = includeHistory ? await getHistory(snapshot.id) : null;
  if (expectedId === undefined) {
    // Writers commit the receipt, ages and history together. Independent
    // reads can straddle that commit. Check the version on both sides.
    const current = await getStoredReceipt(snapshot.id);
    if (current?.receiptHash !== receipt?.receiptHash) {
      if (retried) throw new Error('Review changed twice while loading. Refresh and retry.');
      return evaluateCurrent(issueKey, as, undefined, includeHistory, true);
    }
  }
  const result = audit(snapshot, prior, hidden);
  const review = { snapshot, result, receipt, receiptStatus: receiptStatus(receipt, snapshot) };
  if (includeHistory) review.history = history;
  if (expectedId !== undefined) {
    review.absent = hiddenOrigins(snapshot.id, prior?.origins, result.origins, hidden);
  }
  return review;
}

/** Audit and (optionally) record a new receipt. */
export async function runAudit(issueKey, { record = true, as = 'user', via = 'panel' } = {}) {
  if (!record) return evaluateCurrent(issueKey, as);
  // Only resolve the ID and check caller access here. Read the actual audit
  // inputs again inside the critical section, after any earlier writer.
  const identity = await getJson(as, route`/rest/api/3/issue/${issueKey}?fields=summary`);
  if (!/^\d+$/.test(String(identity?.id))) throw new Error('Jira returned no stable work item ID.');
  const id = String(identity.id);
  return withWriter(id, async () => {
    const { snapshot, result, receipt: previous, absent } = await evaluateCurrent(issueKey, as, id);
    const receipt = buildReceipt(result, snapshot, {
      generatedAt: new Date().toISOString(),
      generatedBy: as === 'app' ? 'app' : 'user',
      via,
      prevHash: previous?.receiptHash || null,
    });
    const history = await getHistory(id);
    history.unshift({ hash: receipt.receiptHash, verdict: receipt.verdict, at: receipt.generatedAt, via });
    await kvs.transact()
      .set(latestKey(id), receipt)
      .set(historyKey(id), history.slice(0, HISTORY_MAX))
      .set(hiddenKey(id), absent)
      .execute();
    // The property is a convenience mirror only. The gate reads Forge storage.
    await requester('app').requestJira(route`/rest/api/3/issue/${id}/properties/${PROPERTY_KEY}`, {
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
    return { snapshot, result, receipt, receiptStatus: receiptStatus(receipt, snapshot) };
  });
}

// Never return old comment excerpts or evidence links to a viewer whose
// current Jira snapshot differs from the one used to create the receipt.
export function receiptSummary(receipt) {
  if (!receipt || !verifyReceipt(receipt)) return null;
  const { receiptHash, verdict, generatedAt, via } = receipt;
  return { receiptHash, verdict, generatedAt, via };
}

/** Read-only view: live audit + stored receipt status, nothing written. */
export async function viewIssue(issueKey, as = 'user') {
  const { snapshot, result, receipt, history, receiptStatus: status } =
    await evaluateCurrent(issueKey, as, undefined, true);
  return { issueKey: snapshot.key, summary: snapshot.summary, status: snapshot.status, result, receipt: receiptSummary(receipt), receiptStatus: status, history: history.slice(0, 10) };
}

/** Workflow gate: allow only a current, untampered PASS receipt. */
export async function checkGate(issueKey) {
  const snapshot = await loadSnapshot(issueKey, 'app');
  const receipt = await getStoredReceipt(snapshot.id);
  return gate(receipt, snapshot);
}

/** Post a comment that lists what is missing. Written by the app. */
export async function postMissingEvidenceComment(issueKey, as = 'user') {
  const { result } = await evaluateCurrent(issueKey, as);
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
    changes: result.changes,
    summary: result.summary,
    criteria: result.criteria.map((c) => ({
      id: c.id,
      text: c.text,
      status: c.status,
      evidence: c.evidence.filter((e) => !e.carried).map((e) => e.ref),
      priorEvidence: c.evidence.filter((e) => e.carried).map((e) => e.ref),
      problems: c.problems,
    })),
    blockers: result.findings.filter((f) => f.severity === 'blocker').map((f) => f.message),
    warnings: result.findings.filter((f) => f.severity !== 'blocker').map((f) => f.message),
    receipt: receipt ? { hash: receipt.receiptHash, verdict: receipt.verdict, generatedAt: receipt.generatedAt, status } : { status: 'none' },
    note: 'Receipts checks that evidence exists and is linked to each criterion. It does not open links or judge whether the evidence is correct.',
  };
}

// ---------- Sample work items (first-run helper) ----------

async function send(r, method, body) {
  const res = await api.asUser().requestJira(r, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Jira returned ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** The project of the work item the panel is open on. */
export async function projectIdOf(issueKey, contextProjectId) {
  if (contextProjectId && /^\d+$/.test(String(contextProjectId))) return String(contextProjectId);
  const issue = await getJson('user', route`/rest/api/3/issue/${issueKey}?fields=project`);
  return String(issue.fields.project.id);
}

/**
 * Create the sample work items in the given project, as the requesting user.
 * Every write is checked against that one project id before it is sent.
 */
export async function createSampleIssues(projectId) {
  const pid = String(projectId);
  const created = new Set();
  const ops = {
    issueTypes: async (id) => {
      const out = await getJson('user', route`/rest/api/3/issue/createmeta/${id}/issuetypes?maxResults=50`);
      return out.issueTypes || out.values || [];
    },
    findSamples: async (id) => {
      const jql = `project = ${id} AND labels = "${SAMPLE_LABEL}" ORDER BY created ASC`;
      const out = await getJson('user', route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=50`);
      return (out.issues || []).map((i) => ({ key: i.key, summary: i.fields && i.fields.summary }));
    },
    createIssue: async ({ fields }) => {
      if (!fields || !fields.project || String(fields.project.id) !== pid) throw new Error('Refusing to create a work item outside this project.');
      const out = await send(route`/rest/api/3/issue`, 'POST', { fields });
      created.add(out.key);
      return out;
    },
    addComment: async (key, body) => {
      if (!created.has(key)) throw new Error('Refusing to comment on a work item this action did not create.');
      return send(route`/rest/api/3/issue/${key}/comment`, 'POST', { body });
    },
    linkIssues: async ({ type, inwardKey, outwardKey }) => {
      if (!created.has(inwardKey) || !created.has(outwardKey)) throw new Error('Refusing to link work items this action did not create.');
      return send(route`/rest/api/3/issueLink`, 'POST', { type: { name: type }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } });
    },
  };
  const store = { get: (k) => kvs.get(k), set: (k, v) => (v == null ? kvs.delete(k) : kvs.set(k, v)) };
  return createSamples({ projectId: pid, ops, store });
}
