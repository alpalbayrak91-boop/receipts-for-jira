// A dry run over the current issue. No Jira writes or receipt writes.
import { extractAcceptanceCriteria } from './adf.js';
import { audit } from './audit.js';
import { receiptStatus } from './receipt.js';

export function previewEdit(snapshot, receipt, { id, text, base } = {}) {
  if (receipt?.verdict !== 'PASS' || receipt.receiptHash !== base || receiptStatus(receipt, snapshot) !== 'valid') {
    throw new Error('Review changed. Refresh the panel and start from a current PASS receipt.');
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 240 || /[\r\n]|https?:\/\//i.test(text)) {
    throw new Error('Enter one line of plain text, up to 240 characters, without links.');
  }
  const description = JSON.parse(JSON.stringify(snapshot.description));
  const nodes = [];
  const { items } = extractAcceptanceCriteria(description, nodes);
  const index = items.findIndex((_, i) => id === 'AC' + (i + 1));
  const item = items[index];
  if (!item || item.links.length || item.media) throw new Error('Choose a plain-text criterion.');
  const node = nodes[index];
  const parts = node.type === 'taskItem' ? node.content :
    node.content.length === 1 && node.content[0].type === 'paragraph' ? node.content[0].content : [];
  if (!parts.length || parts.some(p => p.type !== 'text' || p.marks?.some(m => m.type === 'strike'))) {
    throw new Error('Preview supports a single plain-text line.');
  }
  const after = text.trim().replace(/\s+/gu, ' ');
  if (item.text === after) throw new Error('Change the wording to see its impact.');
  parts.splice(0, parts.length, { type: 'text', text: after });
  const result = audit({ ...snapshot, description }, receipt);
  const row = result.criteria[index];
  return {
    id, before: item.text, after, verdict: result.verdict,
    proven: result.counts.proven, total: result.counts.criteria,
    carried: row.evidence.filter(e => e.carried).length,
    problems: row.problems,
  };
}
