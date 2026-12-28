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
    // Holds `999.9 mCPU`, and the 60 px the kit's meter needs for its track with the room past it.
    width: 100,
    cell: (row) => <MetricCell resource={resource} metrics={metrics} row={row} />,
  }));
}
