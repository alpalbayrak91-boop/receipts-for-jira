import { previewEdit } from './engine/preview.js';
import Resolver from '@forge/resolver';
import { runAudit, receiptSummary, viewIssue, checkGate, postMissingEvidenceComment, resolveIssueKey, compact, getStoredReceipt, loadSnapshot, projectIdOf, createSampleIssues } from './service.js';
import { receiptStatus } from './engine/receipt.js';

// ---------- Issue panel resolver ----------
const resolver = new Resolver();

resolver.define('view', async ({ context }) => {
  const key = context.extension.issue.key;
  return viewIssue(key, 'user');
});

resolver.define('previewEdit', async ({ context, payload }) => {
  const snapshot = await loadSnapshot(context.extension.issue.key, 'user');
  const receipt = await getStoredReceipt(snapshot.id);
  return previewEdit(snapshot, receipt, payload);
});

resolver.define('runAudit', async ({ context }) => {
  const key = context.extension.issue.key;
  await runAudit(key, { record: true, as: 'user', via: 'issue panel' });
  return viewIssue(key, 'user');
});

resolver.define('postComment', async ({ context }) => {
  const key = context.extension.issue.key;
  return postMissingEvidenceComment(key, 'user');
});

// Creates sample work items in the project of the open work item only.
// Takes no input: the project comes from the panel's own context.
resolver.define('createSamples', async ({ context }) => {
  const key = context.extension.issue.key;
  const ctxProject = context.extension.project && context.extension.project.id;
  const projectId = await projectIdOf(key, ctxProject);
  const out = await createSampleIssues(projectId);
  console.log(JSON.stringify({ event: 'create-samples', projectId, created: out.created, count: (out.items || []).length }));
  return out;
});

export const resolverHandler = resolver.getDefinitions();

// ---------- Rovo actions / MCP tools ----------
function log(tool, payload, extra = {}) {
  // Structured log line so tool calls can be shown from the developer console.
  console.log(JSON.stringify({ event: 'tool-call', tool, issueKey: resolveIssueKey(payload), ...extra }));
}

function missingKey() {
  return { error: 'Please give a Jira issue key, for example "RCP-12", or open the issue first.' };
}

/** audit-issue: run the audit and record a receipt. */
export async function auditIssueAction(payload) {
  const key = resolveIssueKey(payload);
  if (!key) return missingKey();
  try {
    const { result, receipt, receiptStatus: status } = await runAudit(key, {
      record: true,
      as: 'user',
      via: 'agent tool (Rovo or MCP)',
    });
    log('audit-issue', payload, { verdict: result.verdict, receipt: receipt.receiptHash.slice(0, 12) });
    return compact(result, receipt, status);
  } catch (e) {
    log('audit-issue', payload, { error: String(e.message || e) });
    return { error: String(e.message || e) };
  }
}

/** get-receipt: read the latest receipt and whether it is still current. */
export async function getReceiptAction(payload) {
  const key = resolveIssueKey(payload);
  if (!key) return missingKey();
  try {
    const snapshot = await loadSnapshot(key, 'user');
    const receipt = await getStoredReceipt(snapshot.id);
    const status = receiptStatus(receipt, snapshot);
    log('get-receipt', payload, { status });
    if (!receipt) return { issueKey: key, status: 'none', message: 'No receipt yet. Run audit-issue first.' };
    if (status !== 'valid') {
      return { issueKey: key, status, receipt: receiptSummary(receipt),
        message: 'Receipt details are unavailable for this view. Review the current work item and audit it again.' };
    }
    return { issueKey: key, status, receipt };
  } catch (e) {
    log('get-receipt', payload, { error: String(e.message || e) });
    return { error: String(e.message || e) };
  }
}

/** post-missing-evidence: comment on the issue with what is missing. */
export async function postMissingEvidenceAction(payload) {
  const key = resolveIssueKey(payload);
  if (!key) return missingKey();
  try {
    const out = await postMissingEvidenceComment(key, 'user');
    log('post-missing-evidence', payload, { posted: out.posted });
    return out;
  } catch (e) {
    log('post-missing-evidence', payload, { error: String(e.message || e) });
    return { error: String(e.message || e) };
  }
}

// ---------- Workflow validator ----------
export async function validateDone(args) {
  const key = args && args.issue && args.issue.key;
  try {
    const g = await checkGate(key);
    console.log(JSON.stringify({ event: 'validator', issueKey: key, allow: g.allow, status: g.status }));
    return g.allow ? { result: true } : { result: false, errorMessage: `Receipts for Jira: ${g.reason}` };
  } catch (e) {
    console.log(JSON.stringify({ event: 'validator', issueKey: key, error: String(e.message || e) }));
    return { result: false, errorMessage: `Receipts for Jira could not check this issue: ${e.message || e}` };
  }
}
