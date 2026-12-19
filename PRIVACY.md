# Receipts for Jira: privacy policy

Last updated: 19 December 2026

Receipts for Jira is a Forge app. It runs on Atlassian's Forge platform ("Runs on Atlassian"); it has no servers of its own and sends no data outside Atlassian.

## What the app reads
To audit a work item, the app reads, with the permissions of the person (or agent) who asks for the audit: the description, comments, attachment file names, remote links, issue links and subtasks of that work item.

## What the app stores
- A receipt for each audited work item, in Forge app storage: the verdict (PASS or HOLD), the acceptance criteria text, the evidence links it matched, the blocking findings, SHA-256 hashes, the time of the audit and how it was started (issue panel or agent tool).
- A short public summary of the latest receipt as a Jira issue property (`receipts-for-jira`) on the work item.
- No account IDs, names, e-mail addresses or other personal data are stored by the app.

## What the app writes to Jira
- The issue property above.
- A comment listing missing evidence, only when a user presses "Comment missing evidence" or asks the Rovo agent to post it.

## Sharing
The app does not share data with anyone. It does not call external services or AI models. The audit is deterministic code.

## Logs
Forge function logs contain the work item key, the tool name and the verdict. Site admins can turn off log sharing in Atlassian Administration.

## Removing data
Uninstalling the app removes its Forge app storage. The issue property can be deleted with the Jira REST API.

## Contact
https://github.com/alpalbayrak91-boop
