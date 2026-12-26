import type { MeterReference } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { member, objects, text } from '../kinds/object';
import { quantityOf } from '../kinds/quantity';

import type { Resource } from './words';

// What a usage is measured against, read from the object the host's record holds.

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

/** What a Pod's usage is read against: its request, and its limit where every container has one. */
export function podReferences(record: HostRecord | undefined, resource: Resource): readonly MeterReference[] {
  if (record === undefined) {
    return [];
  }

  const request = podAmount(record, 'requests', resource);
  const limit = podAmount(record, 'limits', resource);
  return [
    ...(request === undefined ? [] : [{ role: 'target' as const, name: 'Request', value: request }]),
    ...(limit === undefined ? [] : [{ role: 'ceiling' as const, name: 'Limit', value: limit }]),
  ];
}

/** Why nothing bounds a Pod's usage, where `podReferences` answers none: not every container saying is another thing than none, and neither is not knowing. */
export function podUnbounded(record: HostRecord, resource: Resource): string {
  const spec = member(record.record.body, 'spec');
  const containers = objects(member(spec, 'containers'));
  if (containers === undefined || containers.length === 0) {
    return 'Requests and limits are not known.';
  }

  const sidecars = objects(member(spec, 'initContainers'))?.filter((container) => container.restartPolicy === 'Always') ?? [];
  const some = [...containers, ...sidecars].some((container) => ['requests', 'limits'].some((field) => (quantityOf(text(member(member(container.resources, field), resource))) ?? 0) > 0));
  return some ? 'Not every container has a request or limit.' : 'No request or limit.';
}

/** A Node's usage is read against what it can allocate to Pods. */
export function nodeReferences(record: HostRecord | undefined, resource: Resource): readonly MeterReference[] {
  const value = quantityOf(text(member(member(member(record?.record.body, 'status'), 'allocatable'), resource)));
  return value === undefined || value <= 0 ? [] : [{ role: 'ceiling', name: 'Allocatable', value }];
}
