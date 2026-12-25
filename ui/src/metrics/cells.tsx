import { Meter, MissingValue, usageScale } from '@omniviewdev/kit';

import type { KindDefinition, KindRow } from '../kinds/definition';

import { useMetricRead } from './list';
import { amount, RESOURCES } from './words';

type MetricCellProps<TRow> = {
  readonly resource: (typeof RESOURCES)[number];
  readonly metrics: NonNullable<KindDefinition<KindRow & TRow>['metrics']>;
  readonly row: KindRow & TRow;
};

/** One row's usage: the number over a bar against its references. It has one shape while it is read and with a value. */
export function MetricCell<TRow>({ resource, metrics, row }: MetricCellProps<TRow>) {
  const read = useMetricRead(row, resource.signal);
  if (read.kind === 'none') {
    return <MissingValue name="No value" reason={read.reason} />;
  }

  const value = read.kind === 'value' ? read.value : undefined;
  const format = (of: number) => amount(of, resource.unit);
  const { max, parts, marks, end, cap } = usageScale(value, metrics.references(row, resource.id), format);
  return (
    <Meter
      label={resource.label}
      size="micro"
      valuePlace="above"
      age={read.kind === 'value' ? read.age : undefined}
      valueText={value === undefined ? undefined : format(value)}
      max={max}
      parts={parts}
      marks={marks}
      end={end}
      cap={cap}
    />
  );
}
