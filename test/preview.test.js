import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit } from '../src/engine/audit.js';
import { buildReceipt, gate, receiptStatus } from '../src/engine/receipt.js';
import { previewEdit } from '../src/engine/preview.js';

const node = (type, ...content) => ({ type, content });
const text = text => ({ type: 'text', text });
const para = (...items) => node('paragraph', ...items.map(t => typeof t === 'string' ? text(t) : t));
const item = s => node('listItem', para(s));
const tag = 'Reset link expires after 24 hours';
const edit = 'Reset link expires after 15 minutes';
const issue = (name = tag, ...blocks) => ({
  key: 'SHIP-123',
  description: node('doc', para('Acceptance criteria'), node('bulletList', item('Send the email'), item(name))),
  comments: [{ id: '18', body: node('doc', ...(blocks.length ? blocks : [
    para('AC1 https://example.org/run'), para('AC2 https://example.org/test'),
  ])) }],
});
const record = (s, prev) => buildReceipt(audit(s, prev), s);
const s = issue();
const base = record(s);
const draft = { id: 'AC2', text: edit, base: base.receiptHash };

test('preview replays a proposed edit without changing the saved PASS', () => {
  const serialized = JSON.stringify([s, base]);
  const r = previewEdit(s, base, draft);
  assert.deepEqual([r.id, r.before, r.after, r.verdict, r.proven, r.total, r.carried], ['AC2', tag, edit, 'HOLD', 1, 2, 1]);
  assert.equal(serialized, JSON.stringify([s, base]));
  assert.equal(gate(base, s).allow, true);
  assert.equal(audit(issue(edit), base).verdict, r.verdict);
});
test('preview refuses any receipt or issue change since the panel was opened', () => {
  assert.throws(() => previewEdit(issue(edit), base, draft), /Review changed/);
  assert.throws(() => previewEdit(s, base, { ...draft, base: 'other' }), /Review changed/);
  assert.throws(() => previewEdit(s, { ...base, generatedAt: 'bad' }, draft), /Review changed/);
  assert.throws(() => previewEdit(s, null, draft), /Review changed/);
});
test('preview rejects a no-op, bogus criterion, multiline, links and oversize inputs', () => {
  for (const patch of [{ text: tag }, { text: ' ' }, { id: 'AC9' }, { text: 'x\nz' }, { text: 'https://example.org' }, { text: 'x'.repeat(241) }]) {
    assert.throws(() => previewEdit(s, base, { ...draft, ...patch }));
  }
});
test('a URL cannot act as a claim, internal dependency, open task or AC number', () => {
  const url = 'https://example.org/AC2/SHIP-42/TODO/verified';
  const x = issue(tag, para('AC1 ' + url));
  const result = audit(x);
  assert.deepEqual(result.criteria.map(c => c.status), ['proven', 'missing']);
  assert.deepEqual(result.claims, []);
  const y = issue('Check ' + url, para('AC1 ' + url));
  assert.equal(audit(y).verdict, 'PASS');
});
test('an earlier false PASS due to a URL cannot bypass the current gate', () => {
  const x = issue(tag, para('AC1 https://example.org/AC2/'));
  const historical = buildReceipt({ ...audit(x), verdict: 'PASS', engineVersion: '1.1.1' }, x);
  assert.equal(receiptStatus(historical, x), 'stale');
  assert.equal(gate(historical, x).allow, false);
});
test('a standalone card belongs to its preceding caption only', () => {
  const card = { type: 'inlineCard', attrs: { url: 'https://example.org/AC2' } };
  const x = issue(tag, para('AC1'), para(card), para('AC2'));
  assert.deepEqual(audit(x).criteria.map(c => c.status), ['proven', 'missing']);
});
test('hard line breaks preserve distinct evidence scopes', () => {
  const x = issue(tag, para('AC1 https://example.org/run', { type: 'hardBreak' }, 'AC2'));
  assert.equal(audit(x).verdict, 'HOLD');
});
test('removing and restoring a tag on the same comment never refreshes its age', () => {
  const changed = issue(edit);
  const old = record(changed, base);
  const gap = record(issue(edit, para('AC1 https://example.org/run')), old);
  assert.equal(audit(changed, gap).verdict, 'HOLD');
  changed.comments.push({ id: '19', body: node('doc', para('AC2 https://example.org/test')) });
  assert.equal(audit(changed, gap).verdict, 'PASS');
});
test('duplicating or removing an older screenshot cannot confirm an edit', () => {
  const images = (name, ...ids) => issue(name, para('AC1 https://example.org/run'), para('AC2'),
    node('mediaGroup', ...ids.map(id => ({ type: 'media', attrs: { id } }))));
  const initial = record(images(tag, 'a', 'b'));
  const changed = record(images(edit, 'a', 'b'), initial);
  for (const ids of [['a'], ['a', 'b', 'a']]) assert.equal(audit(images(edit, ...ids), changed).verdict, 'HOLD');
  assert.equal(audit(images(edit, 'a', 'b', 'c'), changed).verdict, 'PASS');
});
test('task identity matters when two rows have identical text', () => {
  const tasks = (...ids) => ({ ...s, description: node('doc', para('Acceptance criteria'), node('taskList',
    ...ids.map(localId => ({ ...node('taskItem', text(tag)), attrs: { localId, state: 'DONE' } })))) });
  const first = record(tasks('primary', 'copy'));
  assert.equal(audit(tasks('copy'), first).verdict, 'HOLD');
  assert.equal(audit(tasks('primary'), first).verdict, 'PASS');
  assert.equal(previewEdit(tasks('primary', 'copy'), first, { ...draft, base: first.receiptHash }).proven, 1);
});
test('file ordering cannot turn two distinct IDs into one source', () => {
  const files = (label, ...ids) => ({
    ...issue(label, para('AC1 https://example.org/run')),
    attachments: ids.map(id => ({ id, filename: 'AC2.png' })),
  });
  const old = record(files(tag, '81'));
  for (const ids of [['81', '82'], ['82', '81']]) {
    const current = audit(files(edit, ...ids), old);
    assert.equal(current.verdict, 'PASS');
    assert.equal(current.criteria[1].evidence.filter(e => e.carried).length, 1);
  }
});
test('a report in one table row cannot approve the next row', () => {
  const row = (...cells) => node('tableRow', ...cells.map(cell => node('tableCell', para(cell))));
  const x = issue(tag, node('table', row('AC1', 'https://example.org/a'), row('AC2', 'No report')));
  assert.deepEqual(audit(x).criteria.map(c => c.status), ['proven', 'missing']);
});
test('a media caption edit cannot reset the original file age', () => {
  const photo = { type: 'media', attrs: { id: 'm1' } };
  const make = (name, caption) => issue(name, para('AC1 https://example.org/run'), para(caption), photo);
  const old = record(make(tag, 'AC2'));
  const gap = record(make(edit, 'File'), old);
  assert.equal(audit(make(edit, 'AC2'), gap).verdict, 'HOLD');
});
test('a pre-upgrade matched or unmatched comment is older than a proposed edit', () => {
  const x = issue();
  x.comments.push({ id: '90', body: node('doc', para('Revoke access immediately https://example.org/90')) });
  const result = audit(x);
  const old = buildReceipt({ ...result, engineVersion: '1.1.1', revision: undefined, origins: undefined }, x);
  assert.equal(previewEdit(x, old, { ...draft, base: old.receiptHash, text: 'Revoke access immediately' }).verdict, 'HOLD');
});
test('a later sentence naming a second criterion cannot inherit a link', () => {
  const x = issue(tag, para('AC1 https://example.org/run. AC2 has no evidence.'));
  assert.deepEqual(audit(x).criteria.map(c => c.status), ['proven', 'missing']);
});
test('a quote cannot label an unrelated link outside that quote', () => {
  const x = issue(tag, node('blockquote', para('AC1 and AC2')), para('https://example.org/run'));
  assert.equal(audit(x).counts.proven, 0);
});
test('moving an old but temporarily unmatched URL into the edited criterion keeps it on hold', () => {
  const gap = record(issue(edit, para('AC1 https://example.org/run'), para('Note https://example.org/test')), base);
  const x = issue(edit + ' https://example.org/test', para('AC1 https://example.org/run'));
  assert.equal(audit(x, gap).verdict, 'HOLD');
});
