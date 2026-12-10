import { Chip, KeyValue, Link, Meter, Notice, SectionCard, type KeyValueRow } from '@omniviewdev/kit';

import type { PodAffinityRow, Placement } from '../../scheduling';
import { placementIsEmpty } from '../../scheduling';
import type { Resolve } from '../../sections';

import styles from './sections.module.css';

const chip = (text: string, key = text) => (
  <Chip key={key} size="small" mono cut="middle">
    {text}
  </Chip>
);

/** The weight of what the scheduler only prefers, 1 to 100, as a short bar; a requirement it must meet has none. */
function Weight({ weight }: { readonly weight: number }) {
  return (
    <span className={styles.weight}>
      <Meter label="Weight" max={100} size="micro" parts={[{ value: weight, label: `Weight ${String(weight)}` }]} valueText={String(weight)} valueWidth={4} />
    </span>
  );
}

function Named({ name, group, kind, resolve }: { readonly name: string; readonly group: string; readonly kind: string; readonly resolve: Resolve }) {
  const target = resolve({ group, kind, name });
  return target === undefined ? <span>{name}</span> : <Link to={target}>{name}</Link>;
}

function Affinities({ rows }: { readonly rows: readonly PodAffinityRow[] }) {
  return (
    <div className={styles.alternatives}>
      {rows.map((row, index) => (
        <div key={`${String(index)}:${row.topology}`} className={styles.preferredRow}>
          {row.weight === undefined ? null : <Weight weight={row.weight} />}
          {row.selector.map((text) => chip(text))}
          {row.topology === '' ? null : <Chip size="small" tone="muted" icon="layers">{row.topology}</Chip>}
        </div>
      ))}
    </div>
  );
}

function rowsOf(placement: Placement, resolve: Resolve): readonly KeyValueRow[] {
  const rows: Array<KeyValueRow | undefined> = [
    placement.node === undefined ? undefined : { id: 'node', label: 'Node', value: <Named name={placement.node} group="" kind="Node" resolve={resolve} /> },
    placement.selector.length === 0 ? undefined : { id: 'selector', label: 'Node selector', value: <span className={styles.chips}>{placement.selector.map((text) => chip(text))}</span> },
    placement.required.length === 0
      ? undefined
      : {
        id: 'required',
        label: 'Required',
        value: (
          <div className={styles.alternatives}>
            {placement.required.map((terms, index) => (
              <div key={terms.join('\u0000') + String(index)} className={styles.preferredRow}>
                {index === 0 ? null : <span className={styles.muted}>or</span>}
                {terms.map((text) => chip(text))}
              </div>
            ))}
          </div>
        ),
      },
    placement.preferred.length === 0
      ? undefined
      : {
        id: 'preferred',
        label: 'Preferred',
        value: (
          <div className={styles.alternatives}>
            {placement.preferred.map((entry, index) => (
              <div key={entry.requirements.join('\u0000') + String(index)} className={styles.preferredRow}>
                <Weight weight={entry.weight} />
                {entry.requirements.map((text) => chip(text))}
              </div>
            ))}
          </div>
        ),
      },
    placement.together.length === 0 ? undefined : { id: 'together', label: 'Together with', value: <Affinities rows={placement.together} /> },
    placement.apart.length === 0 ? undefined : { id: 'apart', label: 'Apart from', value: <Affinities rows={placement.apart} /> },
    placement.spread.length === 0
      ? undefined
      : {
        id: 'spread',
        label: 'Spread',
        value: (
          <div className={styles.alternatives}>
            {placement.spread.map((row, index) => (
              <div key={`${String(index)}:${row.topology}`} className={styles.spreadRow}>
                <Chip size="small" tone={row.hard ? 'neutral' : 'muted'} mono cut="middle">{`${row.topology}${row.skew === undefined ? '' : ` \u00b7 skew \u2264 ${String(row.skew)}`}`}</Chip>
                {row.selector.map((text) => chip(text))}
              </div>
            ))}
          </div>
        ),
      },
    placement.tolerations.length === 0
      ? undefined
      : {
        id: 'tolerations',
        label: 'Tolerations',
        value: (
          <span className={styles.chips}>
            {placement.tolerations.map((text) => (
              <Chip key={text} size="small" mono cut="middle" icon="umbrella">
                {text}
              </Chip>
            ))}
          </span>
        ),
      },
    placement.priority === undefined
      ? undefined
      : {
        id: 'priority',
        label: 'Priority',
        value: (
          <span className={styles.priorityRow}>
            {placement.priority.name === undefined ? null : <Named name={placement.priority.name} group="scheduling.k8s.io" kind="PriorityClass" resolve={resolve} />}
            {placement.priority.value === undefined ? null : <span className={styles.muted}>{String(placement.priority.value)}</span>}
            {placement.priority.preemption === undefined ? null : (
              <Chip size="small" tone="muted">
                Never preempts
              </Chip>
            )}
          </span>
        ),
      },
    placement.scheduler === undefined ? undefined : { id: 'scheduler', label: 'Scheduler', value: placement.scheduler, mono: true },
    placement.runtime === undefined ? undefined : { id: 'runtime', label: 'Runtime', value: <Named name={placement.runtime} group="node.k8s.io" kind="RuntimeClass" resolve={resolve} /> },
    placement.gates.length === 0 ? undefined : { id: 'gates', label: 'Gates', value: <span className={styles.chips}>{placement.gates.map((text) => chip(text))}</span> },
  ];
  return rows.filter((row): row is KeyValueRow => row !== undefined);
}

/**
 * Where the Pod may run, or where the Pods of a template may: the node it is on (a link), the selector, the affinities (what is required, what is preferred with its weight as a bar, what it keeps together with and apart from), the spread, the
 * tolerations the Pod asks for beyond the ones every Pod is given, its priority and its runtime. A Pod the scheduler could not place says so above the rows, in the scheduler's own words.
 */
export function PlacementSection({ model, resolve }: { readonly model: Placement; readonly resolve: Resolve }) {
  if (placementIsEmpty(model)) {
    return null;
  }

  const rows = rowsOf(model, resolve);
  return (
    <SectionCard title="Placement" pad>
      {model.unscheduled === undefined ? null : (
        <div className={styles.notice} data-ov-prose="data">
          <Notice tone="error">{model.unscheduled}</Notice>
        </div>
      )}
      {rows.length === 0 ? null : <KeyValue rows={rows} labelWidth={130} />}
    </SectionCard>
  );
}
