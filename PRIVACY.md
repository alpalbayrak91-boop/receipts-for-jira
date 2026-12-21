# Receipts for Jira: privacy policy

Last updated: 21 December 2026

Receipts for Jira is a Forge app. It runs on Atlassian's Forge platform ("Runs on Atlassian"); it has no servers of its own and makes no outbound HTTP calls. The only way audit results leave Atlassian is the MCP tools described under "Sharing".

## What the app reads
To audit a work item, the app reads, with the permissions of the person (or agent) who asks for the audit: the description, comments, attachment file names, remote links, issue links and subtasks of that work item.

## What the app stores
- A receipt for each audited work item, in Forge app storage: the verdict (PASS or HOLD), the acceptance criteria text, the evidence links it matched, the blocking findings, SHA-256 hashes, the time of the audit and how it was started (issue panel or agent tool).
- A short public summary of the latest receipt as a Jira issue property (`receipts-for-jira`) on the work item.
- When a user presses "Create sample work items", a note that the samples were created in that project, with their keys and titles, so they are never created twice.
- The latest receipt records the Jira object IDs of comments, attachments and remote links present at audit time, including unmatched sources. It also stores task and media identifiers, linked issue keys, hashes of URLs and the review numbers at which visible sources first appeared. These help identify evidence that predates a new requirement. The app does not intentionally collect user account IDs. Criterion text, linked URLs and excerpts of findings may themselves contain personal information. Only include material appropriate for the work item.

- For a source missing from a later review, a private per-item index stores a digest of the item and source identity and its first recorded review number. No text or raw identifiers are copied into this index. These digests are pseudonymous. An entry remains until that source is seen again or stored app data is removed. Panel and agent responses exclude the index.
- A temporary writer key contains a random identifier. Normal completion releases it. Its configured expiry is five minutes.
- The panel receives only the saved receipt summary along with the live review. The agent read tool returns details only when the stored receipt matches the caller’s current snapshot.

## What the app writes to Jira
- The issue property above.
- A comment listing missing evidence, only when a user presses "Comment missing evidence" or asks the Rovo agent to post it.
- Four sample work items (labelled `receipts-sample`) with their comments and one issue link, only when a user presses "Create sample work items". They are created as that user, in the project of the work item the panel is open on.

## Preview
The proposed line is sent to the Forge resolver for the current work item. The app checks it in memory. It does not store that draft in a receipt, post a comment, change the work item or log the proposed text.

## Sharing
The app does not call external services or AI models, and the audit is deterministic code. The app declares MCP tools (`audit-issue`, `get-receipt`) through Atlassian's Forge MCP server. They are off until a site admin enables them, and an external MCP client can call them only after a user signs in and authorizes it (OAuth 2.1); the tools then return audit results for work items that user can see. Apart from that, the app does not share data with anyone.

## Logs
Forge function logs contain the work item key, the tool name and the verdict. Site admins can turn off log sharing in Atlassian Administration.

## Removing data
Uninstalling the app removes its Forge app storage. The issue property can be deleted with the Jira REST API.

## Contact
https://github.com/alpalbayrak91-boop/receipts-for-jira/issues
