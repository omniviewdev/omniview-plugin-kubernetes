import type { DetailListSection, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, strings } from '../detail/object';
import { overviewModel, type KindOverview } from '../detail/overview';
import type { CellRow } from '../detail/table';
import { limitColumns, limitRows } from '../namespaces/sections';
import { isObject, member, objects, text, type Json } from '../object';

import { limitRangeRow } from './row';

// The page of one LimitRange: for each type and resource it limits, the minimum, the maximum, the defaults a container is given and the most a limit may be of its request, as a Namespace's page draws them.

const NOTHING: Json = {};

export const limitRangeOverview = overviewModel((host): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const limits = (objects(member(body.spec, 'limits')) ?? []).map((item) => ({
    type: text(item.type) ?? '',
    min: strings(item.min),
    max: strings(item.max),
    default: strings(item.default),
    defaultRequest: strings(item.defaultRequest),
    maxLimitRequestRatio: strings(item.maxLimitRequestRatio),
  }));
  const rows = limitRows({ name: meta.name ?? '', limits });
  const section: DetailTableSection<CellRow> | DetailListSection = rows.length === 0
    ? { id: 'limits', kind: 'list', title: 'Limits', priority: 20, rows: [{ id: 'none', title: { kind: 'text', text: 'No limits' }, detail: 'The object states no limit.' }] }
    : { id: 'limits', kind: 'table', title: 'Limits', count: rows.length, priority: 20, placement: 'main', columns: limitColumns(rows, 'own'), rows, getRowKey: (row) => row.id };
  return {
    state: undefined,
    createdAt: limitRangeRow(host).createdAt,
    details: [],
    sections: [section],
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
