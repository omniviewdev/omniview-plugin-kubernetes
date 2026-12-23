import { SectionCard, Timeline } from '@omniviewdev/kit';

import { nowMark, type LifecycleModel } from '../../probes';
import { useClock } from '../useClock';

import styles from './sections.module.css';

const seconds = (value: number): string => String(value);

export type LifecycleSectionProps = {
  readonly model: readonly LifecycleModel[];
  /** When the current run of a container that is running and has not started began, in epoch milliseconds: Start has a line at the moment from then on, kept current by a clock of the section's own. Absent: no line, and no clock. */
  readonly waitingSince?: number | undefined;
};

/**
 * How a container starts, runs and stops: a timeline for each that has rows, each on its own axis in seconds, with one width of its labels and of its handlers so that the three line up. Each is a group of its own: a gap above it, and its word (Start, Run,
 * Stop) where its axis begins, which is the timeline's caption, so that three axes are not read as one chart. Nothing for a container with no probe, no hook and the default grace. The clock is here and not in the panel: a tick draws this section again and
 * nothing else of the panel.
 */
export function LifecycleSection({ model, waitingSince }: LifecycleSectionProps) {
  const counting = model.some((timeline) => timeline.id === 'start') ? waitingSince : undefined;
  const now = useClock(counting);
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Lifecycle" level={3} pad>
      <div className={styles.phases}>
        {model.map((timeline) => (
          <Timeline
            key={timeline.id}
            label={timeline.label}
            caption={timeline.label}
            domain={timeline.domain}
            format={seconds}
            unit="s"
            rows={timeline.rows}
            labelWidth={96}
            metaWidth={240}
            {...(timeline.id === 'start' && counting !== undefined ? { now: nowMark(Math.max(0, (now - counting) / 1_000)) } : {})}
          />
        ))}
      </div>
    </SectionCard>
  );
}
