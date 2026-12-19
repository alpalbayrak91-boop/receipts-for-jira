import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit, acRefs, findClaims, findMarkers, overlap, tokens } from '../src/engine/audit.js';
import { extractAcceptanceCriteria, extractLinks, extractLinkLabels, adfToText } from '../src/engine/adf.js';
import { buildReceipt, canonicalize, inputHash, receiptStatus, verifyReceipt, gate } from '../src/engine/receipt.js';
import { toSnapshot } from '../src/engine/snapshot.js';

// ---------- tiny ADF builders ----------
const t = (text, marks) => (marks ? { type: 'text', text, marks } : { type: 'text', text });
const link = (text, href) => t(text, [{ type: 'link', attrs: { href } }]);
const p = (...c) => ({ type: 'paragraph', content: c.map((x) => (typeof x === 'string' ? t(x) : x)) });
const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const li = (...c) => ({ type: 'listItem', content: [p(...c)] });
const ul = (...items) => ({ type: 'bulletList', content: items });
const ol = (...items) => ({ type: 'orderedList', content: items });
const task = (done, ...c) => ({ type: 'taskItem', attrs: { localId: String(Math.abs(c.length)), state: done ? 'DONE' : 'TODO' }, content: c.map((x) => (typeof x === 'string' ? t(x) : x)) });
const tasks = (...items) => ({ type: 'taskList', attrs: { localId: 'tl' }, content: items });
const doc = (...c) => ({ type: 'doc', version: 1, content: c });
const card = (url) => ({ type: 'inlineCard', attrs: { url } });
const media = () => ({ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1', type: 'file' } }] });
const comment = (id, body, extra = {}) => ({ id: String(id), author: 'Dev', fromApp: false, body, ...extra });

const baseDesc = doc(
  p('Let users reset their password.'),
  h(2, 'Acceptance criteria'),
  ul(li('Reset email is sent within one minute'), li('Reset link expires after 24 hours'), li('Audit log records each reset')),
);

function snap(over = {}) {
  return { key: 'RCP-1', description: baseDesc, comments: [], attachments: [], remoteLinks: [], issueLinks: [], subtasks: [], ...over };
}

const fullEvidence = [
  comment(1, doc(p('AC1: ', link('test run', 'https://ci.example.com/run/1')))),
  comment(2, doc(p('AC2 proven by ', link('PR #12', 'https://git.example.com/pr/12')))),
  comment(3, doc(p('AC3 ', card('https://logs.example.com/q/abc')))),
];

// ---------- ADF parsing ----------
test('extracts bullet criteria under an "Acceptance criteria" heading', () => {
  const ac = extractAcceptanceCriteria(baseDesc);
  assert.equal(ac.found, true);
  assert.deepEqual(ac.items.map((i) => i.text), ['Reset email is sent within one minute', 'Reset link expires after 24 hours', 'Audit log records each reset']);
});

test('extracts task-list checkboxes with their state', () => {
  const d = doc(h(3, 'Acceptance Criteria'), tasks(task(true, 'Button is blue'), task(false, 'Button has tooltip')));
  const ac = extractAcceptanceCriteria(d);
  assert.deepEqual(ac.items.map((i) => [i.text, i.checked]), [['Button is blue', true], ['Button has tooltip', false]]);
});

test('accepts a bold paragraph "Acceptance criteria:" as a section start', () => {
  const d = doc(p(t('Acceptance criteria:', [{ type: 'strong' }])), ol(li('First thing works'), li('Second thing works')));
  assert.equal(extractAcceptanceCriteria(d).items.length, 2);
});

test('section ends at the next heading of the same level', () => {
  const d = doc(h(2, 'Acceptance criteria'), ul(li('Only this one counts')), h(2, 'Notes'), ul(li('Not a criterion')));
  assert.deepEqual(extractAcceptanceCriteria(d).items.map((i) => i.text), ['Only this one counts']);
});

test('lists outside the criteria section are ignored', () => {
  const d = doc(ul(li('Random note')), h(2, 'Definition of Done'), ul(li('Docs updated in wiki')));
  assert.deepEqual(extractAcceptanceCriteria(d).items.map((i) => i.text), ['Docs updated in wiki']);
});

test('extractLinks finds link marks, smart cards and bare URLs, deduplicated', () => {
  const d = doc(p(link('x', 'https://a.example/1'), ' see https://b.example/2 and ', card('https://a.example/1')));
  assert.deepEqual(extractLinks(d), ['https://a.example/1', 'https://b.example/2']);
});

test('struck-through text is ignored', () => {
  assert.equal(adfToText(p(t('TODO later', [{ type: 'strike' }]), 'done')).trim(), 'done');
});

// ---------- helpers ----------
test('acRefs reads AC1, AC-2, AC #3 and "criterion 4"', () => {
  assert.deepEqual([...acRefs('AC1, ac-2, AC #3 and criterion 4')].sort(), [1, 2, 3, 4]);
});

test('acRefs does not read words like "ACME12" as references', () => {
  assert.equal(acRefs('ACME12 build').size, 0);
});

test('overlap needs at least two content words', () => {
  assert.equal(overlap(tokens('Blue'), 'blue blue'), 0);
  assert.ok(overlap(tokens('Reset link expires after 24 hours'), 'checked that the reset link expires after 24 hours') >= 0.6);
});

test('findMarkers catches TODO, FIXME, later, follow-up and not yet', () => {
  const found = findMarkers('TODO: tests\nFIXME paths\nwill fix later\nneeds a follow-up\nnot yet wired').map((m) => m.marker);
  for (const m of ['TODO', 'FIXME', 'later', 'follow-up', 'not yet']) assert.ok(found.includes(m), m);
});

test('findMarkers does not flag "todos" or "laterally"', () => {
  assert.deepEqual(findMarkers('the todos app moves laterally'), []);
});

test('findClaims detects completion claims and drops sub-phrases', () => {
  assert.deepEqual(findClaims('All acceptance criteria met, tests pass.'), ['all acceptance criteria met', 'tests pass']);
  assert.deepEqual(findClaims('We discussed the design.'), []);
});

// ---------- verdicts ----------
test('PASS when every criterion has linked evidence', () => {
  const r = audit(snap({ comments: fullEvidence }));
  assert.equal(r.verdict, 'PASS', JSON.stringify(r.findings));
  assert.equal(r.counts.proven, 3);
});

test('HOLD when one criterion has no evidence', () => {
  const r = audit(snap({ comments: fullEvidence.slice(0, 2) }));
  assert.equal(r.verdict, 'HOLD');
  assert.equal(r.criteria[2].status, 'missing');
});

test('HOLD when there is no acceptance criteria section', () => {
  const r = audit(snap({ description: doc(p('Just do it.')) }));
  assert.equal(r.verdict, 'HOLD');
  assert.equal(r.findings[0].code, 'NO_AC_SECTION');
});

test('HOLD when the section exists but is empty', () => {
  const r = audit(snap({ description: doc(h(2, 'Acceptance criteria'), p('see chat')) }));
  assert.equal(r.findings[0].code, 'EMPTY_AC_SECTION');
});

test('HOLD on null description and empty snapshot without throwing', () => {
  assert.equal(audit({}).verdict, 'HOLD');
  assert.equal(audit(snap({ description: null })).verdict, 'HOLD');
});

test('unticked checkbox keeps HOLD even with evidence', () => {
  const d = doc(h(2, 'Acceptance criteria'), tasks(task(false, 'Export works ', link('demo', 'https://x.example/demo'))));
  const r = audit(snap({ description: d }));
  assert.equal(r.verdict, 'HOLD');
  assert.match(r.criteria[0].problems.join(), /not ticked/);
});

test('evidence written inline in the criterion counts', () => {
  const d = doc(h(2, 'Acceptance criteria'), tasks(task(true, 'Export works ', link('demo', 'https://x.example/demo'))));
  assert.equal(audit(snap({ description: d })).verdict, 'PASS');
});

test('a comment matching the criterion text (no AC number) is accepted', () => {
  const c = [comment(9, doc(p('Checked: reset link expires after 24 hours ', link('log', 'https://l.example/1'))))];
  const r = audit(snap({ comments: c }));
  assert.equal(r.criteria[1].status, 'proven');
  assert.equal(r.criteria[0].status, 'missing');
});

test('a comment with AC reference but no link is not evidence', () => {
  const r = audit(snap({ comments: [comment(1, doc(p('AC1 done, trust me')))] }));
  assert.equal(r.criteria[0].status, 'missing');
});

test('segment matching maps each link to the right criterion', () => {
  const c = [comment(1, doc(ul(li('AC1 ', link('a', 'https://e.example/a')), li('AC3 ', link('c', 'https://e.example/c')))))];
  const r = audit(snap({ comments: c }));
  assert.deepEqual(r.criteria.map((x) => x.evidence.map((e) => e.ref)), [['https://e.example/a'], [], ['https://e.example/c']]);
});

test('fallback: AC numbers in one paragraph, link in another', () => {
  const c = [comment(1, doc(p('Covers AC1 and AC2.'), p(link('PR', 'https://git.example/pr/7'))))];
  const r = audit(snap({ comments: c }));
  assert.equal(r.criteria[0].status, 'proven');
  assert.equal(r.criteria[1].status, 'proven');
  assert.equal(r.criteria[2].status, 'missing');
});

test('remote link titled with an AC number is evidence', () => {
  const r = audit(snap({ comments: fullEvidence.slice(0, 2), remoteLinks: [{ id: 5, url: 'https://ci.example/9', title: 'AC3 audit log query' }] }));
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.criteria[2].evidence[0].kind, 'remote-link');
});

test('attachment named after an AC is evidence', () => {
  const r = audit(snap({ comments: fullEvidence.slice(0, 2), attachments: [{ id: 1, filename: 'ac3_screenshot.png' }] }));
  assert.equal(r.criteria[2].status, 'proven');
});

test('screenshot (media) in a comment counts as evidence', () => {
  const c = [...fullEvidence.slice(0, 2), comment(4, doc(p('AC3 screenshot below'), media()))];
  assert.equal(audit(snap({ comments: c })).verdict, 'PASS');
});

test('TODO in the description forces HOLD', () => {
  const d = doc(...baseDesc.content, p('TODO: rate limiting'));
  const r = audit(snap({ description: d, comments: fullEvidence }));
  assert.equal(r.verdict, 'HOLD');
  assert.ok(r.findings.some((f) => f.code === 'OPEN_MARKER' && f.marker === 'TODO'));
});

test('struck-through TODO does not block', () => {
  const d = doc(...baseDesc.content, p(t('TODO: rate limiting', [{ type: 'strike' }])));
  assert.equal(audit(snap({ description: d, comments: fullEvidence })).verdict, 'PASS');
});

test('"will fix later" in a comment forces HOLD', () => {
  const c = [...fullEvidence, comment(7, doc(p('Edge cases I will fix later.')))];
  assert.equal(audit(snap({ comments: c })).verdict, 'HOLD');
});

test('unbacked claim "tests pass" forces HOLD while criteria lack evidence', () => {
  const bad = audit(snap({ comments: [...fullEvidence.slice(0, 1), comment(8, doc(p('All tests pass, ready to close.')))] }));
  assert.equal(bad.verdict, 'HOLD');
  assert.ok(bad.findings.some((f) => f.code === 'UNBACKED_CLAIM'));
});

test('unbacked claim is only a warning once every criterion has evidence', () => {
  const r = audit(snap({ comments: [comment(8, doc(p('All acceptance criteria met. Ready to close.'))), ...fullEvidence] }));
  assert.equal(r.verdict, 'PASS');
  assert.ok(r.findings.some((f) => f.code === 'CLAIM_WITHOUT_OWN_LINK' && f.severity === 'warning'));
});

test('a claim with its own link is backed', () => {
  const ok = audit(snap({ comments: [...fullEvidence, comment(8, doc(p('All tests pass: ', link('run', 'https://ci.example/r/2'))))] }));
  assert.equal(ok.verdict, 'PASS');
  assert.equal(ok.claims[0].backed, true);
});

test('comments written by the app itself are ignored', () => {
  const c = [...fullEvidence, comment(99, doc(p('TODO list from Receipts')), { fromApp: true })];
  assert.equal(audit(snap({ comments: c })).verdict, 'PASS');
});

test('open "is blocked by" link forces HOLD; open "relates to" is only a warning', () => {
  const blocked = audit(snap({ comments: fullEvidence, issueLinks: [{ key: 'RCP-9', relation: 'is blocked by', status: 'In Progress', statusCategory: 'indeterminate' }] }));
  assert.equal(blocked.verdict, 'HOLD');
  const relates = audit(snap({ comments: fullEvidence, issueLinks: [{ key: 'RCP-9', relation: 'relates to', status: 'To Do', statusCategory: 'new' }] }));
  assert.equal(relates.verdict, 'PASS');
  assert.equal(relates.counts.warnings, 1);
});

test('open subtask forces HOLD', () => {
  const r = audit(snap({ comments: fullEvidence, subtasks: [{ key: 'RCP-2', status: 'To Do', statusCategory: 'new' }] }));
  assert.equal(r.verdict, 'HOLD');
});

test('criterion that names a linked Done issue is proven by it; a not-done one is not', () => {
  const d = doc(h(2, 'Acceptance criteria'), ul(li('Backend from RCP-5 is live')));
  const done = audit(snap({ description: d, issueLinks: [{ key: 'RCP-5', relation: 'relates to', status: 'Done', statusCategory: 'done' }] }));
  assert.equal(done.verdict, 'PASS');
  const open = audit(snap({ description: d, issueLinks: [{ key: 'RCP-5', relation: 'relates to', status: 'In Review', statusCategory: 'indeterminate' }] }));
  assert.match(open.criteria[0].problems.join(), /RCP-5, which is In Review/);
});

test('"UTF-8" or "SHA-256" in a criterion is not treated as an issue key', () => {
  const d = doc(h(2, 'Acceptance criteria'), ul(li('Files use UTF-8 and SHA-256 ', link('spec', 'https://s.example/'))));
  assert.equal(audit(snap({ description: d })).verdict, 'PASS');
});

test('audit is deterministic: same input gives identical output', () => {
  const a = audit(snap({ comments: fullEvidence }));
  const b = audit(JSON.parse(JSON.stringify(snap({ comments: fullEvidence }))));
  assert.equal(canonicalize(a), canonicalize(b));
});

// ---------- receipts ----------
test('canonicalize sorts keys and ignores undefined', () => {
  assert.equal(canonicalize({ b: 1, a: [2, { d: undefined, c: 3 }] }), '{"a":[2,{"c":3}],"b":1}');
});

test('receipt verifies, and any edit breaks the hash', () => {
  const s = snap({ comments: fullEvidence });
  const rc = buildReceipt(audit(s), s, { generatedAt: '2026-12-19T00:00:00Z', generatedBy: 'u1', via: 'test' });
  assert.equal(verifyReceipt(rc), true);
  assert.equal(receiptStatus(rc, s), 'valid');
  assert.equal(receiptStatus({ ...rc, verdict: 'HOLD' }, s), 'tampered');
});

test('receipt becomes stale when a comment is added, but not when status or app comments change', () => {
  const s = snap({ comments: fullEvidence });
  const rc = buildReceipt(audit(s), s, { generatedAt: 'x' });
  assert.equal(receiptStatus(rc, { ...s, status: 'Done', statusCategory: 'done' }), 'valid');
  assert.equal(receiptStatus(rc, { ...s, comments: [...fullEvidence, comment(50, doc(p('note')), { fromApp: true })] }), 'valid');
  assert.equal(receiptStatus(rc, { ...s, comments: [...fullEvidence, comment(51, doc(p('note')))] }), 'stale');
});

test('inputHash ignores the order of remote links', () => {
  const r1 = [{ id: 1, url: 'https://a', title: 'A' }, { id: 2, url: 'https://b', title: 'B' }];
  assert.equal(inputHash(snap({ remoteLinks: r1 })), inputHash(snap({ remoteLinks: [...r1].reverse() })));
});

test('gate allows only a valid PASS receipt', () => {
  const sPass = snap({ comments: fullEvidence });
  const sHold = snap({ comments: [] });
  assert.equal(gate(null, sPass).allow, false);
  assert.equal(gate(buildReceipt(audit(sHold), sHold, {}), sHold).allow, false);
  assert.equal(gate(buildReceipt(audit(sPass), sPass, {}), sPass).allow, true);
  const stale = buildReceipt(audit(sPass), sPass, {});
  assert.equal(gate(stale, { ...sPass, comments: fullEvidence.slice(0, 1) }).status, 'stale');
});

// ---------- snapshot ----------
test('toSnapshot normalizes Jira REST v3 shapes', () => {
  const issue = {
    id: '100', key: 'RCP-1',
    fields: {
      summary: 'S', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, description: baseDesc,
      comment: { comments: [{ id: '1', author: { displayName: 'Ann', accountType: 'atlassian' }, body: doc(p('hi')) }, { id: '2', author: { displayName: 'Receipts', accountType: 'app' }, body: doc(p('x')) }] },
      attachment: [{ id: '7', filename: 'ac1.png' }],
      issuelinks: [{ type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'RCP-3', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } } }],
      subtasks: [{ key: 'RCP-4', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } }],
    },
  };
  const s = toSnapshot(issue, [{ id: 3, object: { url: 'https://ci', title: 'AC2 run' } }]);
  assert.equal(s.comments[1].fromApp, true);
  assert.deepEqual(s.issueLinks[0], { key: 'RCP-3', relation: 'is blocked by', status: 'To Do', statusCategory: 'new' });
  assert.equal(s.remoteLinks[0].title, 'AC2 run');
  assert.equal(s.subtasks[0].statusCategory, 'done');
});

// ---------- link labels ----------
test('extractLinkLabels keeps the text the author wrote for each link', () => {
  const d = doc(p(link('PR #12', 'https://git.example/pr/12'), ' and https://bare.example/x ', link('https://same.example', 'https://same.example')));
  assert.deepEqual(extractLinkLabels(d), { 'https://git.example/pr/12': 'PR #12' });
});

test('evidence from a comment carries the link text as its title', () => {
  const r = audit(snap({ comments: fullEvidence }));
  assert.equal(r.criteria[0].evidence[0].title, 'test run');
  assert.equal(r.criteria[1].evidence[0].title, 'PR #12');
  assert.equal(r.criteria[2].evidence[0].title, '');
});
