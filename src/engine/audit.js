// Deterministic audit engine. Pure function of the issue snapshot.
// It checks that evidence EXISTS and is LINKED to each criterion.
// It does not open links and cannot tell whether the evidence is correct.

import { createHash } from 'node:crypto';
import { extractLinks, mediaInfo, adfToText, extractAcceptanceCriteria, segments, linksInText } from './adf.js';

export const ENGINE_VERSION = '1.2.1';

// Paths, fragments and query strings are evidence addresses, never instructions.
const withoutUrls = (value) => (value || '').replace(/https?:\/\/[^\s<>"']+/giu, ' ');

const STOP = new Set(
  'a an and are as at be by can for from has have in is it its of on or that the this to was were will with should must when then user users able not no all any each every via into than also only'.split(' '),
);

/** Lowercase content words used for overlap matching. */
export function tokens(text) {
  return withoutUrls(text)
    .normalize('NFC')
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((t) => t.length > 2 && !STOP.has(t));
}

/** References like AC1, AC-2, AC #3, "criterion 4". Returns a Set of numbers. */
export function acRefs(text) {
  const refs = new Set();
  const re = /(?:^|[^\p{L}\p{M}\p{N}_])(?:AC|criterion|criteria|kr[iİ]ter)\s*[-#:]?\s*(\d{1,3})(?![\p{L}\p{M}\p{N}_])/giu;
  let m;
  const plain = withoutUrls(text);
  while ((m = re.exec(plain)) !== null) refs.add(Number(m[1]));
  return refs;
}

/** Fraction of the criterion's content words that appear in the text. */
export function overlap(criterionTokens, text) {
  if (criterionTokens.length < 2) return 0;
  const have = new Set(tokens(text));
  const uniq = [...new Set(criterionTokens)];
  const hit = uniq.filter((t) => have.has(t)).length;
  return hit / uniq.length;
}

export const OVERLAP_THRESHOLD = 0.6;

// Words that mean "this is not finished". Matched on word boundaries.
const MARKERS = [
  { re: /\bTODO\b/i, label: 'TODO' },
  { re: /\bFIXME\b/i, label: 'FIXME' },
  { re: /\bTBD\b/i, label: 'TBD' },
  { re: /\bWIP\b/i, label: 'WIP' },
  { re: /\bXXX\b/, label: 'XXX' },
  { re: /\bHACK\b/, label: 'HACK' },
  { re: /\b(?:will|to)\s+(?:do|fix|finish|add|handle)\s+(?:it\s+|this\s+|that\s+)?later\b|\blater\b/i, label: 'later' },
  { re: /\bfollow[- ]?up\b/i, label: 'follow-up' },
  { re: /\bnot\s+(?:yet|done)\b/i, label: 'not yet' },
  { re: /\btemporar(?:y|ily)\b/i, label: 'temporary' },
];

/** Find incompleteness markers in a text. Returns [{marker, excerpt}]. */
export function findMarkers(text) {
  const out = [];
  const lines = withoutUrls(text).split(/\n+/);
  for (const line of lines) {
    for (const { re, label } of MARKERS) {
      if (re.test(line)) out.push({ marker: label, excerpt: line.trim().slice(0, 160) });
    }
  }
  return out;
}

// Phrases people (and agents) use to say work is done.
const CLAIM_PHRASES = [
  'all acceptance criteria met',
  'acceptance criteria met',
  'all acs met',
  'all ac met',
  'tests pass',
  'tests passing',
  'tests are passing',
  'tests are green',
  'all green',
  'ci passed',
  'ci is green',
  'build passed',
  'fixed in',
  'fixed by',
  'resolved in',
  'merged',
  'deployed',
  'released',
  'verified',
  'qa passed',
  'ready to close',
  'ready for done',
];

/** Detect completion claims in a text. Returns the matched phrases (deduped, ordered). */
export function findClaims(text) {
  const t = ' ' + withoutUrls(text).toLowerCase().replace(/\s+/g, ' ') + ' ';
  const hits = [];
  for (const p of CLAIM_PHRASES) {
    const re = new RegExp(`(^|[^a-z])${p.replace(/ /g, '\\s+')}([^a-z]|$)`);
    if (re.test(t)) hits.push(p);
  }
  // Remove phrases contained in a longer matched phrase.
  return hits.filter((p) => !hits.some((q) => q !== p && q.includes(p)));
}

const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9_]+-\d+)\b/g;

function isDoneCategory(cat) {
  return (cat || '').toLowerCase() === 'done';
}

// The hidden index is private to the storage adapter. Its keys contain no
// raw URLs, filenames, comment text or Jira object IDs.
export function originDigest(issueId, key) {
  return createHash('sha256').update(JSON.stringify([String(issueId), key])).digest('hex');
}

export function hiddenOrigins(issueId, previous, current, hidden) {
  const absent = new Map(hidden);
  const visible = new Set(current.map(([key]) => key));
  for (const [key, age] of previous || []) {
    if (!visible.has(key)) absent.set(originDigest(issueId, key), age);
  }
  for (const key of visible) {
    if (!absent.size) break;
    absent.delete(originDigest(issueId, key));
  }
  return [...absent].sort(([a],[b]) => a.localeCompare(b));
}

const BLOCKING_LINK_RE = /(blocked by|depends on|is caused by|requires)/i;

/**
 * Run the audit.
 * @param {object} snapshot normalized issue snapshot (see snapshot.js)
 * @returns {object} result with verdict PASS or HOLD
 */
export function audit(snapshot, previous = null, hidden = new Map()) {
  const s = snapshot || {};
  const comments = (s.comments || []).filter((c) => !c.fromApp);
  const remoteLinks = s.remoteLinks || [];
  const attachments = s.attachments || [];
  const issueLinks = s.issueLinks || [];
  const subtasks = s.subtasks || [];

  const ac = extractAcceptanceCriteria(s.description);
  const criteria = ac.items.map((item, i) => ({
    id: `AC${i + 1}`,
    n: i + 1,
    text: item.text,
    checked: item.checked,
    ...(item.itemId ? { itemId: item.itemId } : {}),
    evidence: [],
    problems: [],
    _tokens: tokens(item.text),
    _inline: item,
  }));

  const addEvidence = (c, ev) => {
    if (!c.evidence.some((e) => e.kind === ev.kind && e.ref === ev.ref && e.source === ev.source && e.sourceId === ev.sourceId)) c.evidence.push(ev);
  };

  // 1. Evidence written inside the criterion itself.
  for (const c of criteria) {
    for (const url of c._inline.links) addEvidence(c, { kind: 'link', ref: url, source: 'criterion' });
    if (c._inline.media > 0) addEvidence(c, { kind: 'media', ref: `${c._inline.media} inline file(s)`, source: 'criterion', sourceId: c._inline.mediaKey });
  }

  // 2. Evidence in comments, matched segment by segment.
  for (const cm of comments) {
    const segs = segments(cm.body);
    for (const [i, seg] of segs.entries()) {
      const has = seg.links.length > 0 || seg.media > 0;
      if (!has) continue;
      let refs = acRefs(seg.text);
      // A caption can introduce the next evidence block. Never join all
      // references to all links in a comment, even when no matches exist.
      const prev = segs[i - 1];
      const caption = withoutUrls(seg.text).trim();
      const evidenceOnly = !caption || Object.values(seg.labels).includes(caption);
      if (!refs.size && evidenceOnly && prev && prev.group === seg.group && !prev.links.length && !prev.media) {
        refs = acRefs(prev.text);
      }
      for (const c of criteria) {
        const byRef = refs.has(c.n);
        const byText = !byRef && refs.size === 0 && overlap(c._tokens, seg.text) >= OVERLAP_THRESHOLD;
        if (!byRef && !byText) continue;
        const why = byRef ? `comment references ${c.id}` : 'comment text matches criterion';
        for (const url of seg.links) addEvidence(c, { kind: 'link', ref: url, title: seg.labels[url] || '', source: `comment ${cm.id}`, why });
        if (seg.media > 0) addEvidence(c, { kind: 'media', ref: `${seg.media} file(s) in comment`, sourceId: seg.mediaKey, source: `comment ${cm.id}`, why });
      }
    }
  }

  // 3. Remote links (e.g. pull requests, CI runs) whose title names the criterion.
  for (const rl of remoteLinks) {
    const label = `${rl.title || ''} ${rl.summary || ''}`;
    const refs = acRefs(label);
    for (const c of criteria) {
      const byRef = refs.has(c.n);
      const byText = !byRef && refs.size === 0 && overlap(c._tokens, label) >= OVERLAP_THRESHOLD;
      if (byRef || byText) {
        addEvidence(c, { kind: 'remote-link', ref: rl.url, title: rl.title || '', source: 'remote link', sourceId: String(rl.id ?? ''), why: byRef ? `title references ${c.id}` : 'title matches criterion' });
      }
    }
  }

  // 4. Attachments named after a criterion, e.g. "ac2-screenshot.png".
  for (const at of attachments) {
    const name = at.filename || '';
    const refs = acRefs(name.replace(/[_.]/g, ' '));
    for (const c of criteria) {
      if (refs.has(c.n)) addEvidence(c, { kind: 'attachment', ref: name, source: 'attachment', sourceId: String(at.id ?? ''), why: `file name references ${c.id}` });
    }
  }

  // 5. Criteria that depend on another issue: the linked issue must be Done.
  const linkedByKey = new Map();
  for (const l of issueLinks) linkedByKey.set(l.key, l);
  for (const st of subtasks) linkedByKey.set(st.key, { ...st, type: 'subtask' });
  for (const c of criteria) {
    // Only treat a token as an issue key when it is actually linked, or uses
    // this issue's project prefix (so "UTF-8" or "SHA-256" are ignored).
    const prefix = (s.key || '').split('-')[0];
    const keys = [...new Set((withoutUrls(c.text).match(ISSUE_KEY_RE) || []))].filter(
      (k) => k !== s.key && (linkedByKey.has(k) || (prefix && k.startsWith(prefix + '-'))),
    );
    for (const k of keys) {
      const l = linkedByKey.get(k);
      if (!l) {
        c.problems.push(`mentions ${k}, which is not linked to this issue`);
      } else if (isDoneCategory(l.statusCategory)) {
        addEvidence(c, { kind: 'linked-issue', ref: k, source: 'issue link', why: `${k} is ${l.status}` });
      } else {
        c.problems.push(`depends on ${k}, which is ${l.status || 'not done'}`);
      }
    }
  }

  // An old AC number can be recycled when a new requirement takes its place.
  // Keep the link visible, but don't treat it as a new assertion. A new
  // comment has its own identity, even when it deliberately reuses a URL.
  const priorById = new Map((previous?.criteria || []).map((c) => [c.id, c]));
  const norm = (v) => String(v ?? '').trim().replace(/\s+/gu, ' ');
  const signature = (e) => JSON.stringify([e.kind, e.source, e.ref, e.sourceId || '']);
  // Source ages survive edits to a comment that temporarily remove an
  // AC tag. Keep one entry per visible source, never the text of a comment.
  const revision = previous ? (previous.revision || 1) + 1 : 1;
  const legacy = previous && !previous.sourceKeys;
  const known = new Map(previous?.origins || (previous?.sourceKeys || []).map(k => [k, 1]));
  const urlKey = url => 'url ' + createHash('sha256').update(url).digest('hex');
  const keysFor = e => {
    if (e.kind === 'media' && e.sourceId) return JSON.parse(e.sourceId).map(id => 'media ' + id);
    if (e.source === 'criterion' && e.kind === 'link') return [urlKey(e.ref)];
    if (e.source.startsWith('comment ')) return [e.source];
    if (e.kind === 'linked-issue') return ['issue ' + e.ref];
    if (e.sourceId) return [e.kind + ' ' + e.sourceId];
    return [];
  };
  if (previous && !previous.origins) {
    for (const c of previous.criteria || []) for (const e of c.evidence) {
      for (const key of keysFor(e)) known.set(key, 1);
      if (e.kind === 'link') known.set(urlKey(e.ref), 1);
    }
  }
  const sources = new Set([
    ...comments.map(c => 'comment ' + c.id),
    ...attachments.map(a => 'attachment ' + a.id),
    ...remoteLinks.map(r => 'remote-link ' + r.id),
    ...[...linkedByKey.keys()].map(k => 'issue ' + k),
  ]);
  for (const body of [s.description, ...comments.map(c => c.body)]) {
    mediaInfo(body, id => sources.add('media ' + id));
    for (const url of extractLinks(body)) sources.add(urlKey(url));
  }
  for (const c of criteria) for (const e of c.evidence) {
    keysFor(e).forEach(key => sources.add(key));
    if (e.kind === 'link' || e.kind === 'remote-link') sources.add(urlKey(e.ref));
  }
  // Source identities can disappear temporarily (e.g. restricted comments).
  // Only restore ages for sources that this viewer can actually see.
  for (const key of sources) {
    if (!known.has(key) && hidden.size) {
      const firstSeen = hidden.get(originDigest(s.id, key));
      if (firstSeen !== undefined) known.set(key, firstSeen);
    }
  }
  const origins = [...sources].sort().map(key => [key, known.get(key) || revision]);
  const changes = [];
  for (const c of criteria) {
    const old = priorById.get(c.id);
    c.since = 1;
    if (!previous) continue;
    priorById.delete(c.id);
    const changed = !old || norm(old.text) !== norm(c.text) ||
      (Object.hasOwn(previous, 'revision') && old.itemId !== c.itemId);
    c.since = changed ? revision : old.since || 1;
    const priorEvidence = new Map((old?.evidence || []).map((e) => [signature(e), e]));
    let added = 0;
    for (const e of c.evidence) {
      const key = signature(legacy ? { ...e, sourceId: '' } : e);
      const was = priorEvidence.get(key);
      if (!was) added++;
      const ids = keysFor(e);
      const predates = ids.length > 0 && ids.every(k => (known.get(k) || revision) < c.since);
      if (was?.carried || (changed && was) || predates ||
          (c.since > 1 && e.kind === 'media' && !ids.length)) e.carried = true;
      priorEvidence.delete(key);
    }
    const delta = [];
    if (!old) delta.push('added');
    else if (changed) delta.push('wording or position changed');
    if (added) delta.push(added + ' new evidence item(s)');
    if (priorEvidence.size) delta.push(priorEvidence.size + ' evidence item(s) removed');
    if (delta.length) changes.push(c.id + ': ' + delta.join(', '));
    if (c.evidence.length && c.evidence.every((e) => e.carried)) {
      c.problems.push('evidence belongs to an earlier version of this criterion. Review it and add a new comment with ' + c.id + ' and a link');
    }
  }
  for (const id of priorById.keys()) changes.push(id + ' removed');

  // Criterion status.
  for (const c of criteria) {
    if (c.checked === false) c.problems.push('checkbox is not ticked');
    if (c.evidence.length === 0) c.problems.push('no linked evidence');
    c.status = c.problems.length === 0 ? 'proven' : c.evidence.length === 0 ? 'missing' : 'incomplete';
  }

  const findings = [];
  if (!ac.found) {
    findings.push({ severity: 'blocker', code: 'NO_AC_SECTION', message: 'No "Acceptance criteria" section found in the description.' });
  } else if (criteria.length === 0) {
    findings.push({ severity: 'blocker', code: 'EMPTY_AC_SECTION', message: 'The "Acceptance criteria" section has no list items.' });
  }
  for (const c of criteria) {
    if (c.status !== 'proven') {
      findings.push({ severity: 'blocker', code: 'CRITERION_NOT_PROVEN', criterion: c.id, message: `${c.id}: ${c.problems.join('; ')}.` });
    }
  }

  // Incompleteness markers in the description and in human comments.
  const descText = adfToText(s.description);
  for (const m of findMarkers(descText)) {
    findings.push({ severity: 'blocker', code: 'OPEN_MARKER', where: 'description', marker: m.marker, message: `Description says "${m.excerpt}" (${m.marker}).` });
  }
  for (const cm of comments) {
    for (const m of findMarkers(adfToText(cm.body))) {
      findings.push({ severity: 'blocker', code: 'OPEN_MARKER', where: `comment ${cm.id}`, marker: m.marker, message: `Comment by ${cm.author || 'someone'} says "${m.excerpt}" (${m.marker}).` });
    }
  }

  // Completion claims need evidence. A claim with no link of its own blocks
  // while any criterion is unproven; once every criterion has evidence the
  // claim is backed by that trail and is only reported as a warning.
  const allProven = criteria.length > 0 && criteria.every((c) => c.status === 'proven');
  const claims = [];
  for (const cm of comments) {
    for (const seg of segments(cm.body)) {
      const phrases = findClaims(seg.text);
      if (phrases.length === 0) continue;
      const backed = seg.links.length > 0 || seg.media > 0 || linksInText(seg.text).length > 0;
      claims.push({ comment: cm.id, author: cm.author || '', text: seg.text.slice(0, 200), phrases, backed, links: seg.links });
      if (!backed) {
        findings.push(
          allProven
            ? { severity: 'warning', code: 'CLAIM_WITHOUT_OWN_LINK', where: `comment ${cm.id}`, message: `Claim "${seg.text.slice(0, 120)}" has no link of its own; every criterion now has evidence.` }
            : { severity: 'blocker', code: 'UNBACKED_CLAIM', where: `comment ${cm.id}`, message: `Claim without evidence: "${seg.text.slice(0, 120)}" while some criteria have none.` },
        );
      }
    }
  }

  // Linked work that is not done.
  const openLinked = [];
  for (const l of issueLinks) {
    if (isDoneCategory(l.statusCategory)) continue;
    const blocking = BLOCKING_LINK_RE.test(l.relation || '');
    openLinked.push({ key: l.key, status: l.status, relation: l.relation, blocking });
    findings.push({
      severity: blocking ? 'blocker' : 'warning',
      code: blocking ? 'BLOCKING_LINK_OPEN' : 'LINK_OPEN',
      issue: l.key,
      message: `${s.key || 'This issue'} ${l.relation || 'is linked to'} ${l.key}, which is ${l.status || 'not done'}.`,
    });
  }
  for (const st of subtasks) {
    if (isDoneCategory(st.statusCategory)) continue;
    openLinked.push({ key: st.key, status: st.status, relation: 'subtask', blocking: true });
    findings.push({ severity: 'blocker', code: 'SUBTASK_OPEN', issue: st.key, message: `Subtask ${st.key} is ${st.status || 'not done'}.` });
  }

  const blockers = findings.filter((f) => f.severity === 'blocker');
  const verdict = blockers.length === 0 ? 'PASS' : 'HOLD';
  const proven = criteria.filter((c) => c.status === 'proven').length;
  const summary =
    verdict === 'PASS'
      ? `PASS: ${proven}/${criteria.length} criteria have linked evidence and nothing is left open.`
      : `HOLD: ${proven}/${criteria.length} criteria proven, ${blockers.length} blocking finding(s).`;

  return {
    engineVersion: ENGINE_VERSION,
    revision,
    origins,
    changes,
    issueKey: s.key || null,
    verdict,
    summary,
    criteria: criteria.map(({ id, text, itemId, since, checked, evidence, problems, status }) => ({ id, text, ...(itemId ? { itemId } : {}), since, checked, status, evidence, problems })),
    claims,
    openLinked,
    findings,
    counts: { criteria: criteria.length, proven, blockers: blockers.length, warnings: findings.length - blockers.length },
  };
}
