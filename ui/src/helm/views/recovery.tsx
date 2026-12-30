import { Badge, Button, KeyValue, LoadingBody, Notice, SectionCard, Stack, Text, ViewFrame } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { useBegun } from '../press';
import type { ReleaseFacts } from './facts';
import { brief, isActive, stopOf, type RecoveryPlan, type Standing } from './operations';
import { Age, Unknown } from './parts';
import { ChangeHeader, ChecksCard, PlanNotices, startOn, type ChangeAct } from './planned';
import { RefIn } from './refs';
import styles from './views.module.css';
import { rev } from './words';

const hookMarks: Readonly<Record<string, ReactNode>> = {
  active: <Badge status="progress" label="Running" />, succeeded: <Badge status="healthy" label="Succeeded" />, failed: <Badge status="error" label="Failed" />, gone: <Badge status="stopped" label="Not found" />,
};

/** The review of the one write that ends an operation without a result: its record is marked failed. It is no rollback, and no object changes. */
export function Recovery({ facts, standing, act }: { readonly facts: ReleaseFacts; readonly standing: Standing<RecoveryPlan>; readonly act: ChangeAct & { readonly review?: ((to: number) => void) | undefined; readonly uninstall?: (() => void) | undefined } }) {
  const { plan, run, now, sent } = standing, { release, head, deployed } = facts;
  // The record says that it is done. The answer of the call says it earlier, about the very record of the plan.
  const recorded = plan && head.number === plan.record.revision && head.status === 'Failed', answered = sent?.state === 'over' && sent.outcome.status === 'ok';
  const done = recorded || answered, holds = isActive(run), stop = stopOf(standing);
  const begin = useBegun(plan?.id, act.start);
  const { review, uninstall } = act, target = deployed?.number ?? facts.rollback?.to;
  return <ViewFrame label={`Recover ${release.name}`} header={<ChangeHeader title={`Recover ${release.name}`} crumb="Recovery" icon="undo" facts={facts} act={act}
    state={done ? { role: 'info', label: 'Marked as failed' } : holds ? { role: 'attention', label: 'Blocked' } : stop ? stop.face : { role: 'info', label: 'Ready' }}
    lines={[{ text: plan ? `${rev(plan.record.revision)} ${plan.record.status}` : `${rev(head.number)} ${head.status}` }, ...(plan?.deployed ? [{ text: `${rev(plan.deployed.revision)} deployed` }] : [])]}
    primary={{ id: 'start', label: startOn(plan ? `Mark ${rev(plan.record.revision)} as failed` : 'Mark as failed', facts), disabledReason: done ? 'Already marked' : holds ? 'Run in progress' : stop?.reason, onSelect: begin }} />}>
    <div className={styles.change}><Stack gap={16}>
      {done && plan ? <Notice tone="success" live="status" title={`${rev(plan.record.revision)} marked as failed`} actions={<>{review && target !== undefined && <Button size="compact" icon="undo" onClick={() => { review(target); }}>{`Review rollback to ${rev(target)}…`}</Button>}{uninstall && target === undefined && <Button size="compact" icon="trash" tone="danger" onClick={uninstall}>Uninstall…</Button>}<Button size="compact" onClick={act.openRelease}>Open release</Button></>} />
        : holds ? <Notice tone="warning" title="Run in progress" actions={<Button size="compact" icon="activity" onClick={act.openRun}>Open run</Button>} />
        : <PlanNotices noun="recovery" facts={facts} act={act} standing={standing} />}
      {!plan && !standing.refused && <LoadingBody label="Recovery" columns={2} />}
      {plan && <div className={styles.review}>
        <SectionCard title="Operation" pad>
          <KeyValue rows={[
            { label: 'Started', value: plan.record.at && <Age at={plan.record.at} now={now} /> },
            { label: 'Last write', value: plan.lastWrite ? <Age at={plan.lastWrite} now={now} /> : <Unknown /> },
            { label: 'Client', value: plan.writer ?? <Unknown /> },
            ...plan.hooks.map(({ id, state }) => ({ id, label: 'Hook', value: <span className={styles.facts}>{hookMarks[state] ?? <Unknown />}<RefIn connection={facts.connection} id={id} home={facts.release} /></span> })),
            // Nobody can see whether another client still works on it. The person has to know.
            ...(plan.safeWhen.length ? [{ label: 'Only when', value: <Text>{brief(plan.safeWhen[0])}</Text> }] : []),
          ]} />
        </SectionCard>
        <ChecksCard connection={facts.connection} home={facts.release} checks={plan.checks} warnings={plan.warnings} spelled />
      </div>}
    </Stack></div>
  </ViewFrame>;
}
