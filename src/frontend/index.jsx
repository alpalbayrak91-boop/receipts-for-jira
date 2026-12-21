import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  Code,
  DynamicTable,
  Heading,
  Textfield,
  Label,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const STATUS_LOZENGE = {
  proven: { appearance: 'success', label: 'Proven' },
  incomplete: { appearance: 'moved', label: 'Incomplete' },
  missing: { appearance: 'removed', label: 'Missing' },
};

const RECEIPT_TEXT = {
  valid: 'current',
  stale: 'stale: the issue changed after this receipt',
  tampered: 'does not match its hash',
  none: 'none yet',
};

function shortUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const tail = parts.slice(-2).join('/');
    return parts.length > 2 ? `${u.hostname}/.../${tail}` : `${u.hostname}/${tail}`;
  } catch (e) {
    return url;
  }
}

const sourceLabel = (s) => (s || '').replace(/ \d+$/, '');

function EvidenceCell({ criterion }) {
  if (criterion.evidence.length === 0) {
    return <Text>{criterion.problems.join('; ') || 'No linked evidence'}</Text>;
  }
  return (
    <Stack space="space.050">
      {criterion.evidence.map((e, i) =>
        /^https?:\/\//.test(e.ref) ? (
          <Text key={i}>
            <Link href={e.ref} openNewTab>
              {e.title || shortUrl(e.ref)}
            </Link>{' '}
            ({sourceLabel(e.source)}{e.carried ? ' · earlier criterion, excluded' : ''})
          </Text>
        ) : (
          <Text key={i}>
            {e.ref} ({sourceLabel(e.source)}{e.carried ? ' · earlier criterion, excluded' : ''})
          </Text>
        ),
      )}
      {criterion.problems.length > 0 && <Text>Still open: {criterion.problems.join('; ')}</Text>}
    </Stack>
  );
}

const cardStyle = xcss({ padding: 'space.100' });

const App = () => {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('loading');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [draft, setDraft] = useState(null);
  const [simulation, setSimulation] = useState(null);
  const [samples, setSamples] = useState(null);

  const makeSamples = async () => {
    setBusy('samples');
    setError(null);
    try {
      setSamples(await invoke('createSamples'));
    } catch (e) {
      setError(String((e && e.message) || e));
    }
    setBusy(null);
  };

  const resetPreview = () => {
    setDraft(null);
    setSimulation(null);
    setError(null);
  };

  const preview = async () => {
    setBusy('preview');
    setError(null);
    try {
      setSimulation(await invoke('previewEdit', { ...draft, base: data.receipt.receiptHash }));
    } catch (e) {
      setError(e.message || 'Refresh the issue and try again.');
    } finally {
      setBusy(null);
    }
  };

  const call = async (name, label) => {
    resetPreview();
    setBusy(label);
    setError(null);
    try {
      const out = await invoke(name);
      if (name === 'postComment') {
        setNotice(out.posted ? 'Comment posted with the list of missing evidence.' : out.message);
        setData(await invoke('view'));
      } else {
        setData(out);
        if (name === 'runAudit') setNotice('Audit recorded. A new receipt was issued.');
      }
    } catch (e) {
      setError(String((e && e.message) || e));
    }
    setBusy(null);
  };

  useEffect(() => {
    call('view', 'loading');
  }, []);

  if (!data && busy) return <Spinner label="Checking evidence" />;
  if (!data) return <SectionMessage appearance="error" title="Receipts could not load">{error}</SectionMessage>;

  const { result, receipt, receiptStatus, history } = data;
  const live = result.verdict;
  const canPreview = live === 'PASS' && receiptStatus === 'valid' && receipt?.verdict === 'PASS';
  const rows = result.criteria.map((c) => ({
    key: c.id,
    cells: [
      {
        key: 'text',
        content: (
          <Stack space="space.050">
            <Inline space="space.075" alignBlock="center">
              <Strong>{c.id}</Strong>
              <Lozenge appearance={STATUS_LOZENGE[c.status].appearance}>{STATUS_LOZENGE[c.status].label}</Lozenge>
            </Inline>
            <Text>{c.text}</Text>
            {canPreview && !c.evidence.some(e => e.source === 'criterion') && c.text.length <= 240 && (
              <Inline>
                <Button appearance="link" isDisabled={!!busy} onClick={() => {
                  resetPreview();
                  setNotice(null);
                  setDraft({ id: c.id, text: c.text });
                }}>Preview edit to {c.id}</Button>
              </Inline>
            )}
          </Stack>
        ),
      },
      { key: 'evidence', content: <EvidenceCell criterion={c} /> },
    ],
  }));
  const blockers = result.findings.filter((f) => f.severity === 'blocker' && f.code !== 'CRITERION_NOT_PROVEN');
  const warnings = result.findings.filter((f) => f.severity !== 'blocker');

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={live === 'PASS' ? 'success' : 'removed'} isBold>
          {live}
        </Lozenge>
        <Text>{result.summary}</Text>
      </Inline>

      <Box xcss={cardStyle}>
        <Text>
          Receipt: {receipt ? <Code>{receipt.receiptHash.slice(0, 16)}</Code> : null}{' '}
          {receipt ? `${receipt.verdict}, ` : ''}
          {RECEIPT_TEXT[receiptStatus]}
          {receipt ? ` (issued ${receipt.generatedAt.replace('T', ' ').slice(0, 16)} UTC via ${receipt.via})` : ''}
        </Text>
      </Box>

      {receiptStatus === 'stale' && (
        <SectionMessage appearance="warning" title="What changed since the last audit?">
          <Stack space="space.050">
            {(result.changes || []).slice(0, 8).map((line, i) => <Text key={i}>{line}</Text>)}
            {result.changes?.length > 8 && <Text>{result.changes.length - 8} more changes. Review the table below.</Text>}
            {!result.changes?.length && <Text>The issue context changed. Check comments, open work and linked issues before recording another audit.</Text>}
          </Stack>
        </SectionMessage>
      )}
      {draft && !simulation && (
        <SectionMessage appearance="information" title="Would this change still pass?">
          <Stack space="space.100">
            <Label labelFor="draftAC">Proposed wording for {draft.id}</Label>
            <Textfield id="draftAC" name="draftAC" value={draft.text} isDisabled={!!busy}
              onChange={event => setDraft({ ...draft, text: event.target.value })} />
            <Text>Preview only. No changes to Jira or the saved receipt.</Text>
            {error && <Text>{error}</Text>}
            <ButtonGroup>
              <Button appearance="primary" isDisabled={!!busy || !draft.text.trim() || draft.text.length > 240}
                onClick={preview}>{busy === 'preview' ? 'Checking...' : 'Check impact'}</Button>
              <Button isDisabled={!!busy} onClick={resetPreview}>Cancel</Button>
            </ButtonGroup>
          </Stack>
        </SectionMessage>
      )}
      {simulation && (
        <SectionMessage appearance={simulation.verdict === 'HOLD' ? 'warning' : 'success'}
          title={'Preview · ' + simulation.id + ' edit would ' + simulation.verdict + ' · ' + simulation.proven + '/' + simulation.total + ' proven'}>
          <Stack space="space.100">
            <Text><Strong>Current</Strong> · {simulation.before}</Text>
            <Text><Strong>Proposed</Strong> · {simulation.after}</Text>
            <Text>{simulation.carried
              ? 'The linked evidence covers the previous wording. After editing, review it and add a new comment with ' + simulation.id + ' and a link.'
              : simulation.problems.join('. ') || 'Review the evidence before applying any changes.'}</Text>
            <Text>Preview only. Jira and the saved receipt are unchanged.</Text>
            <Inline><Button onClick={resetPreview}>Close preview</Button></Inline>
          </Stack>
        </SectionMessage>
      )}
      {rows.length > 0 && (
        <DynamicTable
          head={{
            cells: [
              { key: 'text', content: 'Acceptance criterion', width: 45 },
              { key: 'evidence', content: 'Evidence', width: 55 },
            ],
          }}
          rows={rows}
        />
      )}

      {blockers.length > 0 && (
        <SectionMessage appearance="warning" title="Blocking">
          <Stack space="space.050">
            {blockers.map((f, i) => (
              <Text key={i}>{f.message}</Text>
            ))}
          </Stack>
        </SectionMessage>
      )}
      {warnings.length > 0 && (
        <SectionMessage appearance="information" title="Worth a look">
          <Stack space="space.050">
            {warnings.map((f, i) => (
              <Text key={i}>{f.message}</Text>
            ))}
          </Stack>
        </SectionMessage>
      )}

      {result.counts.criteria === 0 && !samples && (
        <SectionMessage appearance="discovery" title="Trying Receipts for the first time?">
          <Stack space="space.100">
            <Text>Create four sample work items in this project: one that passes, one on HOLD, its open blocker, and one you can turn from HOLD into PASS. They are labelled receipts-sample. Nothing is created twice.</Text>
            <Inline>
              <Button isDisabled={!!busy} onClick={makeSamples}>
                {busy === 'samples' ? 'Creating...' : 'Create sample work items'}
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      )}
      {samples && (
        <SectionMessage appearance={samples.created ? 'success' : 'information'} title={samples.created ? 'Sample work items created' : 'Sample work items'}>
          <Stack space="space.050">
            {samples.message && <Text>{samples.message}</Text>}
            {(samples.items || []).map((i) => (
              <Text key={i.key}>
                <Link href={`/browse/${i.key}`}>{i.key}</Link> {i.summary}
                {i.expect ? ` (expect ${i.expect})` : ''}
              </Text>
            ))}
            {(samples.warnings || []).map((w, i) => (
              <Text key={`w${i}`}>{w}</Text>
            ))}
            <Text>Open one, open the Receipts panel and click Run audit.</Text>
          </Stack>
        </SectionMessage>
      )}

      {notice && <SectionMessage appearance="success">{notice}</SectionMessage>}
      {error && !draft && <SectionMessage appearance="error">{error}</SectionMessage>}

      <ButtonGroup>
        <Button appearance="primary" isDisabled={!!busy} onClick={() => call('runAudit', 'audit')}>
          {busy === 'audit' ? 'Auditing...' : 'Run audit'}
        </Button>
        {live === 'HOLD' && (
          <Button isDisabled={!!busy} onClick={() => call('postComment', 'comment')}>
            {busy === 'comment' ? 'Posting...' : 'Comment missing evidence'}
          </Button>
        )}
      </ButtonGroup>

      {history && history.length > 0 && (
        <Stack space="space.050">
          <Heading size="xsmall">Receipt history</Heading>
          {history.slice(0, 5).map((h) => (
            <Text key={h.hash}>
              <Code>{h.hash.slice(0, 12)}</Code> {h.verdict} {h.at.replace('T', ' ').slice(0, 16)} via {h.via}
            </Text>
          ))}
        </Stack>
      )}
      <Text size="small">Checks that evidence exists and is linked to each criterion. It does not judge whether the evidence is correct.</Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
