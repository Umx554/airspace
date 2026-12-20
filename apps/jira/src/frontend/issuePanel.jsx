import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Inline, Text, Button, Spinner, Lozenge, useProductContext } from '@forge/react';
import { call } from './components/api.js';
import { DecisionList } from './components/DecisionCard.jsx';
import { ErrorBox, OverlapsTable, SessionTag, Section } from './components/Sections.jsx';
import { needsDecision, plural, relativeTime, sessionStatusAppearance, sortDecisions } from './format.js';

const REFRESH_MS = 30 * 1000;

function issueKeyOf(context) {
  const ext = context && context.extension;
  return (ext && ext.issue && ext.issue.key) || null;
}

function App() {
  const context = useProductContext();
  const issueKey = issueKeyOf(context);
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!issueKey) return;
    const r = await call('getIssue', { issueKey });
    if (!r.ok) setError(r.error);
    else {
      setView(r);
      setError(null);
    }
  }, [issueKey]);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const refresh = async () => {
    setBusy(true);
    await load();
    setBusy(false);
  };

  if (context && !issueKey) {
    return <Text>Airspace could not tell which issue this is. Reload the page.</Text>;
  }
  if (!issueKey || (!view && !error)) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="small" />
        <Text>Loading Airspace…</Text>
      </Inline>
    );
  }

  const sessions = (view && view.sessions) || [];
  const overlaps = (view && view.overlaps) || [];
  const decisions = sortDecisions((view && view.decisions) || []);
  const waiting = decisions.filter(needsDecision).length;
  const empty = view && !sessions.length && !overlaps.length && !decisions.length;

  return (
    <Stack space="space.200">
      <ErrorBox title="Could not load Airspace for this issue" error={error} />
      {empty ? (
        <Text color="color.text.subtle">
          {`No Airspace sessions are linked to ${issueKey}. Work on this issue that does not report to Airspace is not visible here.`}
        </Text>
      ) : null}

      {view && !empty ? (
        <Stack space="space.300">
          <Text weight="medium">
            {`${plural(sessions.length, 'session')}, ${plural(overlaps.length, 'overlap')}, ${waiting ? `${plural(waiting, 'decision')} waiting` : 'no decisions waiting'}.`}
          </Text>

          {decisions.length ? (
            <Section title="Decisions" hint="Read both intents, then pick one option.">
              <DecisionList decisions={decisions} onDecided={refresh} />
            </Section>
          ) : null}

          <Section title="Work on this issue">
            {sessions.length ? (
              <Stack space="space.100">
                {sessions.map((s) => (
                  <Stack key={s.id} space="space.025">
                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      <SessionTag session={s} />
                      <Text size="small">{s.branch}</Text>
                      <Lozenge appearance={sessionStatusAppearance(s.status)}>{s.status}</Lozenge>
                      <Text size="small" color="color.text.subtle">{`seen ${relativeTime(s.lastSeen)}`}</Text>
                    </Inline>
                    {s.intent ? <Text size="small">{s.intent}</Text> : null}
                  </Stack>
                ))}
              </Stack>
            ) : (
              <Text color="color.text.subtle">No sessions on this issue; the overlaps below come from other issues.</Text>
            )}
          </Section>

          <Section title="Overlaps">
            <OverlapsTable overlaps={overlaps} />
          </Section>
        </Stack>
      ) : null}

      <Inline space="space.100" alignBlock="center">
        <Button appearance="subtle" onClick={refresh} isDisabled={busy}>
          {busy ? 'Refreshing…' : 'Refresh'}
        </Button>
        <Text size="small" color="color.text.subtle">Full radar: project sidebar, Airspace.</Text>
      </Inline>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
