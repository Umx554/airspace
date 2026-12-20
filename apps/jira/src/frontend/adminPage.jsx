import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Stack,
  Inline,
  Heading,
  Text,
  Button,
  Lozenge,
  DynamicTable,
  SectionMessage,
  Textfield,
  TextArea,
  Select,
  Label,
  Code,
  Spinner,
  xcss,
} from '@forge/react';
import { call } from './components/api.js';
import { ErrorBox, SectionTitle } from './components/Sections.jsx';
import { globsToText, isAdminOnlyError, relativeTime, settingsFromForm } from './format.js';

const pageStyle = xcss({ padding: 'space.200', maxWidth: '960px' });
const POLICY_OPTIONS = [
  { label: 'ALLOW: unknown branches can merge (shown as unknown activity)', value: 'ALLOW' },
  { label: 'BLOCK: the merge check blocks branches with no Airspace session', value: 'BLOCK' },
];

function AdminOnly() {
  return (
    <SectionMessage appearance="warning" title="Jira administrators only">
      <Text>Only Jira administrators can manage Airspace client tokens and settings. Ask an admin to open this page.</Text>
    </SectionMessage>
  );
}

function Tokens({ onAdminOnly }) {
  const [clients, setClients] = useState(null);
  const [error, setError] = useState(null);
  const [label, setLabel] = useState('');
  const [repoId, setRepoId] = useState('');
  const [issued, setIssued] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    const r = await call('listTokens');
    if (!r.ok) {
      if (isAdminOnlyError(r.error)) onAdminOnly();
      setError(r.error);
      setClients([]);
      return;
    }
    setClients(r.clients || []);
    setError(null);
  }, [onAdminOnly]);

  useEffect(() => {
    load();
  }, [load]);

  const issue = async () => {
    if (!label.trim() || !repoId.trim()) {
      setError('Give the token a label and a repo (owner/name).');
      return;
    }
    setBusy('issue');
    const r = await call('issueToken', { label: label.trim(), repoId: repoId.trim() });
    setBusy(null);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setIssued(r);
    setLabel('');
    setRepoId('');
    await load();
  };

  const revoke = async (hash) => {
    setBusy(hash);
    const r = await call('revokeToken', { hash });
    setBusy(null);
    if (!r.ok) setError(r.error);
    await load();
  };

  const head = {
    cells: [
      { key: 'label', content: 'Label' },
      { key: 'repo', content: 'Repo' },
      { key: 'created', content: 'Created' },
      { key: 'used', content: 'Last used' },
      { key: 'status', content: 'Status' },
      { key: 'act', content: '' },
    ],
  };
  const rows = (clients || []).map((c) => ({
    key: c.hash,
    cells: [
      { key: 'label', content: <Text>{c.label}</Text> },
      { key: 'repo', content: <Text>{c.repoId || 'any'}</Text> },
      { key: 'created', content: <Text>{relativeTime(c.createdAt)}</Text> },
      { key: 'used', content: <Text>{c.lastUsedAt ? relativeTime(c.lastUsedAt) : 'never'}</Text> },
      { key: 'status', content: <Lozenge appearance={c.revoked ? 'removed' : 'success'}>{c.revoked ? 'revoked' : 'active'}</Lozenge> },
      {
        key: 'act',
        content: c.revoked ? null : (
          <Button appearance="danger" spacing="compact" isDisabled={busy !== null} onClick={() => revoke(c.hash)}>
            {busy === c.hash ? 'Revoking…' : 'Revoke'}
          </Button>
        ),
      },
    ],
  }));

  return (
    <Stack space="space.200">
      <SectionTitle hint="Each developer machine or CI runner uses its own token to report sessions. Revoke a token to cut it off at once.">
        Client tokens
      </SectionTitle>

      {issued ? (
        <SectionMessage appearance="success" title="Copy this token now: it is shown only once">
          <Stack space="space.100">
            <Code>{issued.token}</Code>
            <Text>
              {`Select the token above and copy it. Store it as AIRSPACE_TOKEN for "${issued.client ? issued.client.label : 'the client'}". Airspace keeps only a hash, so it cannot show it again.`}
            </Text>
            <Inline>
              <Button appearance="subtle" onClick={() => setIssued(null)}>
                I have copied it
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : null}

      <Inline space="space.100" alignBlock="end" shouldWrap>
        <Stack space="space.050">
          <Label labelFor="token-label">Label</Label>
          <Textfield id="token-label" name="token-label" placeholder="e.g. Alice laptop" value={label} onChange={(e) => setLabel(e.target.value)} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="token-repo">Repo</Label>
          <Textfield id="token-repo" name="token-repo" placeholder="owner/name" value={repoId} onChange={(e) => setRepoId(e.target.value)} />
        </Stack>
        <Button appearance="primary" onClick={issue} isDisabled={busy !== null}>
          {busy === 'issue' ? 'Issuing…' : 'Issue token'}
        </Button>
      </Inline>

      {error && !isAdminOnlyError(error) ? <ErrorBox title="Token request failed" error={error} /> : null}

      {clients === null ? <Spinner /> : <DynamicTable head={head} rows={rows} emptyView={<Text>No client tokens yet.</Text>} />}
    </Stack>
  );
}

function Settings({ onAdminOnly }) {
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      const r = await call('getSettings');
      if (!r.ok) {
        if (isAdminOnlyError(r.error)) onAdminOnly();
        setError(r.error);
        return;
      }
      const s = r.settings || {};
      setForm({
        noiseGlobs: globsToText(s.noiseGlobs),
        sessionTimeoutMin: String(s.sessionTimeoutMin ?? ''),
        staleAfterMin: String(s.staleAfterMin ?? ''),
        unknownPolicy: s.unknownPolicy || 'ALLOW',
      });
    })();
  }, [onAdminOnly]);

  const set = (k) => (e) => {
    setSaved(false);
    setForm((f) => ({ ...f, [k]: e.target.value }));
  };

  const save = async () => {
    const v = settingsFromForm(form);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    setBusy(true);
    const r = await call('saveSettings', { settings: v.settings });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    setSaved(true);
    const s = r.settings || v.settings;
    setForm({
      noiseGlobs: globsToText(s.noiseGlobs),
      sessionTimeoutMin: String(s.sessionTimeoutMin),
      staleAfterMin: String(s.staleAfterMin),
      unknownPolicy: s.unknownPolicy,
    });
  };

  return (
    <Stack space="space.200">
      <SectionTitle hint="How Airspace classifies overlaps and when sessions and decisions age out.">Settings</SectionTitle>
      {error && !isAdminOnlyError(error) ? <ErrorBox title="Settings problem" error={error} /> : null}
      {saved ? (
        <SectionMessage appearance="success">
          <Text>Settings saved.</Text>
        </SectionMessage>
      ) : null}
      {!form ? (
        error ? null : <Spinner />
      ) : (
        <Stack space="space.150">
          <Stack space="space.050">
            <Label labelFor="noise-globs">Noise files (one glob per line, never flagged)</Label>
            <TextArea id="noise-globs" name="noise-globs" value={form.noiseGlobs} onChange={set('noiseGlobs')} placeholder={'package-lock.json\n**/*.snap'} />
          </Stack>
          <Inline space="space.200" shouldWrap>
            <Stack space="space.050">
              <Label labelFor="session-timeout">Session timeout (minutes without a heartbeat)</Label>
              <Textfield id="session-timeout" name="session-timeout" type="number" value={form.sessionTimeoutMin} onChange={set('sessionTimeoutMin')} />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="stale-after">Stale after (minutes)</Label>
              <Textfield id="stale-after" name="stale-after" type="number" value={form.staleAfterMin} onChange={set('staleAfterMin')} />
            </Stack>
          </Inline>
          <Stack space="space.050">
            <Label labelFor="unknown-policy">Unknown activity at merge time</Label>
            <Select
              inputId="unknown-policy"
              options={POLICY_OPTIONS}
              value={POLICY_OPTIONS.find((o) => o.value === form.unknownPolicy)}
              onChange={(opt) => opt && set('unknownPolicy')({ target: { value: opt.value } })}
            />
          </Stack>
          <Inline>
            <Button appearance="primary" onClick={save} isDisabled={busy}>
              {busy ? 'Saving…' : 'Save settings'}
            </Button>
          </Inline>
        </Stack>
      )}
    </Stack>
  );
}

function App() {
  const [adminOnly, setAdminOnly] = useState(false);
  const markAdminOnly = useCallback(() => setAdminOnly(true), []);
  return (
    <Box xcss={pageStyle}>
      <Stack space="space.400">
        <Heading size="large">Airspace settings</Heading>
        {adminOnly ? (
          <AdminOnly />
        ) : (
          <>
            <Tokens onAdminOnly={markAdminOnly} />
            <Settings onAdminOnly={markAdminOnly} />
          </>
        )}
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
