import type { DataTableColumn } from '@omniviewdev/kit';

import type { KindDefinition, KindRow } from '../kinds/definition';

import { MetricCell } from './cells';
import { RESOURCES } from './words';

/** The CPU and Memory columns of a list. Only the rows on screen are measured, so they have no order over the whole list and do not sort. */
export function metricColumns<TRow extends KindRow>(metrics: NonNullable<KindDefinition<TRow>['metrics']>): ReadonlyArray<DataTableColumn<TRow>> {
  return RESOURCES.map((resource) => ({
    id: resource.id,
    header: resource.label,
    fit: 'fixed',
    // The kit's meter needs a 60 px track and 10 characters of value beside it: in a narrower column the value is cut.
    width: 168,
    cell: (row) => <MetricCell resource={resource} metrics={metrics} row={row} />,
  }));
}
