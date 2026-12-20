import React from 'react';
import { Box, Stack, Inline, Heading, Text, Lozenge, DynamicTable, List, ListItem, SectionMessage, Tooltip } from '@forge/react';
import {
  kindAppearance,
  kindLabel,
  lineRange,
  planStepText,
  refName,
  relativeTime,
  sessionStatusAppearance,
  severityAppearance,
  severityHelp,
  severityLabel,
  sortOverlaps,
} from '../format.js';

/** "agent" / "human" lozenge followed by the session label. */
export function SessionTag({ session }) {
  if (!session) return <Text>unknown session</Text>;
  return (
    <Inline space="space.050" alignBlock="center">
      <Lozenge appearance={kindAppearance(session.kind)}>{kindLabel(session.kind)}</Lozenge>
      <Text weight="medium">{session.label || session.id}</Text>
    </Inline>
  );
}

export function SeverityLozenge({ severity }) {
  return (
    <Tooltip content={severityHelp(severity)}>
      <Lozenge appearance={severityAppearance(severity)} isBold={severity === 'HIGH'}>
        {severityLabel(severity)}
      </Lozenge>
    </Tooltip>
  );
}

export function SectionTitle({ children, hint, badge }) {
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Heading size="small">{children}</Heading>
        {badge || null}
      </Inline>
      {hint ? <Text size="small" color="color.text.subtle">{hint}</Text> : null}
    </Stack>
  );
}

export function ErrorBox({ title, error }) {
  if (!error) return null;
  return (
    <SectionMessage appearance="error" title={title || 'Something went wrong'}>
      <Text>{error}</Text>
    </SectionMessage>
  );
}

const cell = (key, content) => ({ key, content });

/** Radar: every session Airspace can see. */
export function RadarTable({ sessions, now }) {
  const head = {
    cells: [
      cell('who', 'Who'),
      cell('issue', 'Issue'),
      cell('branch', 'Branch'),
      cell('intent', 'Intent'),
      cell('status', 'Status'),
      cell('seen', 'Last seen'),
      cell('synced', 'Synced'),
    ],
  };
  const rows = (sessions || []).map((s) => ({
    key: s.id,
    cells: [
      cell('who', <SessionTag session={s} />),
      cell('issue', <Text>{s.issueKey || '—'}</Text>),
      cell('branch', <Text>{s.branch || '—'}</Text>),
      cell('intent', <Text>{s.intent || 'no intent declared'}</Text>),
      cell('status', <Lozenge appearance={sessionStatusAppearance(s.status)}>{s.status}</Lozenge>),
      cell('seen', <Text>{relativeTime(s.lastSeen, now)}</Text>),
      cell(
        'synced',
        s.synced ? (
          <Lozenge appearance="success">synced</Lozenge>
        ) : (
          <Tooltip content="This session has local changes Airspace has not received yet.">
            <Lozenge appearance="moved">not synced</Lozenge>
          </Tooltip>
        ),
      ),
    ],
  }));
  return <DynamicTable head={head} rows={rows} emptyView={<Text>No sessions reported in this repo.</Text>} />;
}

/** Overlaps between two sessions' changes, worst first. */
export function OverlapsTable({ overlaps }) {
  const head = {
    cells: [cell('sev', 'Severity'), cell('where', 'Where'), cell('a', 'Side A'), cell('b', 'Side B'), cell('dec', 'Decision')],
  };
  const rows = sortOverlaps(overlaps || []).map((o) => ({
    key: o.id,
    cells: [
      cell('sev', <SeverityLozenge severity={o.severity} />),
      cell(
        'where',
        <Stack space="space.0">
          <Text>{o.path}</Text>
          {o.pathB && o.pathB !== o.path ? <Text size="small" color="color.text.subtle">{`and ${o.pathB}`}</Text> : null}
        </Stack>,
      ),
      cell(
        'a',
        <Stack space="space.0">
          <SessionTag session={o.a} />
          <Text size="small" color="color.text.subtle">{lineRange(o.linesA) || '—'}</Text>
        </Stack>,
      ),
      cell(
        'b',
        <Stack space="space.0">
          <SessionTag session={o.b} />
          <Text size="small" color="color.text.subtle">{lineRange(o.linesB) || '—'}</Text>
        </Stack>,
      ),
      cell('dec', <Text>{o.decisionId ? 'see Decisions' : o.severity === 'POSSIBLE' ? 'maybe: check together' : '—'}</Text>),
    ],
  }));
  return <DynamicTable head={head} rows={rows} emptyView={<Text>No overlaps between the sessions Airspace can see.</Text>} />;
}

/** Suggested merge order. */
export function MergePlan({ plan }) {
  const steps = [...((plan && plan.steps) || [])].sort((x, y) => x.position - y.position);
  if (!steps.length) return <Text color="color.text.subtle">No merge order needed for the sessions Airspace can see.</Text>;
  return (
    <List type="ordered">
      {steps.map((st) => (
        <ListItem key={`${st.position}-${st.session && st.session.id}`}>
          <Text>{`${refName(st.session)}: ${planStepText(st)}`}</Text>
        </ListItem>
      ))}
    </List>
  );
}

/** Branches pushed without an Airspace session. Never claims there is nothing else. */
export function UnknownActivity({ unknown, now }) {
  const items = unknown || [];
  return (
    <Stack space="space.100">
      {items.length ? (
        <DynamicTable
          head={{ cells: [cell('branch', 'Branch'), cell('push', 'Last push'), cell('note', 'Note')] }}
          rows={items.map((u) => ({
            key: u.branch,
            cells: [
              cell('branch', <Lozenge appearance="default">{u.branch}</Lozenge>),
              cell('push', <Text>{u.lastPushAt ? relativeTime(u.lastPushAt, now) : 'unknown'}</Text>),
              cell('note', <Text>{u.note || 'No Airspace session for this branch.'}</Text>),
            ],
          }))}
        />
      ) : null}
      <SectionMessage appearance="information">
        <Text>
          {items.length
            ? 'Airspace cannot see what these branches change, so they may still conflict with the work above.'
            : 'No unknown branches reported. Branches pushed without Airspace are not visible here, so other work may still exist.'}
        </Text>
      </SectionMessage>
    </Stack>
  );
}

/** A titled page section. */
export function Section({ title, hint, badge, children }) {
  return (
    <Box>
      <Stack space="space.100">
        <SectionTitle hint={hint} badge={badge}>{title}</SectionTitle>
        {children}
      </Stack>
    </Box>
  );
}
