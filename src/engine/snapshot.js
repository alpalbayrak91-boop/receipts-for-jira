// Turn Jira REST v3 responses into the plain snapshot the engine reads.
// Pure: takes JSON, returns JSON.

/**
 * @param {object} issue  GET /rest/api/3/issue/{key} (fields: summary,status,description,comment,attachment,issuelinks,subtasks)
 * @param {Array}  remoteLinks GET /rest/api/3/issue/{key}/remotelink
 */
export function toSnapshot(issue, remoteLinks = []) {
  const f = (issue && issue.fields) || {};
  const comments = ((f.comment && f.comment.comments) || []).map((c) => ({
    id: String(c.id),
    author: (c.author && c.author.displayName) || '',
    fromApp: !!(c.author && c.author.accountType === 'app'),
    created: c.created || null,
    body: c.body || null,
  }));
  const issueLinks = (f.issuelinks || []).map((l) => {
    const other = l.outwardIssue || l.inwardIssue || {};
    const relation = l.outwardIssue ? (l.type && l.type.outward) : (l.type && l.type.inward);
    const st = (other.fields && other.fields.status) || {};
    return {
      key: other.key,
      relation: relation || '',
      status: st.name || '',
      statusCategory: (st.statusCategory && st.statusCategory.key) || '',
    };
  });
  const subtasks = (f.subtasks || []).map((t) => {
    const st = (t.fields && t.fields.status) || {};
    return { key: t.key, status: st.name || '', statusCategory: (st.statusCategory && st.statusCategory.key) || '' };
  });
  const status = f.status || {};
  return {
    key: issue && issue.key,
    id: issue && String(issue.id),
    summary: f.summary || '',
    status: status.name || '',
    statusCategory: (status.statusCategory && status.statusCategory.key) || '',
    description: f.description || null,
    comments,
    attachments: (f.attachment || []).map((a) => ({ id: String(a.id), filename: a.filename || '' })),
    remoteLinks: (remoteLinks || []).map((r) => ({
      id: String(r.id),
      url: (r.object && r.object.url) || '',
      title: (r.object && r.object.title) || '',
      summary: (r.object && r.object.summary) || '',
    })),
    issueLinks,
    subtasks,
  };
}
