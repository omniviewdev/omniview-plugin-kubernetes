import type { ResourceRecord } from '@omniviewdev/runtime/ui/v2';

/**
 * Whether two records of one connection are of the same object. A cluster gives every object it makes a UID that no other has, so an object made again under
 * the name, or one of another cluster that the connection was pointed at, is another. The authority is not compared: each start of a connection issues a new one.
 */
export function sameResource(left: ResourceRecord, right: ResourceRecord): boolean {
  const { address: a, incarnation } = left.reference;
  const b = right.reference.address;
  return incarnation === right.reference.incarnation && a.provider === b.provider &&
    a.type === b.type && a.id === b.id && a.scope.length === b.scope.length &&
    a.scope.every(({ dimension, value }, index) => dimension === b.scope[index].dimension && value === b.scope[index].value);
}

export function sameRepresentation(left: ResourceRecord, right: ResourceRecord): boolean {
  return left.representation.id === right.representation.id && left.representation.revision === right.representation.revision;
}

/** Only compare revisions after establishing that both observations are of the same resource. */
export function sameResourceRevision(left: ResourceRecord, right: ResourceRecord): boolean {
  return left.sourceRevision === right.sourceRevision && sameRepresentation(left, right);
}
