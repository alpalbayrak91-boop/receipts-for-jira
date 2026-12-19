---
name: receipts-for-jira
description: Before you move a Jira work item to Done or say "tests pass" / "all acceptance criteria met", get a Receipts audit. Use when closing, resolving or reporting completion of a Jira work item, or when asked whether a work item is really done.
---

# Receipts for Jira

Receipts for Jira is a Forge app. Its MCP server lets coding agents check that every acceptance criterion on a Jira work item has linked evidence before the work is called done. The audit is deterministic: no AI model decides the verdict.

## Connect

MCP server URL:

```
https://mcp.atlassian.com/forge/50108e6f-ea2c-4009-be0b-21cac661310c
```

A site admin must first turn on "Expose tools to MCP-compatible apps" for Receipts for Jira in Atlassian Administration (Apps > Sites > your site > Connected apps > Receipts for Jira). Your client then signs in with OAuth and picks the site.

Most clients take a remote HTTP server entry like this:

```json
{
  "mcpServers": {
    "receipts": {
      "url": "https://mcp.atlassian.com/forge/50108e6f-ea2c-4009-be0b-21cac661310c",
      "transport": "http"
    }
  }
}
```

## Tools

| Tool (name may carry an environment suffix) | What it does |
|---|---|
| `audit-issue` | Audits a work item and records a hashed receipt. Input: `issueKey`. Returns `verdict` (PASS or HOLD), each criterion with its evidence links, and blocking findings. |
| `get-receipt` | Returns the latest receipt and whether it is `valid`, `stale` (the work item changed after the audit), `tampered` or `none`. Input: `issueKey`. |

## How to use it

1. Before you claim a work item is done, call `audit-issue` with its key.
2. If the verdict is HOLD, do not claim completion. For each blocker, add real evidence, then audit again:
   - comment on the work item: `AC2: <link to the test run, pull request, screenshot or log>`
   - or add a remote link whose title starts with `AC2`
   - or attach a file named like `ac2-screenshot.png`
   - remove or finish anything marked TODO, FIXME, TBD, WIP or "later"
   - make sure work items that block this one are Done
3. Only when the verdict is PASS, report completion and quote the first 12 characters of the receipt hash.
4. Never invent links. If you cannot produce evidence, say so.

If the project uses the "Receipts PASS required" workflow rule, Jira will refuse the Done transition until a current PASS receipt exists. If any edit is made after the audit, the receipt becomes stale and you must audit again.

## Limits

Receipts checks that evidence exists and is linked to each criterion. It does not open links and cannot tell whether the evidence is correct.
