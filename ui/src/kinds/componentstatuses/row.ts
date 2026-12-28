import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';
import { statusOf, type KindStatus } from '../status';

import { componentStatusObject } from './object';

/** What the list holds of one ComponentStatus. A field the object does not hold is undefined. */
export type ComponentStatusRow = KindRow & {
  /** kubectl's STATUS: `Healthy` or `Unhealthy`, and `Unknown` for a condition that says neither. */
  readonly status: KindStatus | undefined;
  readonly message: string | undefined;
  readonly error: string | undefined;
};

const WORDS: Readonly<Record<string, string>> = { True: 'Healthy', False: 'Unhealthy' };

export const { row: componentStatusRow, rows: componentStatusRows, searchText: componentStatusSearchText, record: componentStatusRecord } = rowModel(
  (host): ComponentStatusRow => {
    const component = componentStatusObject(host);
    const { healthy } = component;
    return {
      ...identityOf(host, component, false),
      status: healthy === undefined ? undefined : statusOf(WORDS[healthy.status ?? ''] ?? 'Unknown'),
      message: healthy?.message,
      error: healthy?.error,
    };
  },
  (row) => [row.name, row.status?.word, row.message, row.error],
  true,
);
