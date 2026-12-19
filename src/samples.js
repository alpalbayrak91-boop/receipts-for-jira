// Sample work items, so a first-time user can see HOLD and PASS without
// running a script. The plan is pure data and the orchestrator talks to Jira
// only through the `ops` it is given, so the project scope and the
// idempotency rules are unit-tested without Forge.

export const SAMPLE_LABEL = 'receipts-sample';
export const SUMMARY_PREFIX = 'Receipts sample: ';

// Real evidence from the public repository: a merged pull request, its CI
// runs, and permalinks to the code and tests at the merge commit.
const REPO = 'https://github.com/alpalbayrak91-boop/receipts-for-jira';
const MERGE = 'be5d92e62ab2b5d144117fde646e74c69e00f6d4';
export const EVIDENCE = {
  pr: `${REPO}/pull/1`,
  prCi: `${REPO}/actions/runs/50460225226`,
  mainCi: `${REPO}/actions/runs/50460276370`,
  labelTests: `${REPO}/blob/${MERGE}/test/engine.test.js#L315-L325`,
  gateCode: `${REPO}/blob/${MERGE}/src/index.js#L86`,
  gateTests: `${REPO}/blob/${MERGE}/test/engine.test.js#L285`,
  blockedShot: `${REPO}/blob/main/docs/screenshots/done-blocked.png`,
};

/** The comment a user adds to turn the "HOLD, then PASS" sample into PASS. */
export const EVIDENCE_COMMENT_TEXT = `AC2: ${EVIDENCE.blockedShot}\nAC3: ${EVIDENCE.gateTests}`;

// ---- ADF helpers ----
const t = (text, marks) => (marks ? { type: 'text', text, marks } : { type: 'text', text });
const a = (text, href) => t(text, [{ type: 'link', attrs: { href } }]);
const p = (...c) => ({ type: 'paragraph', content: c.map((x) => (typeof x === 'string' ? t(x) : x)) });
const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const ul = (...items) => ({ type: 'bulletList', content: items.map((i) => ({ type: 'listItem', content: [p(i)] })) });
const tasks = (...items) => ({
  type: 'taskList',
  attrs: { localId: 'sample-tl' },
  content: items.map(([done, text], i) => ({ type: 'taskItem', attrs: { localId: `sample-ti-${i}`, state: done ? 'DONE' : 'TODO' }, content: [t(text)] })),
});
const doc = (...c) => ({ type: 'doc', version: 1, content: c });

/** Choose a standard (non-subtask) issue type, preferring Task, then Story. */
export function pickIssueType(types) {
  const list = (Array.isArray(types) ? types : []).filter((x) => x && x.id && !x.subtask);
  return list.find((x) => /^task$/i.test(x.name)) || list.find((x) => /^story$/i.test(x.name)) || list[0] || null;
}

/**
 * The sample work items for one project. Every issue carries the same project
 * id; links and comments refer only to issues in this plan.
 */
export function buildSamplePlan(projectId, issueTypeId) {
  const fields = (summary, description) => ({
    project: { id: String(projectId) },
    issuetype: { id: String(issueTypeId) },
    summary: SUMMARY_PREFIX + summary,
    description,
    labels: [SAMPLE_LABEL],
  });
  return {
    issues: [
      {
        ref: 'pass',
        expect: 'PASS',
        fields: fields(
          'Show the link text for evidence in the issue panel',
          doc(
            p('Evidence links should read like "PR #12", not like a raw URL.'),
            h(2, 'Acceptance criteria'),
            ul('The panel shows the link text for evidence links', 'Unit tests cover link text extraction', 'CI is green on main after the merge'),
          ),
        ),
        comments: [
          doc(p('AC1: implemented in ', a('PR #1', EVIDENCE.pr))),
          doc(p('AC2: ', a('new unit tests', EVIDENCE.labelTests))),
          doc(p('AC3: ', a('CI run on main', EVIDENCE.mainCi))),
          doc(p('Merged, tests pass: ', a('CI run on the PR', EVIDENCE.prCi))),
        ],
      },
      {
        ref: 'blocker',
        expect: 'open dependency',
        fields: fields('Decide the JQL property name for receipts', doc(p('Pick a stable name before it is indexed.'))),
        comments: [],
      },
      {
        ref: 'hold',
        expect: 'HOLD',
        fields: fields(
          'Make receipts searchable with JQL',
          doc(
            p('Leads want a filter of everything that is HOLD.'),
            h(2, 'Acceptance criteria'),
            tasks([true, 'The receipt verdict is indexed as an entity property'], [true, 'A JQL filter returns all HOLD work items'], [false, 'The README documents the JQL syntax']),
            p('TODO: confirm the property name.'),
          ),
        ),
        comments: [
          doc(p('AC1 started in ', a('the receipt code', EVIDENCE.gateCode))),
          doc(p('Fixed in the latest build, tests pass. Ready to close.')),
        ],
      },
      {
        ref: 'holdThenPass',
        expect: 'HOLD, then PASS once you add the evidence comment',
        fields: fields(
          'Block Done without a PASS receipt',
          doc(
            p('Nobody, human or agent, should close a work item without evidence.'),
            h(2, 'Acceptance criteria'),
            ul('The Done transition is refused while the latest receipt is HOLD', 'The error message names the missing evidence', 'Unit tests cover the gate'),
            h(2, 'Try it'),
            p('Run the audit in the Receipts panel: HOLD. Then add this comment and run the audit again: PASS.'),
            { type: 'codeBlock', content: [t(EVIDENCE_COMMENT_TEXT)] },
          ),
        ),
        comments: [
          doc(p('AC1 implemented in ', a('validateDone', EVIDENCE.gateCode))),
          doc(p('All acceptance criteria met. Tests pass. Ready to close.')),
        ],
      },
    ],
    // "hold" is blocked by "blocker".
    links: [{ type: 'Blocks', inward: 'blocker', outward: 'hold' }],
  };
}

const STALE_CREATING_MS = 2 * 60 * 1000;

function isLabelsError(e) {
  return /labels/i.test(String((e && e.message) || e));
}

/**
 * Create the sample work items in one project, at most once.
 *
 * ops (all scoped by the caller to this project and to the requesting user):
 *   issueTypes(projectId) -> [{id, name, subtask}]
 *   findSamples(projectId) -> [{key, summary}]   (issues labelled SAMPLE_LABEL)
 *   createIssue({fields}) -> {key}
 *   addComment(key, adf)
 *   linkIssues({type, inwardKey, outwardKey})
 * store: {get(key), set(key, value)} (Forge app storage in production)
 */
export async function createSamples({ projectId, ops, store, now = Date.now() }) {
  if (!/^\d+$/.test(String(projectId || ''))) throw new Error('Could not tell which project this work item belongs to.');
  const markerKey = `samples-${projectId}`;
  const marker = await store.get(markerKey);
  if (marker && (marker.state === 'done' || marker.state === 'partial')) {
    return { created: false, items: marker.items || [], message: 'Sample work items already exist in this project.' };
  }
  if (marker && marker.state === 'creating' && now - Date.parse(marker.at) < STALE_CREATING_MS) {
    return { created: false, items: [], message: 'Sample work items are being created. Refresh the panel in a minute.' };
  }
  const existing = await ops.findSamples(String(projectId));
  if (existing.length > 0) {
    const items = existing.map((x) => ({ key: x.key, summary: x.summary }));
    await store.set(markerKey, { state: 'done', at: new Date(now).toISOString(), items });
    return { created: false, items, message: 'Sample work items already exist in this project.' };
  }

  await store.set(markerKey, { state: 'creating', at: new Date(now).toISOString() });
  const type = pickIssueType(await ops.issueTypes(String(projectId)));
  if (!type) {
    await store.set(markerKey, null);
    throw new Error('This project has no standard issue type to create sample work items with.');
  }
  const plan = buildSamplePlan(projectId, type.id);
  const keys = {};
  const items = [];
  const warnings = [];
  try {
    for (const issue of plan.issues) {
      let created;
      try {
        created = await ops.createIssue({ fields: issue.fields });
      } catch (e) {
        // Some projects keep the Labels field off the create screen.
        if (!isLabelsError(e)) throw e;
        const { labels, ...rest } = issue.fields;
        created = await ops.createIssue({ fields: rest });
      }
      keys[issue.ref] = created.key;
      items.push({ ref: issue.ref, key: created.key, summary: issue.fields.summary, expect: issue.expect });
      for (const body of issue.comments) await ops.addComment(created.key, body);
    }
    for (const l of plan.links) {
      try {
        await ops.linkIssues({ type: l.type, inwardKey: keys[l.inward], outwardKey: keys[l.outward] });
      } catch (e) {
        warnings.push(`Could not link ${keys[l.outward]} to ${keys[l.inward]}: ${(e && e.message) || e}`);
      }
    }
  } catch (e) {
    await store.set(markerKey, { state: 'partial', at: new Date(now).toISOString(), items });
    throw new Error(`Created ${items.length} of ${plan.issues.length} sample work items, then Jira refused: ${(e && e.message) || e}`);
  }
  await store.set(markerKey, { state: 'done', at: new Date(now).toISOString(), items });
  return { created: true, items, warnings, evidenceComment: EVIDENCE_COMMENT_TEXT };
}
