import React, { useRef, useState } from 'react';
import { Box, Stack, Inline, Heading, Text, Lozenge, Button, Textfield, SectionMessage, Tooltip, xcss } from '@forge/react';
import { call } from './api.js';
import { SessionTag } from './Sections.jsx';
import { decisionStateAppearance, decisionStateLabel, lineRange, needsDecision, optionLabel, relativeTime } from '../format.js';

const cardStyle = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
  padding: 'space.200',
});
const sideStyle = xcss({
  backgroundColor: 'color.background.neutral',
  borderRadius: 'border.radius',
  padding: 'space.150',
  width: '50%',
});

function Side({ letter, session }) {
  return (
    <Box xcss={sideStyle}>
      <Stack space="space.075">
        <Inline space="space.075" alignBlock="center" shouldWrap>
          <Text weight="bold">Side {letter}</Text>
          <SessionTag session={session} />
        </Inline>
        <Text>{session && session.intent ? `"${session.intent}"` : 'No intent declared.'}</Text>
        <Text size="small" color="color.text.subtle">
          {[session && session.issueKey, session && session.branch].filter(Boolean).join(' · ')}
        </Text>
      </Stack>
    </Box>
  );
}

/**
 * One decision: both intents side by side, who decides, and one button per option.
 * onDecided() is called after a successful decide so the parent can refresh.
 */
export function DecisionCard({ decision: d, onDecided }) {
  // Uncontrolled note: a controlled Textfield drops keystrokes while the bridge round-trips (seen live).
  const noteRef = useRef('');
  const [noteKey, setNoteKey] = useState(0);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const open = needsDecision(d);

  const decide = async (choice) => {
    setBusy(choice);
    setError(null);
    const res = await call('decide', { decisionId: d.id, choice, note: noteRef.current.trim() || null });
    setBusy(null);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    noteRef.current = '';
    setNoteKey((k) => k + 1);
    if (onDecided) onDecided(res.decision);
  };

  return (
    <Box xcss={cardStyle}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={decisionStateAppearance(d.state)} isBold>
            {decisionStateLabel(d.state)}
          </Lozenge>
          {d.escalated ? (
            <Tooltip content="This decision went stale again within the hour, so it was escalated to the project lead.">
              <Lozenge appearance="removed">escalated</Lozenge>
            </Tooltip>
          ) : null}
          <Heading size="xsmall">
            {d.path}
            {d.lines ? `, ${lineRange(d.lines)}` : ''}
          </Heading>
        </Inline>

        <Text>
          {'Both sides are changing the same code. '}
          {open ? 'Pick what should happen; the merge check will follow your choice.' : ''}
        </Text>

        <Inline space="space.150" alignBlock="stretch">
          <Side letter="A" session={d.a} />
          <Side letter="B" session={d.b} />
        </Inline>

        <Text size="small" color="color.text.subtle">
          {`Who decides: ${d.owner ? d.owner.displayName : 'no owner found, anyone on the project can decide'}`}
          {d.jiraKey ? ` · Jira: ${d.jiraKey}` : ''}
          {d.createdAt ? ` · raised ${relativeTime(d.createdAt)}` : ''}
        </Text>

        {d.state === 'STALE' ? (
          <SectionMessage appearance="warning" title="Stale: the code changed after this was decided">
            <Text>{d.staleReason || 'The overlapping lines changed.'}</Text>
            {d.choice ? <Text>{`Previous choice: ${optionLabel(d.choice, d)}. Confirm it or choose again.`}</Text> : null}
          </SectionMessage>
        ) : null}

        {d.state === 'DECIDED' || d.state === 'CLOSED' ? (
          <Text weight="medium">
            {`Decided: ${optionLabel(d.choice, d)}`}
            {d.decidedAt ? ` (${relativeTime(d.decidedAt)})` : ''}
            {d.note ? `. Note: ${d.note}` : ''}
          </Text>
        ) : null}

        {open ? (
          <Stack space="space.100">
            <Textfield
              name={`note-${d.id}`}
              placeholder="Optional note for both sides (e.g. 'rebase after A merges')"
              key={`note-${d.id}-${noteKey}`}
              defaultValue=""
              onChange={(e) => { noteRef.current = e.target.value; }}
            />
            <Stack space="space.075" alignInline="start">
              {(d.options || []).map((o) => (
                <Button
                  key={o.choice}
                  appearance="primary"
                  isDisabled={busy !== null}
                  onClick={() => decide(o.choice)}
                >
                  {busy === o.choice ? 'Saving…' : o.label || optionLabel(o.choice, d)}
                </Button>
              ))}
            </Stack>
          </Stack>
        ) : null}

        {error ? (
          <SectionMessage appearance="error" title="Could not save the decision">
            <Text>{error}</Text>
          </SectionMessage>
        ) : null}
      </Stack>
    </Box>
  );
}

/** All decisions, open first. */
export function DecisionList({ decisions, onDecided, emptyText }) {
  if (!decisions || !decisions.length) {
    return <Text color="color.text.subtle">{emptyText || 'No decisions. Decisions appear when two sessions change the same lines.'}</Text>;
  }
  return (
    <Stack space="space.200">
      {decisions.map((d) => (
        <DecisionCard key={d.id} decision={d} onDecided={onDecided} />
      ))}
    </Stack>
  );
}
