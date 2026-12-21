// Helpers for reading Atlassian Document Format (ADF) deterministically.
// No network, no randomness: same input -> same output.

const URL_RE = /https?:\/\/[^\s<>()\[\]"'`]+[^\s<>()\[\]"'`.,;:!?]/gi;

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
export function mediaInfo(node, collectId) {
  const ids = [];
  let count = 0;
  const walk = (n) => {
    if (n == null || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === 'media' || n.type === 'mediaInline') {
      count++;
      if (n.attrs?.id) {
        ids.push(String(n.attrs.id));
        collectId?.(String(n.attrs.id));
      }
    }
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(node);
  return { media: count, ...(ids.length && count === ids.length ? { mediaKey: JSON.stringify(ids.sort()) } : {}) };
}

export function countMedia(node) {
  return mediaInfo(node).media;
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
    ...(item.attrs?.localId ? { itemId: String(item.attrs.localId) } : {}),
    links: extractLinks(item),
    ...mediaInfo(item),
  };
}

function itemsOfList(list, nodes) {
  const out = [];
  for (const item of list.content || []) {
    if (item.type === 'listItem' || item.type === 'taskItem') {
      const data = readItem(item);
      if (data.text && nodes) nodes.push(item);
      out.push(data);
    }
    // taskList may nest another taskList directly
    if (item.type === 'taskList') out.push(...itemsOfList(item, nodes));
  }
  return out;
}

/**
 * Extract acceptance criteria from an ADF description.
 * Returns { found: boolean, items: [{text, checked, links, media}] }.
 * `found` is true when an acceptance-criteria section heading exists.
 */
export function extractAcceptanceCriteria(doc, nodes) {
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
      items.push(...itemsOfList(block, nodes));
    }
  }
  return { found, items: items.filter((i) => i.text.length > 0) };
}

// Keep row context across cells, but never let a reference borrow a link
// from the next row or a different bullet. Hard breaks delimit evidence.
export function segments(doc) {
  const out = [];
  let scope = 0;
  function collect(block, group) {
    if (['bulletList', 'orderedList', 'taskList', 'table'].includes(block.type)) {
      for (const item of block.content || []) collect(item, ++scope);
      return;
    }
    if (['listItem', 'blockquote', 'panel', 'expand', 'doc'].includes(block.type)) {
      const inner = ['blockquote', 'panel', 'expand'].includes(block.type) ? ++scope : group;
      for (const item of block.content || []) collect(item, inner);
      return;
    }
    if (!['paragraph', 'taskItem', 'codeBlock'].includes(block.type)) {
      out.push({ node: block, group });
      return;
    }
    const lines = [[]];
    for (const n of block.content || []) {
      if (n.type === 'hardBreak') lines.push([]);
      else if (n.type === 'text' && !n.marks?.some(m => m.type === 'link') && /[\r\n]|[.!?]\s+(?:AC|criterion|criteria|kriter)\s*[-#:]?\s*\d/iu.test(n.text)) {
        n.text.split(/\r?\n|\r|(?<=[.!?])\s+(?=(?:AC|criterion|criteria|kriter)\s*[-#:]?\s*\d)/iu).forEach((text, i) => {
          if (i) lines.push([]);
          if (text) lines.at(-1).push({ ...n, text });
        });
      } else lines.at(-1).push(n);
    }
    for (const content of lines) out.push({ node: { ...block, content }, group });
  }
  if (doc && typeof doc === 'object') collect(doc, 0);
  return out.map(({ node, group }) => ({
    group,
    text: adfToText(node).replace(/\s+/g, ' ').trim(),
    links: extractLinks(node),
    labels: extractLinkLabels(node),
    ...mediaInfo(node),
  }));
}
