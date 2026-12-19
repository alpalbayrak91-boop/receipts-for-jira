import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSamplePlan, createSamples, pickIssueType, SAMPLE_LABEL, EVIDENCE_COMMENT_TEXT } from '../src/samples.js';
import { audit } from '../src/engine/audit.js';

const PROJECT = '10001';

function fakeJira({ existing = [], failCreateAt = -1, rejectLabels = false, failLink = false } = {}) {
  const calls = { create: [], comment: [], link: [], find: 0, types: 0 };
  let n = 0;
  const ops = {
    issueTypes: async () => {
      calls.types += 1;
      return [
        { id: '3', name: 'Subtask', subtask: true },
        { id: '1', name: 'Story', subtask: false },
        { id: '2', name: 'Task', subtask: false },
      ];
    },
    findSamples: async () => {
      calls.find += 1;
      return existing;
    },
    createIssue: async ({ fields }) => {
      if (calls.create.length === failCreateAt) throw new Error('Jira returned 400: summary is required');
      if (rejectLabels && fields.labels) throw new Error("Jira returned 400: Field 'labels' cannot be set");
      calls.create.push(fields);
      n += 1;
      return { key: `S-${n}` };
    },
    addComment: async (key, body) => calls.comment.push({ key, body }),
    linkIssues: async (l) => {
      if (failLink) throw new Error('Jira returned 400: No issue link type with name Blocks found');
      calls.link.push(l);
    },
  };
  return { ops, calls };
}

function memStore() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), set: async (k, v) => (v == null ? m.delete(k) : m.set(k, v)) };
}

// Turn a plan issue into the snapshot the engine would see once it exists in Jira.
function snapshotOf(plan, ref, keyOf, extraComments = []) {
  const issue = plan.issues.find((i) => i.ref === ref);
  const comments = [...issue.comments, ...extraComments].map((body, i) => ({ id: String(i + 1), author: 'Tester', fromApp: false, body }));
  const issueLinks = [];
  for (const l of plan.links) {
    if (l.outward === ref) issueLinks.push({ key: keyOf[l.inward], relation: 'is blocked by', status: 'To Do', statusCategory: 'new' });
  }
  return { key: keyOf[ref], description: issue.fields.description, comments, attachments: [], remoteLinks: [], issueLinks, subtasks: [] };
}

test('samples: pickIssueType prefers Task and never picks a subtask type', () => {
  assert.equal(pickIssueType([{ id: '3', name: 'Subtask', subtask: true }, { id: '1', name: 'Story' }, { id: '2', name: 'Task' }]).id, '2');
  assert.equal(pickIssueType([{ id: '3', name: 'Sub-task', subtask: true }, { id: '1', name: 'Story' }]).id, '1');
  assert.equal(pickIssueType([{ id: '3', name: 'Subtask', subtask: true }]), null);
  assert.equal(pickIssueType(undefined), null);
});

test('samples: every planned work item is in the one project and labelled', () => {
  const plan = buildSamplePlan(PROJECT, '2');
  assert.equal(plan.issues.length, 4);
  for (const i of plan.issues) {
    assert.deepEqual(i.fields.project, { id: PROJECT });
    assert.deepEqual(i.fields.labels, [SAMPLE_LABEL]);
    assert.match(i.fields.summary, /^Receipts sample: /);
  }
  const refs = new Set(plan.issues.map((i) => i.ref));
  for (const l of plan.links) {
    assert.ok(refs.has(l.inward) && refs.has(l.outward), 'links only join planned work items');
  }
});

test('samples: the planned content audits to PASS, HOLD, and HOLD then PASS', () => {
  const plan = buildSamplePlan(PROJECT, '2');
  const keyOf = { pass: 'S-1', blocker: 'S-2', hold: 'S-3', holdThenPass: 'S-4' };
  assert.equal(audit(snapshotOf(plan, 'pass', keyOf)).verdict, 'PASS');
  const hold = audit(snapshotOf(plan, 'hold', keyOf));
  assert.equal(hold.verdict, 'HOLD');
  const codes = new Set(hold.findings.map((f) => f.code));
  for (const c of ['OPEN_MARKER', 'UNBACKED_CLAIM', 'BLOCKING_LINK_OPEN', 'CRITERION_NOT_PROVEN']) assert.ok(codes.has(c), c);
  assert.equal(audit(snapshotOf(plan, 'holdThenPass', keyOf)).verdict, 'HOLD');
  // The comment a user pastes, as Jira stores it (two paragraphs with bare URLs).
  const pasted = { type: 'doc', version: 1, content: EVIDENCE_COMMENT_TEXT.split('\n').map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] })) };
  assert.equal(audit(snapshotOf(plan, 'holdThenPass', keyOf, [pasted])).verdict, 'PASS');
  // The same text pasted as one paragraph also passes.
  const onePara = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: EVIDENCE_COMMENT_TEXT.replace('\n', ' ') }] }] };
  assert.equal(audit(snapshotOf(plan, 'holdThenPass', keyOf, [onePara])).verdict, 'PASS');
});

test('samples: creates four work items, eight comments and one link in the chosen project', async () => {
  const { ops, calls } = fakeJira();
  const store = memStore();
  const out = await createSamples({ projectId: PROJECT, ops, store, now: 1000 });
  assert.equal(out.created, true);
  assert.equal(out.items.length, 4);
  assert.equal(calls.create.length, 4);
  assert.ok(calls.create.every((f) => f.project.id === PROJECT && f.issuetype.id === '2'));
  assert.equal(calls.comment.length, 8);
  const createdKeys = new Set(out.items.map((i) => i.key));
  assert.ok(calls.comment.every((c) => createdKeys.has(c.key)));
  assert.deepEqual(calls.link, [{ type: 'Blocks', inwardKey: 'S-2', outwardKey: 'S-3' }]);
  assert.equal(store.m.get(`samples-${PROJECT}`).state, 'done');
});

test('samples: a second call creates nothing (idempotent)', async () => {
  const { ops, calls } = fakeJira();
  const store = memStore();
  await createSamples({ projectId: PROJECT, ops, store, now: 1000 });
  const again = await createSamples({ projectId: PROJECT, ops, store, now: 2000 });
  assert.equal(again.created, false);
  assert.equal(again.items.length, 4);
  assert.equal(calls.create.length, 4);
  assert.equal(calls.comment.length, 8);
});

test('samples: existing labelled work items are reused, even without the storage marker', async () => {
  const { ops, calls } = fakeJira({ existing: [{ key: 'OLD-1', summary: 'Receipts sample: x' }] });
  const store = memStore();
  const out = await createSamples({ projectId: PROJECT, ops, store, now: 1000 });
  assert.equal(out.created, false);
  assert.deepEqual(out.items, [{ key: 'OLD-1', summary: 'Receipts sample: x' }]);
  assert.equal(calls.create.length, 0);
});

test('samples: a concurrent call while creating does not create a second set', async () => {
  const { ops, calls } = fakeJira();
  const store = memStore();
  await store.set(`samples-${PROJECT}`, { state: 'creating', at: new Date(1000).toISOString() });
  const out = await createSamples({ projectId: PROJECT, ops, store, now: 1000 + 30 * 1000 });
  assert.equal(out.created, false);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.find, 0);
});

test('samples: after a failure part-way, a retry does not create duplicates', async () => {
  const { ops, calls } = fakeJira({ failCreateAt: 2 });
  const store = memStore();
  await assert.rejects(createSamples({ projectId: PROJECT, ops, store, now: 1000 }), /Created 2 of 4/);
  assert.equal(store.m.get(`samples-${PROJECT}`).state, 'partial');
  const retry = await createSamples({ projectId: PROJECT, ops, store, now: 5000 });
  assert.equal(retry.created, false);
  assert.equal(retry.items.length, 2);
  assert.equal(calls.create.length, 2);
});

test('samples: works when the project rejects labels, and when the Blocks link type is missing', async () => {
  const { ops, calls } = fakeJira({ rejectLabels: true, failLink: true });
  const store = memStore();
  const out = await createSamples({ projectId: PROJECT, ops, store, now: 1000 });
  assert.equal(out.created, true);
  assert.equal(calls.create.length, 4);
  assert.ok(calls.create.every((f) => !f.labels && f.project.id === PROJECT));
  assert.equal(out.warnings.length, 1);
});

test('samples: refuses a missing or malformed project id', async () => {
  const { ops, calls } = fakeJira();
  for (const bad of [undefined, '', 'ABC', '10001 OR project = 2']) {
    await assert.rejects(createSamples({ projectId: bad, ops, store: memStore() }), /which project/);
  }
  assert.equal(calls.create.length, 0);
});
