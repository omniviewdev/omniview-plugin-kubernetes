import type { StatusSummaryItem } from '@omniviewdev/kit';

import type { KindCommands } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { counted } from '../detail/text';

import { secretDetail } from './object';
import { secretRow, type SecretRow } from './row';

// The page of one Secret: the type, whether it is immutable and how many keys it holds. The page NEVER shows what a Secret holds: not a value, and not the name of a key. It reads the object member by member
// (`./object.ts`: `secretDetail`) and never walks `data`; the count of keys is the list's own (`secretRow`). The annotations pass the shared rule that keeps a credential's value out of the data.

const summaryOf = ({ keys }: SecretRow): readonly StatusSummaryItem[] => (keys === undefined ? [] : [{ text: counted(keys, 'key') }]);

export const secretOverview = overviewModel((host): KindOverview => {
  const row = secretRow(host);
  const { metadata, immutable } = secretDetail(host);
  const { labels, annotations } = detailMeta(metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    summary: summaryOf(row),
    details: facts(textFact('type', 'Type', row.type, { mono: true }), textFact('immutable', 'Immutable', immutable === true ? 'Yes' : undefined)),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});

/** The commands of a Secret's header: Delete and the menu, as a ConfigMap's. Every one of them is offered unavailable (`../detail/commands.ts`). */
export function secretCommands(): KindCommands {
  return {
    danger: { id: 'delete', label: 'Delete' },
    menu: [{ id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
  };
}
