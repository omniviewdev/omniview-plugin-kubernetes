import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { member, objects, text } from '../kinds/object';
import { quantityOf } from '../kinds/quantity';

import type { Resource } from './words';

// What a usage is measured against, read from the object the host's record holds.

/** An amount a usage is a share of, and how a person says which it is. */
export type Bound = { readonly value: number; readonly words: 'the limit' | 'the request' | 'capacity' };

/**
 * What a Pod's running containers (its app containers and sidecars) ask for, or may use at most: nothing unless every one of them says it, or the Pod says it for them all
 * (`spec.resources`). A limit of 0 is no limit.
 */
export function podAmount(record: HostRecord, field: 'requests' | 'limits', resource: Resource): number | undefined {
  const spec = member(record.record.body, 'spec');
  const whole = quantityOf(text(member(member(member(spec, 'resources'), field), resource)));
  if (whole !== undefined) {
    return whole > 0 ? whole : undefined;
  }

  let sum = 0;
  const sidecars = objects(member(spec, 'initContainers'))?.filter((container) => container.restartPolicy === 'Always') ?? [];
  for (const container of [...(objects(member(spec, 'containers')) ?? []), ...sidecars]) {
    const amount = quantityOf(text(member(member(container.resources, field), resource)));
    if (amount === undefined || (amount === 0 && field === 'limits')) {
      return undefined;
    }

    sum += amount;
  }

  return sum > 0 ? sum : undefined;
}

/** A Pod's usage is a share of its limit, else of its request, else of nothing. */
export function podBound(record: HostRecord | undefined, resource: Resource): Bound | undefined {
  if (record === undefined) {
    return undefined;
  }

  const limit = podAmount(record, 'limits', resource);
  if (limit !== undefined) {
    return { value: limit, words: 'the limit' };
  }

  const request = podAmount(record, 'requests', resource);
  return request === undefined ? undefined : { value: request, words: 'the request' };
}

/** A Node's usage is a share of its capacity. */
export function nodeBound(record: HostRecord | undefined, resource: Resource): Bound | undefined {
  const value = quantityOf(text(member(member(member(record?.record.body, 'status'), 'capacity'), resource)));
  return value === undefined || value <= 0 ? undefined : { value, words: 'capacity' };
}
