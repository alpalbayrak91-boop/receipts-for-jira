// Exercise the read-only preview against a real audit of the proposed change.
// Run with node scripts/check-edit.mjs. No Jira access required.
import assert from 'node:assert/strict';
import { audit } from '../src/engine/audit.js';
import { gate, buildReceipt } from '../src/engine/receipt.js';
import { previewEdit } from '../src/engine/preview.js';

const node = (type, ...content) => ({ type, content });
const text = text => ({ type: 'text', text });
const para = str => node('paragraph', text(str));
const base = ['Download selected rows', 'Preserve accented names', 'Cover all pages'];
const draft = 'Include only records visible to the requesting user';

function sample(list, rows) {
  const items = rows.map((str, i) => list === 'taskList'
    ? { ...node('taskItem', text(str)), attrs: { localId: 'item-' + i, state: 'DONE' } }
    : node('listItem', para(str)));
  return {
    key: 'CHECK-1',
    description: node('doc', para('Acceptance criteria'), node(list, ...items)),
    comments: rows.map((_, i) => ({
      id: String(i + 1),
      body: node('doc', para('AC' + (i + 1) + ' https://example.org/run/' + (i + 1))),
    })),
  };
}

for (const list of ['bulletList', 'orderedList', 'taskList']) {
  for (const [i] of base.entries()) {
    const id = 'AC' + (i + 1);
    const s = sample(list, base);
    const saved = buildReceipt(audit(s), s);
    const untouched = JSON.stringify([s, saved]);
    const preview = previewEdit(s, saved, { id, text: draft, base: saved.receiptHash });
    const edited = sample(list, base.map((str, j) => i === j ? draft : str));
    const live = audit(edited, saved);
    assert.equal(JSON.stringify([s, saved]), untouched);
    assert.equal(gate(saved, s).allow, true);
    assert.equal(gate(saved, edited).allow, false);
    assert.equal(preview.verdict, live.verdict);
    assert.deepEqual([preview.before, preview.after, preview.carried, preview.proven,
      preview.total, preview.verdict], [base[i], draft, 1, 2, 3, 'HOLD']);
    const hold = buildReceipt(live, edited);
    const newComment = { id: '20', body: node('doc', para(id + ' https://example.org/new')) };
    const updated = { ...edited, comments: [...edited.comments, newComment] };
    const pass = buildReceipt(audit(updated, hold), updated);
    assert.equal(gate(pass, updated).allow, true);
    const revoked = buildReceipt(audit(edited, pass), edited);
    assert.equal(gate(revoked, edited).allow, false);
    console.log(list, id, 'PASS → preview HOLD → audit HOLD → confirm PASS → remove confirmation HOLD');
  }
}
