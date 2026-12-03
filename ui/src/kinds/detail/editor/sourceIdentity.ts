import type { ResourceRecord } from '@omniviewdev/runtime/ui/v1';

export function sameResource(left: ResourceRecord, right: ResourceRecord): boolean {
  const { address: a, incarnation } = left.reference;
  const b = right.reference.address;
  return incarnation === right.reference.incarnation && a.provider === b.provider &&
    a.authority === b.authority && a.type === b.type && a.id === b.id && a.scope.length === b.scope.length &&
    a.scope.every(({ dimension, value }, index) => dimension === b.scope[index].dimension && value === b.scope[index].value);
}

export function sameRepresentation(left: ResourceRecord, right: ResourceRecord): boolean {
  return left.representation.id === right.representation.id && left.representation.revision === right.representation.revision;
}

/** Only compare revisions after establishing that both observations are of the same resource. */
export function sameResourceRevision(left: ResourceRecord, right: ResourceRecord): boolean {
  return left.sourceRevision === right.sourceRevision && sameRepresentation(left, right);
}
