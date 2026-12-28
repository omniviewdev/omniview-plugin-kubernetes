import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { isObject, member, type Json } from '../object';

import { priorityLevelConfigurationRow } from './row';

// The page of one PriorityLevelConfiguration: its shares and limits, and how it queues what it cannot serve at once.

const NOTHING: Json = {};

const number = (value: number | undefined): string | undefined => value?.toLocaleString('en-US');
const percent = (value: number | undefined): string | undefined => (value === undefined ? undefined : `${value}%`);

export const priorityLevelConfigurationOverview = overviewModel((host): KindOverview => {
  const row = priorityLevelConfigurationRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('type', 'Type', row.type),
      textFact('shares', 'Shares', number(row.shares)),
      textFact('exemptShares', 'Exempt shares', number(row.exemptShares)),
      textFact('lendable', 'Lendable', percent(row.lendable)),
      textFact('borrowing', 'Borrowing limit', percent(row.borrowing)),
      textFact('limitResponse', 'Limit response', row.limitResponse),
      textFact('queues', 'Queues', number(row.queues)),
      textFact('handSize', 'Hand size', number(row.handSize)),
      textFact('queueLength', 'Queue length limit', number(row.queueLength)),
    ),
    conditions: conditionRows(conditionInputs(member(body.status, 'conditions'))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
