import { SectionCard, Timeline } from '@omniviewdev/kit';

import type { LifecycleModel } from '../../probes';

import styles from './sections.module.css';

const seconds = (value: number): string => String(value);

/**
 * How a container starts, runs and stops: a timeline for each that has rows, each on its own axis in seconds, with one width of its labels and of its handlers so that the three line up. Each is a group of its own: a gap above it, and its word (Start, Run,
 * Stop) where its axis begins, in the empty cell of the label column, so that three axes are not read as one chart. Nothing for a container with no probe, no hook and the default grace.
 */
export function LifecycleSection({ model }: { readonly model: readonly LifecycleModel[] }) {
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Lifecycle" level={3} pad>
      <div className={styles.phases}>
        {model.map((timeline) => (
          <div key={timeline.id} className={styles.phase} data-phase={timeline.id}>
            <span className={styles.phaseName} aria-hidden="true" data-phase-name="">
              {timeline.label}
            </span>
            <Timeline label={timeline.label} domain={timeline.domain} format={seconds} unit="s" rows={timeline.rows} labelWidth={96} metaWidth={240} {...(timeline.now === undefined ? {} : { now: timeline.now })} />
          </div>
        ))}
      </div>
    </SectionCard>
  );
}
