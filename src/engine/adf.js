// Helpers for reading Atlassian Document Format (ADF) deterministically.
// No network, no randomness: same input -> same output.

const URL_RE = /https?:\/\/[^\s<>()\[\]"'`]+[^\s<>()\[\]"'`.,;:!?]/g;

/** Return true when a text node is struck through (struck text is ignored). */
function isStruck(node) {
  return Array.isArray(node.marks) && node.marks.some((m) => m && m.type === 'strike');
}

/**
 * Flatten an ADF node into plain text. Struck-through text is dropped so that
 * "~~TODO~~" style edits do not count as open work.
 */
export function adfToText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfToText).join('');
  switch (node.type) {
    case 'text':
      return isStruck(node) ? '' : node.text || '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return node.attrs && node.attrs.text ? node.attrs.text : '@user';
    case 'emoji':
      return node.attrs && node.attrs.text ? node.attrs.text : '';
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return node.attrs && node.attrs.url ? ` ${node.attrs.url} ` : '';
    case 'status':
      return node.attrs && node.attrs.text ? node.attrs.text : '';
    default: {
      const inner = Array.isArray(node.content) ? node.content.map(adfToText).join('') : '';
      const block = ['paragraph', 'heading', 'listItem', 'taskItem', 'codeBlock', 'blockquote', 'tableCell', 'tableHeader'];
      return block.includes(node.type) ? inner + '\n' : inner;
    }
  }
}

/** Collect URLs from link marks, smart cards and bare URLs in text. */
export function extractLinks(node) {
  const out = [];
  const walk = (n) => {
    if (n == null) return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (typeof n !== 'object') return;
    if (n.type === 'text' && !isStruck(n)) {
      if (Array.isArray(n.marks)) {
        for (const m of n.marks) {
          if (m && m.type === 'link' && m.attrs && typeof m.attrs.href === 'string') out.push(m.attrs.href);
        }
      }
      const found = (n.text || '').match(URL_RE);
      if (found) out.push(...found);
    }
    if ((n.type === 'inlineCard' || n.type === 'blockCard' || n.type === 'embedCard') && n.attrs && n.attrs.url) {
      out.push(n.attrs.url);
    }
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(node);
  return [...new Set(out.filter((u) => /^https?:\/\//i.test(u)))];
}

/**
 * Map each linked URL to the text the author wrote for it, e.g.
 * "PR #12" for [PR #12](https://...). Bare URLs and smart cards have no label.
 */
export function extractLinkLabels(node) {
  const labels = {};
  const walk = (n) => {
    if (n == null || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === 'text' && !isStruck(n) && Array.isArray(n.marks)) {
      for (const m of n.marks) {
        if (m && m.type === 'link' && m.attrs && typeof m.attrs.href === 'string') {
          const text = (n.text || '').trim();
          if (text && text !== m.attrs.href && !(m.attrs.href in labels)) labels[m.attrs.href] = text;
        }
      }
    }
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(node);
  return labels;
}

/** Count media nodes (inline attachments/screenshots). */
export function countMedia(node) {
  let count = 0;
  const walk = (n) => {
    if (n == null || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === 'media' || n.type === 'mediaInline') count += 1;
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(node);
  return count;
}

/** Find plain URLs in a plain string. */
export function linksInText(text) {
  return [...new Set((text || '').match(URL_RE) || [])];
}

const AC_HEADING_RE = /^\s*(acceptance\s+criteria|definition\s+of\s+done|\bAC\b|\bACs\b)\s*:?\s*$/i;

/** Is this node a section heading for acceptance criteria? Returns level or 0. */
function acHeadingLevel(node) {
  if (!node || typeof node !== 'object') return 0;
  const text = adfToText(node).trim();
  if (node.type === 'heading' && AC_HEADING_RE.test(text)) return (node.attrs && node.attrs.level) || 1;
  // A paragraph that only says "Acceptance criteria:" (often bold) also opens a section.
  if (node.type === 'paragraph' && AC_HEADING_RE.test(text)) return 7;
  return 0;
}

/** Read one list item / task item into a criterion candidate. */
function readItem(item) {
  // Only the item's own content (not nested lists) forms its text; nested list
  // items are appended as context so the criterion reads naturally.
  const own = (item.content || []).filter((c) => c.type !== 'bulletList' && c.type !== 'orderedList' && c.type !== 'taskList');
  const nested = (item.content || []).filter((c) => c.type === 'bulletList' || c.type === 'orderedList' || c.type === 'taskList');
  const text = (item.type === 'taskItem' ? adfToText(item.content || []) : adfToText(own))
    .replace(/\s+/g, ' ')
    .trim();
  const nestedText = nested.map((n) => adfToText(n)).join(' ').replace(/\s+/g, ' ').trim();
  let checked = null;
  if (item.type === 'taskItem') checked = item.attrs && item.attrs.state === 'DONE';
  return {
    text: nestedText ? `${text} (${nestedText})` : text,
    checked,
    links: extractLinks(item),
    media: countMedia(item),
  };
}

function itemsOfList(list) {
  const out = [];
  for (const item of list.content || []) {
    if (item.type === 'listItem' || item.type === 'taskItem') out.push(readItem(item));
    // taskList may nest another taskList directly
    if (item.type === 'taskList') out.push(...itemsOfList(item));
  }
  return out;
}

/**
 * Extract acceptance criteria from an ADF description.
 * Returns { found: boolean, items: [{text, checked, links, media}] }.
 * `found` is true when an acceptance-criteria section heading exists.
 */
export function extractAcceptanceCriteria(doc) {
  const blocks = doc && Array.isArray(doc.content) ? doc.content : [];
  let inSection = false;
  let sectionLevel = 0;
  let found = false;
  const items = [];
  for (const block of blocks) {
    const level = acHeadingLevel(block);
    if (level) {
      inSection = true;
      found = true;
      sectionLevel = level;
      continue;
    }
    if (inSection && block.type === 'heading') {
      const l = (block.attrs && block.attrs.level) || 1;
      if (l <= sectionLevel || sectionLevel === 7) {
        inSection = false;
        continue;
      }
    }
    if (!inSection) continue;
    if (block.type === 'bulletList' || block.type === 'orderedList' || block.type === 'taskList') {
      items.push(...itemsOfList(block));
    }
  }
  return { found, items: items.filter((i) => i.text.length > 0) };
}

/** Split a comment body into top-level segments (paragraphs, list items). */
export function segments(doc) {
  const out = [];
  const blocks = doc && Array.isArray(doc.content) ? doc.content : [];
  for (const b of blocks) {
    if (b.type === 'bulletList' || b.type === 'orderedList' || b.type === 'taskList') {
      for (const item of b.content || []) out.push(item);
    } else {
      out.push(b);
    }
  }
  return out.map((node) => ({
    text: adfToText(node).replace(/\s+/g, ' ').trim(),
    links: extractLinks(node),
    labels: extractLinkLabels(node),
    media: countMedia(node),
  }));
}
