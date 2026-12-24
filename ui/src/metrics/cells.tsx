import { formatUnit, Meter, MissingValue, Pending } from '@omniviewdev/kit';

import type { KindDefinition, KindRow } from '../kinds/definition';

import styles from './cells.module.css';
import { useMetricRead } from './list';
import { RESOURCES, shareOf } from './words';

type MetricCellProps<TRow> = {
  readonly resource: (typeof RESOURCES)[number];
  readonly metrics: NonNullable<KindDefinition<KindRow & TRow>['metrics']>;
  readonly row: KindRow & TRow;
};

/** One row's usage: with a bar against what bounds it, or alone where nothing does. */
export function MetricCell<TRow>({ resource, metrics, row }: MetricCellProps<TRow>) {
  const read = useMetricRead(row, resource.signal);
  if (read.kind === 'pending') {
    return <Pending>Reading</Pending>;
  }

  if (read.kind === 'none') {
    return <MissingValue reason={read.reason} />;
  }

  const used = formatUnit(read.value, resource.unit);
  const bound = metrics.bound(row, resource.id);
  if (bound === undefined) {
    return <span className={styles.text}>{used}</span>;
  }

  const share = shareOf(read.value, bound, resource.unit);
  return (
    <span className={styles.fit}>
      <Meter
        label={resource.label}
        max={bound.value}
        parts={[{ value: read.value, label: share.words, ...(share.tone === undefined ? {} : { tone: share.tone }) }]}
        size="micro"
        valueText={used}
        valueWidth={10}
      />
    </span>
  );
}
