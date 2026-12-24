import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { cellFact, facts, momentFact, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { countCell, statusCell } from '../display';
import { isObject, type Json } from '../object';

import { eventRow } from './row';

// The page of one Event: what happened, to which object, how often, when, who said it and the whole message.

const NOTHING: Json = {};

export const eventOverview = overviewModel((host, resolve): KindOverview => {
  const row = eventRow(host);
  const body = host.record.body;
  const { labels, annotations } = detailMeta((isObject(body) ? body : NOTHING).metadata);
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      row.status === undefined ? undefined : cellFact('type', 'Type', statusCell(row.status, '')),
      textFact('reason', 'Reason', row.reason),
      refFact('object', 'Object', row.involved, { text: row.object, resolve: row.builtin ? resolve : undefined }),
      cellFact('count', 'Count', countCell(row.count, '')),
      momentFact('firstSeen', 'First seen', row.firstSeen),
      momentFact('lastSeen', 'Last seen', row.lastSeen),
      textFact('source', 'Source', row.source),
      textFact('message', 'Message', row.message, { wide: true }),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
