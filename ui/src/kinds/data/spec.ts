import type { DetailTab } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { ObjectData } from './entries';

// What a kind says of its data, for the Data tab: the page draws any kind that has it and knows no kind. What differs between a ConfigMap and a Secret is here as data: whether the record holds the values or they are
// covered until a person asks, and how to read the entries from a record.

export type DataSpec = {
  /** What the object is called in the page's words: `ConfigMap`. */
  readonly noun: string;
  /** The record holds no value: every one is covered until a press of Reveal reads it, and the page never holds more than a person asked for. */
  readonly covered: boolean;
  /** The data a record holds. Undefined for a record that is not the kind's object. */
  readonly dataOf: (record: HostRecord) => ObjectData | undefined;
};

export const DATA_TAB = { id: 'data', label: 'Data', icon: 'database' } as const satisfies DetailTab;
