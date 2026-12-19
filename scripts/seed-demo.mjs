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

// Real evidence from this repository: a merged pull request, its CI runs,
// and permalinks to the code and tests at the merge commit.
const REPO = 'https://github.com/alpalbayrak91-boop/receipts-for-jira';
const MERGE = 'be5d92e62ab2b5d144117fde646e74c69e00f6d4';
const EV = {
  pr: `${REPO}/pull/1`,
  prCi: `${REPO}/actions/runs/50460225226`,
  mainCi: `${REPO}/actions/runs/50460276370`,
  labelTests: `${REPO}/blob/${MERGE}/test/engine.test.js#L315-L325`,
  labelCode: `${REPO}/blob/${MERGE}/src/engine/adf.js#L71`,
  gateCode: `${REPO}/blob/${MERGE}/src/index.js#L86`,
  gateTests: `${REPO}/blob/${MERGE}/test/engine.test.js#L285`,
  blockedShot: `${REPO}/blob/main/docs/screenshots/done-blocked.png`,
};

async function createIssue(summary, description, type = 'Story') {
  const out = await jira('POST', '/rest/api/3/issue', {
    fields: { project: { key: project }, summary, description, issuetype: { name: type } },
  });
  return out.key;
}
const comment = (key, body) => jira('POST', `/rest/api/3/issue/${key}/comment`, { body });

async function seed() {
  // 1) Will PASS: every criterion has linked evidence (a real merged PR and its CI).
  const k1 = await createIssue(
    'Show the link text for evidence in the issue panel',
    doc(
      p('Evidence links should read like "PR #12", not like a raw URL.'),
      h(2, 'Acceptance criteria'),
      ul('The panel shows the link text for evidence links', 'Unit tests cover link text extraction', 'CI is green on main after the merge'),
    ),
  );
  await comment(k1, doc(p('AC1: implemented in ', a('PR #1', EV.pr))));
  await comment(k1, doc(p('AC2: ', a('new unit tests', EV.labelTests))));
  await comment(k1, doc(p('AC3: ', a('CI run on main', EV.mainCi))));
  await comment(k1, doc(p('Merged, tests pass: ', a('CI run on the PR', EV.prCi))));

  // 2) Will HOLD: unticked box, TODO, unbacked claim, open blocker.
  const blocker = await createIssue('Decide the JQL property name for receipts', doc(p('Pick a stable name before we index it.')), 'Task');
  const k2 = await createIssue(
    'Make receipts searchable with JQL',
    doc(
      p('Leads want a filter of everything that is HOLD.'),
      h(2, 'Acceptance criteria'),
      tasks([true, 'The receipt verdict is indexed as an entity property'], [true, 'A JQL filter returns all HOLD work items'], [false, 'The README documents the JQL syntax']),
      p('TODO: confirm the property name.'),
    ),
  );
  await comment(k2, doc(p('AC1 started in ', a('the receipt code', EV.gateCode))));
  await comment(k2, doc(p('Fixed in the latest build, tests pass. Ready to close.')));
  await jira('POST', '/rest/api/3/issueLink', { type: { name: 'Blocks' }, inwardIssue: { key: blocker }, outwardIssue: { key: k2 } });

  // 3) HOLD first, PASS after evidence is added (the demo flow).
  const k3 = await createIssue(
    'Block Done without a PASS receipt',
    doc(
      p('Nobody, human or agent, should close a work item without evidence.'),
      h(2, 'Acceptance criteria'),
      ul('The Done transition is refused while the latest receipt is HOLD', 'The error message names the missing evidence', 'Unit tests cover the gate'),
    ),
  );
  await comment(k3, doc(p('AC1 implemented in ', a('validateDone', EV.gateCode))));
  await comment(k3, doc(p('All acceptance criteria met. Tests pass. Ready to close.')));

  console.log(JSON.stringify({ pass: k1, hold: k2, holdThenPass: k3, blocker }, null, 2));
}

async function addEvidence(key) {
  await comment(
    key,
    doc({
      type: 'bulletList',
      content: [
        { type: 'listItem', content: [p('AC2: ', a('screenshot of the refused transition', EV.blockedShot))] },
        { type: 'listItem', content: [p('AC3: ', a('gate unit tests', EV.gateTests), ' and ', a('CI run', EV.mainCi))] },
      ],
    }),
  );
  console.log(`Evidence for AC2 and AC3 added to ${key}.`);
}

const i = process.argv.indexOf('--evidence');
(i > 0 ? addEvidence(process.argv[i + 1]) : seed()).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
