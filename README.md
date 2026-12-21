# Receipts for Jira

**Done means shown.**

Demo video (4:25, narrated with a synthetic voice): https://youtu.be/CfBudwxxjQk

![The Done gate refusing a HOLD work item](docs/screenshots/done-blocked.png)

People and AI coding agents often move Jira work items to Done with comments like "tests pass", "fixed in PR" or "all acceptance criteria met", and the evidence behind them often goes unchecked. To ship with confidence, each acceptance criterion needs to be connected to something you can open: a pull request, a CI run, a screenshot, a linked work item. Receipts for Jira matches each acceptance criterion to linked evidence, checks common completion claims, issues a hashed receipt, and, once an admin adds its workflow rule, can block the Done transition until the receipt says PASS.

It is a Forge app for Jira with:

| Part | Forge module | What it does |
|---|---|---|
| Audit engine | (plain JS, `src/engine`) | Deterministic audit. No AI model decides the verdict. |
| Issue panel | `jira:issuePanel` (UI Kit) | Per-criterion table with evidence links, verdict, blockers, "Run audit", "Comment missing evidence", receipt history, and "Create sample work items" for a first try. |
| Done gate | `jira:workflowValidator` | Refuses a transition unless the work item has a current, untampered PASS receipt. |
| Receipts Auditor | `rovo:agent` + 3 `action` modules | Rovo agent that audits, explains HOLD reasons in plain words and, after the user confirms, posts the missing-evidence list as a comment. |
| MCP server | `rovo:mcp` | Exposes `audit-issue` and `get-receipt` to external MCP clients (any MCP-compatible coding agent or IDE), so a coding agent can check before it claims a task is done. |
| Agent skill | `skills/receipts-for-jira/SKILL.md` | Open-source skill file that tells third-party agents when and how to use the tools. |

![Architecture: one deterministic engine behind the issue panel, the Done gate, the Rovo agent and the MCP tools](docs/architecture.png)

## Would this edit still pass?

Open a sample with a current PASS. Select **Preview edit to AC2**, change the wording and choose **Check impact**. The panel compares the proposed line with the saved receipt. For example, tightening a reset link's lifetime from 24 hours to 15 minutes leaves the delivery and logging checks intact. The old expiry test needs review.

The preview runs the same engine on a copy. It rechecks the receipt and your access to the issue. It does not update the work item, add a comment or issue a receipt. It supports a single plain-text line up to 240 characters. Close the preview to return to the saved decision.

Run the [nine-case replay](scripts/check-edit.mjs) locally with `node scripts/check-edit.mjs`. For each position in a bullet, numbered or task list it checks the preview against an actual edit, adds a new assertion and withdraws it. The saved PASS must survive preview, the edit must block, the new assertion must pass and its removal must block again.

## Try a requirement change

A receipt can become stale even when the new audit looks green. Try changing the meaning of AC2 on a passing sample, leaving the original AC2 comment in place.

1. Reopen Receipts. The panel lists the changed criterion and labels its earlier evidence as excluded.
2. Run the audit twice. The outcome stays on HOLD. Repeating the audit cannot refresh the old assertion.
3. Check what the test actually covers. After review, post a new comment naming AC2 with a link to the relevant test. The next audit can accept the new assertion. Other unchanged criteria keep their evidence.

The comparison uses the latest recorded snapshot, position and wording, and Jira source identities. It cannot infer edits made and undone between audits. Older receipts can only provide the identities they originally recorded. Source history covers continuously visible objects. Deleting and recreating an object can give it a new identity. A new comment referencing the same URL is an explicit reassertion. Reviewers must check the linked content themselves. The MCP audit result includes changes and separates prior evidence from current evidence. No new permissions are required.

## Try it in about a minute (no terminal)

1. Install the app with the installation link (see `INSTALL_LINK.txt` or the Devpost page) on a Jira Cloud site where you are an admin, product Jira.
2. Create a new task with just a summary in a test project. Click the apps icon next to the title (or "..." > Apps) and choose **Receipts**. The panel stays on that work item from then on.
3. The work item has no acceptance criteria yet, so the panel offers **Create sample work items**. Click it. It creates four work items in this project, labelled `receipts-sample`, and lists their keys. Clicking it again creates nothing new.
4. Open "Receipts sample: Make receipts searchable with JQL" and open the Receipts panel: **HOLD**, with one row per criterion and the reasons (a TODO, an unticked box, a claim with no link, an open blocker).
5. Open "Receipts sample: Show the link text for evidence in the issue panel", open the panel and click **Run audit**: **PASS**, with a receipt hash and history.
6. Optional: "Receipts sample: Block Done without a PASS receipt" shows the HOLD to PASS flow. Its description contains a two-line comment to paste; after you add it, the old receipt shows as **stale**, and **Run audit** gives PASS.

The sample evidence links point to real pages in this repository (pull request #1, its CI runs, code and test permalinks).

## What the audit checks

For one work item, the engine reads the description, comments, attachments, remote links, issue links and subtasks, then:

1. **Finds the acceptance criteria**: list items or checkboxes under a heading (or bold line) called "Acceptance criteria", "Definition of Done" or "AC". They are numbered AC1, AC2, ...
2. **Finds evidence for each criterion**:
   - a link or file inside the criterion itself;
   - a comment that names the criterion (`AC2: <link>`) or repeats its wording, and contains a link, smart card or file;
   - a remote link (pull request, CI run) whose title names the criterion;
   - an attachment whose file name names the criterion (`ac2-screenshot.png`);
   - a linked work item named in the criterion, if that item is Done.
   - For predictable matching, use one labelled evidence line per requirement. A shared report can be labelled AC1 and AC2 on the same line. Numbers in URL paths are ignored. Matching is structural and can misread negation or ambiguous prose.
3. **Flags open work**: TODO, FIXME, TBD, WIP, XXX, HACK, "later", "follow-up", "not yet", "temporary" in the description or human comments (struck-through text is ignored).
4. **Checks claims**: comments that say "tests pass", "fixed in", "merged", "deployed", "all acceptance criteria met" and similar. A claim with no link of its own blocks while any criterion lacks evidence.
5. **Checks dependencies**: open subtasks and open "is blocked by" / "depends on" links block; other open links are warnings.
6. **Verdict**: PASS when nothing blocks, otherwise HOLD, with one line per reason.

### What it does not check

Receipts checks that evidence **exists** and is **linked** to each criterion. It does not open links, run tests or judge whether the evidence is correct. A person or agent can still link the wrong thing; the receipt makes that visible and attributable instead of silent.

### Where data goes

The app runs on Forge with no external backend and makes no outbound HTTP calls. Receipts stay in Forge app storage, with a short summary in an issue property. Audit results leave Atlassian only through the MCP tools, and only after a site admin enables them and a user authorizes an MCP client with OAuth 2.1; the tools see only work items that user can see. See `PRIVACY.md`.

## Receipts

A receipt is canonical JSON (sorted keys) with:
- the verdict, the criteria and the evidence matched to each;
- `inputHash`: SHA-256 of the audited content (description, human comments, attachments, remote links, linked items). The work item's own status and the app's own comments are excluded, so moving to Done does not invalidate the receipt, but any new comment, edit or link does;
- `prevHash`: the hash of the previous receipt for that work item (a simple chain);
- `receiptHash`: SHA-256 of all of the above.

Receipts are stored in Forge app storage (users cannot edit it) and mirrored as the `receipts-for-jira` issue property. Statuses: `valid`, `stale` (content changed since the audit), `tampered` (hash mismatch), `none`. The app stores no separate reviewer account ID. Text and URLs in evidence can contain personal data. See [the data policy](PRIVACY.md).

### Concurrent reviews and restricted comments

Every recording starts by resolving the work item ID as the caller. A conditional Forge storage write reserves that work item for the current review. The app reloads Jira inside the reservation. A concurrent caller gets a retry message and does not issue a receipt. The reservation is released after the write, with a five-minute expiry for interrupted requests. An expired key may take longer to clear. The latest receipt, its history and the private source age index are saved in one transaction. The Jira issue property is a separate mirror. The workflow rule reads the Forge record.

A previously observed source can disappear from a reviewer's view. The app remembers its original review number using a digest of its identity. If the source returns after a requirement changed, it stays old. A new review comment gets a new identity. A reader whose snapshot differs from the saved one sees a stale receipt summary without the saved URLs or findings. The live panel still evaluates the current visible content. This cannot date an assertion that was never present in a recorded review.

## Full setup (judges and testers)

You need a Jira Cloud site where you are an admin. For the Rovo agent, the site needs Rovo (Forge demo sites from `forge site provision` and paid plans have it; free developer sites do not).

1. Open the installation link (see `INSTALL_LINK.txt` or the Devpost submission) and install on your site, product Jira.
2. **Issue panel**: open any work item, click the apps icon next to the title (or "..." > Apps) and choose **Receipts**. On a work item without acceptance criteria, **Create sample work items** sets up the demo data (see above).
3. **Done gate** (manual step 1): in a company-managed project, open Project settings > Workflows > Edit workflow, select the transition into Done, add rule > Validate details > **Receipts PASS required** > Add, then Update workflow. Jira does not add workflow rules automatically when an app is installed. If you uninstall and reinstall the app, the rule shows as "Unavailable rule": delete it and add it again.
4. **Rovo agent**: Ask Rovo > change agent > search **Receipts Auditor**.
5. **MCP** (manual step 2): Atlassian Administration > Apps > Sites > your site > Connected apps > Receipts for Jira > Tools > Enable tools (external MCP access is off by default). Then add `https://mcp.atlassian.com/forge/50108e6f-ea2c-4009-be0b-21cac661310c` to an MCP client and sign in with OAuth. The production tools are named `audit-issue` and `get-receipt` (development builds add a `_development` suffix). Input: `issueKey`. `scripts/mcp-client-demo.mjs` is a minimal client built on the official MCP SDK.
6. **Demo data from the command line** (optional; the panel button does the same): `JIRA_SITE=https://<site>.atlassian.net JIRA_EMAIL=<you> JIRA_API_TOKEN=<token> node scripts/seed-demo.mjs <PROJECTKEY>` creates three work items (one PASS, one HOLD, one HOLD that you can turn into PASS with `--evidence <KEY>`). Their evidence links are real: pull request #1 of this repository, its CI runs, and permalinks to the code and tests.

## Demo flow

1. Open "Block Done without a PASS receipt". Its last comment says "All acceptance criteria met. Tests pass. Ready to close." The panel says **HOLD**: AC1 links to the code, AC2 and AC3 have no evidence, and the claim is unbacked.
2. Try to move it to Done. Jira refuses: *"Receipts for Jira: Latest receipt is HOLD. AC2: no linked evidence ..."*.
3. Add the evidence: paste the two-line comment from the sample's description (or run the seed script with `--evidence <KEY>`). The live check passes, and the panel marks the recorded receipt **stale**.
4. Run the audit again: **PASS**, new receipt hash. The Done transition now goes through.
5. On "Make receipts searchable with JQL", ask the Receipts Auditor in Rovo "Why is this work item on HOLD?" It explains each blocker; "Post the missing evidence list" writes it as a comment after you confirm.
6. From an MCP client, call `audit-issue` and `get-receipt` with the same keys.

## Develop

```
npm install
npm test                 # unit tests (engine, preview and sample work items, node --test)
forge lint
forge deploy -e development
forge install --site <site>.atlassian.net --product jira -e development
```

Layout:

```
manifest.yml
src/engine/adf.js        ADF parsing (criteria, links, media, segments)
src/engine/audit.js      the audit rules and verdict
src/engine/receipt.js    canonical JSON, SHA-256, stale/tamper checks, gate
src/engine/snapshot.js   Jira REST v3 -> plain snapshot
src/service.js           Jira REST + Forge storage
src/samples.js           "Create sample work items": plan, project scope, idempotency
src/index.js             resolver, Rovo actions / MCP tools, workflow validator
src/frontend/index.jsx   issue panel (UI Kit)
resources/agent/prompt.txt  Rovo agent prompt
skills/receipts-for-jira/SKILL.md
scripts/seed-demo.mjs, scripts/mcp-client-demo.mjs
test/*.test.js
docs/architecture.html   source of docs/architecture.png
```

Permissions: `read:jira-work`, `write:jira-work` (the issue property, the optional comment and the optional sample work items), `storage:app`. All interactive reads (issue panel, Rovo actions, MCP tools) run as the requesting user (`asUser`), so the app never shows a work item the user cannot see, and sample work items are created as that user. The workflow validator runs as the app because Jira calls it without a user context. The issue property and the missing-evidence comment are written as the app (after a read as the user), so the app's own comment can be left out of the receipt hash.

## How this was built

Built during the Codegeist 2026 submission period. The code was written with the help of AI coding assistants under the direction of the author, who chose the product, reviewed the design and is responsible for the result. The app itself uses no AI model to reach a verdict; the Rovo agent only explains the deterministic result.

## License

MIT
