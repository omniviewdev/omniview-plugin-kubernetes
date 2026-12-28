import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, member, metadataOf, text, type ObjectMeta } from '../object';

// The part of a PriorityLevelConfiguration that the list reads. A level is `Limited` or `Exempt`, and each keeps its shares under its own member.

export type PriorityLevelConfigurationObject = {
  readonly metadata?: ObjectMeta;
  readonly type?: string;
  readonly limited?: {
    readonly shares?: number;
    readonly lendable?: number;
    readonly borrowing?: number;
    readonly limitResponse?: string;
    readonly queues?: number;
    readonly handSize?: number;
    readonly queueLength?: number;
  };
  readonly exempt?: { readonly shares?: number; readonly lendable?: number };
};

function toPriorityLevelConfiguration(value: unknown): PriorityLevelConfigurationObject {
  if (!isObject(value)) {
    return {};
  }

  const spec = isObject(value.spec) ? value.spec : {};
  const { limited, exempt } = spec;
  const response = member(limited, 'limitResponse');
  const queuing = member(response, 'queuing');
  return {
    metadata: metadataOf(value.metadata),
    type: text(spec.type),
    limited: isObject(limited)
      ? {
        shares: count(limited.nominalConcurrencyShares),
        lendable: count(limited.lendablePercent),
        borrowing: count(limited.borrowingLimitPercent),
        limitResponse: text(member(response, 'type')),
        queues: count(member(queuing, 'queues')),
        handSize: count(member(queuing, 'handSize')),
        queueLength: count(member(queuing, 'queueLengthLimit')),
      }
      : undefined,
    exempt: isObject(exempt) ? { shares: count(exempt.nominalConcurrencyShares), lendable: count(exempt.lendablePercent) } : undefined,
  };
}

/** The PriorityLevelConfiguration a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function priorityLevelConfigurationObject(host: HostRecord): PriorityLevelConfigurationObject {
  return toPriorityLevelConfiguration(host.record.body);
}
