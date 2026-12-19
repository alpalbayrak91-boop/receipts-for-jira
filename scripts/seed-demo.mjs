#!/usr/bin/env node
// Creates the three demo work items used in the Receipts for Jira demo.
// Usage:
//   JIRA_SITE=https://your-site.atlassian.net JIRA_EMAIL=you@example.com JIRA_API_TOKEN=... \
//   node scripts/seed-demo.mjs PROJECTKEY
// Optional: node scripts/seed-demo.mjs PROJECTKEY --evidence ISSUE-KEY  (adds the missing evidence to the HOLD->PASS item)

const site = process.env.JIRA_SITE;
const email = process.env.JIRA_EMAIL;
const token = process.env.JIRA_API_TOKEN;
if (!site || !email || !token) {
  console.error('Set JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN.');
  process.exit(1);
}
const project = process.argv[2] || 'RCP';
const auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');

async function jira(method, path, body) {
  const res = await fetch(site + path, {
    method,
    headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

// ---- ADF helpers ----
const t = (text, marks) => (marks ? { type: 'text', text, marks } : { type: 'text', text });
const a = (text, href) => t(text, [{ type: 'link', attrs: { href } }]);
const p = (...c) => ({ type: 'paragraph', content: c.map((x) => (typeof x === 'string' ? t(x) : x)) });
const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const ul = (...items) => ({ type: 'bulletList', content: items.map((i) => ({ type: 'listItem', content: [p(i)] })) });
let localId = 0;
const tasks = (...items) => ({
  type: 'taskList',
  attrs: { localId: `tl-${++localId}` },
  content: items.map(([done, text]) => ({ type: 'taskItem', attrs: { localId: `ti-${++localId}`, state: done ? 'DONE' : 'TODO' }, content: [t(text)] })),
});
const doc = (...c) => ({ type: 'doc', version: 1, content: c });

const DEMO = 'https://example.com/demo';

async function createIssue(summary, description, type = 'Story') {
  const out = await jira('POST', '/rest/api/3/issue', {
    fields: { project: { key: project }, summary, description, issuetype: { name: type } },
  });
  return out.key;
}
const comment = (key, body) => jira('POST', `/rest/api/3/issue/${key}/comment`, { body });

async function seed() {
  // 1) Will PASS: every criterion has linked evidence.
  const k1 = await createIssue(
    'Password reset email',
    doc(
      p('Users who forget their password can request a reset email.'),
      h(2, 'Acceptance criteria'),
      ul('Reset email is sent within one minute of the request', 'Reset link expires after 24 hours', 'Every reset is written to the audit log'),
    ),
  );
  await comment(k1, doc(p('AC1: delivery timing test ', a('CI run #1842', `${DEMO}/ci/runs/1842`))));
  await comment(k1, doc(p('AC2: expiry covered in ', a('PR #311', `${DEMO}/repo/pull/311`))));
  await comment(k1, doc(p('AC3: audit log query result ', a('log query', `${DEMO}/logs/query/reset-events`))));
  await comment(k1, doc(p('All tests pass: ', a('pipeline 1842', `${DEMO}/ci/pipelines/1842`))));

  // 2) Will HOLD: unticked box, TODO, unbacked claim, open blocker.
  const blocker = await createIssue('Currency rounding rules for exports', doc(p('Decide rounding for multi-currency totals.')), 'Task');
  const k2 = await createIssue(
    'Export invoices to CSV',
    doc(
      p('Finance needs a CSV export of invoices for month-end close.'),
      h(2, 'Acceptance criteria'),
      tasks([true, 'Export button on the invoice list downloads a CSV'], [true, 'CSV columns match the finance template'], [false, 'Totals are rounded per the currency rules']),
      p('TODO: confirm rounding with finance.'),
    ),
  );
  await comment(k2, doc(p('AC1 works, see ', a('screen recording', `${DEMO}/recordings/csv-export`))));
  await comment(k2, doc(p('Fixed in the latest build, tests pass. Ready to close.')));
  await jira('POST', '/rest/api/3/issueLink', { type: { name: 'Blocks' }, inwardIssue: { key: blocker }, outwardIssue: { key: k2 } });

  // 3) HOLD first, PASS after evidence is added (the demo flow).
  const k3 = await createIssue(
    'Rate-limit login attempts',
    doc(
      p('Stop brute-force attacks on the login form.'),
      h(2, 'Acceptance criteria'),
      ul('After 5 failed attempts the account is locked for 15 minutes', 'Locked users see a clear message with the unlock time', 'Security team is alerted on repeated lockouts'),
    ),
  );
  await comment(k3, doc(p('AC1 implemented in ', a('PR #402', `${DEMO}/repo/pull/402`))));
  await comment(k3, doc(p('All acceptance criteria met. Tests pass. Ready to close.')));

  console.log(JSON.stringify({ pass: k1, hold: k2, holdThenPass: k3, blocker }, null, 2));
}

async function addEvidence(key) {
  await comment(
    key,
    doc(
      { type: 'bulletList', content: [
        { type: 'listItem', content: [p('AC2: lockout message screenshot ', a('screenshot', `${DEMO}/screens/lockout-message.png`))] },
        { type: 'listItem', content: [p('AC3: alert rule and test alert ', a('alert run', `${DEMO}/alerts/lockout-test`))] },
      ] },
    ),
  );
  console.log(`Evidence for AC2 and AC3 added to ${key}.`);
}

const i = process.argv.indexOf('--evidence');
(i > 0 ? addEvidence(process.argv[i + 1]) : seed()).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
