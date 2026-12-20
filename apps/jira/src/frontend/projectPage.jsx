import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Box, Stack, Inline, Heading, Text, Button, Select, Spinner, EmptyState, SectionMessage, Badge, xcss } from '@forge/react';
import { call } from './components/api.js';
import { DecisionList } from './components/DecisionCard.jsx';
import { ErrorBox, MergePlan, OverlapsTable, RadarTable, Section, UnknownActivity } from './components/Sections.jsx';
import { needsDecision, relativeTime, sortDecisions, summaryText } from './format.js';

const REFRESH_MS = 30 * 1000;
const DEMO_REPO = 'demo/airspace-demo';

const pageStyle = xcss({ padding: 'space.200' });

function Explainer() {
  return (
    <SectionMessage appearance="discovery" title="What is this?">
      <Text>Airspace is a live radar of who is changing which code right now, AI agents and people, and where their changes will collide before anyone merges.</Text>
      <Text>When two changes touch the same lines, a decision appears below: pick what should happen and the merge check follows your choice.</Text>
    </SectionMessage>
  );
}

function App() {
  const [repos, setRepos] = useState(null); // null = loading
  const [demo, setDemo] = useState(false);
  const [repoId, setRepoId] = useState(null);
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // 'refresh' | 'demo' | 'reset'
  const [now, setNow] = useState(Date.now());
  const repoRef = useRef(null);
  repoRef.current = repoId;

  const load = useCallback(async (wantRepo) => {
    const r = await call('getRepos');
    if (!r.ok) {
      setError(r.error);
      setRepos((prev) => prev || []);
      return;
    }
    setRepos(r.repos || []);
    setDemo(!!r.demo);
    const ids = (r.repos || []).map((x) => x.repoId);
    const pick = wantRepo && ids.includes(wantRepo) ? wantRepo : repoRef.current && ids.includes(repoRef.current) ? repoRef.current : ids[0] || null;
    setRepoId(pick);
    if (!pick) {
      setView(null);
      setError(null);
      setNow(Date.now());
      return;
    }
    const o = await call('getOverview', { repoId: pick });
    if (!o.ok) setError(o.error);
    else {
      setView(o);
      setError(null);
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(() => load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const refresh = async (wantRepo) => {
    setBusy('refresh');
    await load(wantRepo);
    setBusy(null);
  };

  const loadDemo = async () => {
    setBusy('demo');
    const r = await call('loadDemo');
    if (!r.ok) setError(r.error);
    else await load(r.repoId || DEMO_REPO);
    setBusy(null);
  };

  const resetDemo = async () => {
    setBusy('reset');
    const r = await call('resetDemo');
    if (!r.ok) setError(r.error);
    else {
      if (repoRef.current === DEMO_REPO) setView(null);
      await load();
    }
    setBusy(null);
  };

  if (repos === null) {
    return (
      <Box xcss={pageStyle}>
        <Inline space="space.100" alignBlock="center">
          <Spinner />
          <Text>Loading Airspace…</Text>
        </Inline>
      </Box>
    );
  }

  const demoButton = (
    <Button appearance="primary" onClick={loadDemo} isDisabled={busy !== null}>
      {busy === 'demo' ? 'Loading demo…' : 'Load demo scenario'}
    </Button>
  );

  if (!repos.length) {
    return (
      <Box xcss={pageStyle}>
        <Stack space="space.200">
          <Heading size="large">Airspace</Heading>
          <Explainer />
          <ErrorBox title="Could not load Airspace" error={error} />
          <EmptyState
            header="No activity reported yet"
            description="Airspace shows work from agents and people who run the Airspace client or MCP tools. Load the demo scenario to see simulated agents collide and resolve a decision in a minute. No real Jira issues are created."
            primaryAction={demoButton}
          />
        </Stack>
      </Box>
    );
  }

  const decisions = sortDecisions((view && view.decisions) || []);
  const waiting = decisions.filter(needsDecision).length;
  const options = repos.map((r) => ({
    label: `${r.repoId}${r.repoId === DEMO_REPO ? ' (demo)' : ''} · ${r.sessions} sessions${r.openDecisions ? ` · ${r.openDecisions} open` : ''}`,
    value: r.repoId,
  }));
  const selected = options.find((o) => o.value === repoId) || null;
  const hasDemoRepo = demo || repos.some((r) => r.repoId === DEMO_REPO);

  return (
    <Box xcss={pageStyle}>
      <Stack space="space.300">
        <Stack space="space.150">
          <Heading size="large">Airspace</Heading>
          <Explainer />
        </Stack>

        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Box xcss={xcss({ minWidth: '320px' })}>
            <Select
              inputId="airspace-repo"
              options={options}
              value={selected}
              onChange={(opt) => opt && refresh(opt.value)}
              isDisabled={busy !== null}
            />
          </Box>
          <Button onClick={() => refresh()} isDisabled={busy !== null}>
            {busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
          </Button>
          {hasDemoRepo ? (
            <Button appearance="subtle" onClick={resetDemo} isDisabled={busy !== null}>
              {busy === 'reset' ? 'Resetting…' : 'Reset demo'}
            </Button>
          ) : (
            <Button appearance="subtle" onClick={loadDemo} isDisabled={busy !== null}>
              {busy === 'demo' ? 'Loading demo…' : 'Load demo scenario'}
            </Button>
          )}
          <Text size="small" color="color.text.subtle">
            {`Updated ${relativeTime(view && view.generatedAt ? view.generatedAt : now, now)} · refreshes every 30 s`}
          </Text>
        </Inline>

        <ErrorBox title="Could not load this repo" error={error} />

        {!view ? (
          <Inline space="space.100" alignBlock="center">
            <Spinner />
            <Text>Loading radar…</Text>
          </Inline>
        ) : (
          <Stack space="space.400">
            <Text weight="medium">{summaryText(view)}</Text>

            <Section
              title="Decisions"
              badge={<Badge appearance={waiting ? 'important' : 'default'}>{waiting}</Badge>}
              hint="Two sessions changing the same lines. Read both intents, then pick one option."
            >
              <DecisionList decisions={decisions} onDecided={() => refresh()} />
            </Section>

            <Section title="Radar: who is working where" hint="Every session reporting to Airspace in this repo.">
              <RadarTable sessions={view.sessions} now={now} />
            </Section>

            <Section
              title="Overlaps"
              hint="HIGH = same lines · MED = within 10 lines · possible = shared name, maybe a silent conflict · LOW = same file, far apart."
            >
              <OverlapsTable overlaps={view.overlaps} />
            </Section>

            <Section title="Merge plan" hint="Suggested merge order so overlapping work lands without surprises.">
              <MergePlan plan={view.plan} />
            </Section>

            <Section title="Unknown activity" hint="Work Airspace cannot see.">
              <UnknownActivity unknown={view.unknown} now={now} />
            </Section>
          </Stack>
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
