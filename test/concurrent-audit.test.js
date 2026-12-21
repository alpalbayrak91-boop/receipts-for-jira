// Service integration test. Exercise real panel, agent and gate code with
// deterministic Jira/KVS substitutes and explicitly ordered async boundaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const modules = {
  '@forge/kvs': 'export const kvs = globalThis.fakeReviewStore;',
  '@forge/api': 'export default globalThis.fakeJira; export const route = String.raw;',
  '@forge/resolver': 'export default class { define() {} getDefinitions() { return {}; } }',
};
registerHooks({
  resolve(id, context, next) {
    return Object.hasOwn(modules, id)
      ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(modules[id]) }
      : next(id, context);
  },
});

const issueKey = 'REVIEW-1';
const node = (type, ...content) => ({ type, content });
const para = text => node('paragraph', { type: 'text', text });
const issue = (name = 'Export the list', ids = [11], id = '7') => ({
  key: issueKey, id,
  fields: {
    description: node('doc', para('Acceptance criteria'), node('bulletList', node('listItem', para(name)))),
    comment: { comments: ids.map(n => ({ id: n, body: node('doc', para('AC1 https://example.invalid/review/' + n)) })) },
  },
});
let current, pause, abortWrite, refuse, replaceOwner, lookupId, writes;
const state = new Map();
const makePause = when => ({ when, entered: Promise.withResolvers(), resume: Promise.withResolvers() });
async function waitAt(when) {
  if (pause?.when !== when) return;
  const block = pause;
  pause = null;
  block.entered.resolve();
  await block.resume.promise;
}
globalThis.fakeReviewStore = {
  async set(key, val, opts) {
    assert.match(key, /^receipt-writer-[0-9]+$/);
    assert.deepEqual(opts, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { unit: 'MINUTES', value: 5 } });
    if (refuse || state.has(key)) throw new Error('conflict');
    state.set(key, val);
  },
  async get(key) {
    const value = structuredClone(state.get(key));
    if (key === 'receipt-latest-7') await waitAt('receipt-read');
    return value;
  },
  async delete(key) { state.delete(key); },
  transact() {
    const mutations = new Map();
    return {
      set(key, val) {
        mutations.set(key, structuredClone(val));
        return this;
      },
      async execute() {
        assert.equal(mutations.size, 3);
        await waitAt('commit');
        if (abortWrite) throw new Error('transaction unavailable');
        for (const [k,v] of mutations) state.set(k,v);
        writes++;
        if (replaceOwner) state.set('receipt-writer-7', 'later owner');
      },
    };
  },
};
const jira = {
  async requestJira(url, opts) {
    if (opts.method === 'PUT') {
      assert.match(url, /\/issue\/7\/properties\/receipts-for-jira$/);
      await waitAt('mirror');
      return { ok: true };
    }
    const identity = url.endsWith('?fields=summary');
    const data = identity ? { id: lookupId || current.id } :
      url.endsWith('/remotelink') ? [] : structuredClone(current);
    if (!Array.isArray(data)) await waitAt(identity ? 'identity' : 'snapshot');
    return { ok: true, json: async () => data };
  },
};
globalThis.fakeJira = { asApp: () => jira, asUser: () => jira };
const { runAudit, viewIssue, getHistory, checkGate } = await import('../src/service.js');
const { getReceiptAction } = await import('../src/index.js');
const run = () => runAudit(issueKey, { record: true, via: 'issue panel' });
function reset() {
  state.clear(); current = issue(); pause = null; lookupId = null;
  abortWrite = false; refuse = false; replaceOwner = false; writes = 0;
}
for (const stage of ['identity', 'snapshot', 'commit', 'mirror']) {
  test('a delayed ' + stage + ' cannot erase a newer review', async () => {
    reset();
    await run();
    const block = pause = makePause(stage);
    const slow = run();
    await block.entered.promise;
    current = issue(undefined, [11,12]);
    try {
      if (stage === 'identity') {
        await run(); // First writer has not yet acquired its lease.
      } else {
        const concurrent = runAudit('OLD-1', { record: true, via: 'agent tool (Rovo or MCP)' });
        await assert.rejects(concurrent, /Another review/);
        await viewIssue(issueKey); // Reads are independent of the write lease.
      }
    } finally { block.resume.resolve(); }
    await slow;
    if (stage !== 'identity') await run();
    const { receipt, receiptStatus } = await viewIssue(issueKey);
    assert.equal(receiptStatus, 'valid');
    assert.equal(receipt.verdict, 'PASS');
    assert.equal((await getHistory('7')).length, 3);
    assert.equal(writes, 3);
    current = issue('Replace the export with a report', [11,12]);
    assert.equal((await run()).result.verdict, 'HOLD');
    assert.equal((await checkGate(issueKey)).allow, false);
    current = issue('Replace the export with a report', [11,12,13]);
    assert.equal((await run()).result.verdict, 'PASS');
    assert.equal((await checkGate(issueKey)).allow, true);
  });
}
test('a failed transaction keeps the old receipt and history together and releases the writer', async () => {
  reset();
  await run();
  const prior = structuredClone(state);
  current = issue('New scope');
  abortWrite = true;
  await assert.rejects(run(), /transaction unavailable/);
  assert.deepEqual(state, prior);
  abortWrite = false;
  assert.equal((await run()).result.verdict, 'HOLD');
});
test('storage uncertainty or an ID mismatch writes nothing', async () => {
  reset(); refuse = true;
  await assert.rejects(run(), /Cannot start/);
  assert.equal(state.size, 0);
  refuse = false; lookupId = '8';
  await assert.rejects(run(), /work item changed/);
  assert.equal(state.size, 0);
});
test('an earlier writer never deletes a different owner', async () => {
  reset(); replaceOwner = true; await run();
  assert.equal(state.get('receipt-writer-7'), 'later owner');
});
test('stale panel and agent responses exclude previously visible comment URLs', async () => {
  reset(); await run();
  const valid = await getReceiptAction({ issueKey });
  assert.equal(valid.status, 'valid');
  assert.match(JSON.stringify(valid.receipt), /example.invalid/);
  current = issue(undefined, []);
  for (const answer of [await viewIssue(issueKey), await getReceiptAction({ issueKey })]) {
    assert.equal(answer.receiptStatus || answer.status, 'stale');
    assert.doesNotMatch(JSON.stringify(answer), /example.invalid/);
    assert.equal(answer.receipt.receiptHash, valid.receipt.receiptHash);
  }
  assert.equal(writes, 1);
});

for (const timing of ['before', 'after']) {
  test('a temporarily hidden source stays old when the wording changes ' + timing + ' a narrow review', async () => {
    reset();
    current = issue('Original', [11,12]);
    await run();
    current = issue(timing === 'before' ? 'Changed' : 'Original', [11]);
    await run();
    const narrow = await getReceiptAction({ issueKey });
    assert.equal(narrow.status, 'valid');
    assert.doesNotMatch(JSON.stringify(narrow), /review\/12|comment 12/);
    const hidden = state.get('receipt-hidden-7');
    assert.ok(hidden.length > 0);
    assert.ok(hidden.every(([key, age]) => /^[a-f0-9]{64}$/.test(key) && age === 1));
    assert.ok(!JSON.stringify(narrow).includes(hidden[0][0]));
    assert.ok(!JSON.stringify(await viewIssue(issueKey)).includes(hidden[0][0]));
    current = issue('Changed', [11,12]);
    assert.equal((await viewIssue(issueKey)).result.verdict, 'HOLD');
    assert.equal((await run()).result.verdict, 'HOLD');
    assert.deepEqual(state.get('receipt-hidden-7'), []);
    assert.equal((await checkGate(issueKey)).allow, false);
    current = issue('Changed', [11,12,13]);
    assert.equal((await run()).result.verdict, 'PASS');
  });
}

test('panel refreshes the whole snapshot when a write lands between its storage reads', async () => {
  reset();
  current = issue('Original', [11,12]);
  await run();
  current = issue('Changed', [11]);
  await run();
  current = issue('Changed', [11,12]);
  const block = pause = makePause('receipt-read');
  const panel = viewIssue(issueKey);
  await block.entered.promise;
  const fresh = await run();
  block.resume.resolve();
  const result = await panel;
  assert.equal(result.result.verdict, 'HOLD');
  assert.equal(result.receiptStatus, 'valid');
  assert.equal(result.receipt.receiptHash, fresh.receipt.receiptHash);
  assert.equal(result.history[0].hash, fresh.receipt.receiptHash);
  assert.equal(writes, 3);
});
