import type { HostRecord, ResourceReference } from '@omniviewdev/runtime/ui/v2';

// What a kind says of its Used by card, and what the page makes of it for one object: which object's users the card is of (the page's own, or the one it is bound to), and the place and the words the card names it with. A kind's definition is data; this is
// the pure step between it and the hook that reads (`useRelatedSections`).

/** How a kind of user is named in the card's sentences: `Not used by any Pod in shop`, `No Pod or workload in shop refers to this ConfigMap`. */
export type UserWords = {
  /** `Pod`: one of them, after "any". */
  readonly one: string;
  /** `Pods`: the ones the host must read, at the start of a sentence. */
  readonly many: string;
  /** `Pod or workload`: what refers to the object, in the sentence that says nothing does. */
  readonly either: string;
  /** `Pods and workloads`: what the read looks at. */
  readonly looks: string;
};

/** What uses most objects: a Pod, or the workload that makes it. */
export const POD_USERS: UserWords = { one: 'Pod', many: 'Pods', either: 'Pod or workload', looks: 'Pods and workloads' };

/** The object whose users a card is of, when it is not the page's own: where it is, and as the card's sentences name it (`claim shop/data`). */
export type UsedByOf = {
  /** The object's type token (`k8s:/persistentvolumeclaims`). */
  readonly type: string;
  readonly name: string;
  readonly namespace: string;
  /** Its incarnation, when the page's own object says it. */
  readonly uid?: string | undefined;
  /** `claim shop/data`: what the card's sentences call it. */
  readonly subject: string;
};

/** What a kind's definition says of its Used by card. `usedBy: true` is `{}`. */
export type KindUsedBy = {
  /** The object whose users the card shows, from the record of the page's own object: a PersistentVolume shows the users of the claim it is bound to. Nothing: the object is bound to none, and has no card. */
  readonly of?: (record: HostRecord) => UsedByOf | undefined;
  /** The card has a row for each kind that names the object (`./byKind.ts`) and is not the list of its users: for what certificates are kept in. */
  readonly byKind?: (record: HostRecord) => boolean;
  /** Where the card of a row for each kind stands in its column, when it is not last: before a card of the page that comes later than it, which would push it down. */
  readonly priority?: number;
};

/** The card for one object, as the hook reads it. */
export type UsedByPlan = {
  /** The place the card names (`shop`, `this cluster`) and the object it is of. */
  readonly scope: string;
  readonly subject: string;
  /** What the history is read for: the page's own object, or the one it is bound to. */
  readonly reference: ResourceReference;
  /** The users of an object that lives in no namespace are named with theirs. */
  readonly qualified: boolean;
  /** A row for each kind that names it. */
  readonly byKind?: true | undefined;
  readonly priority?: number | undefined;
};

/**
 * The card of the object a record holds, or nothing when the kind has none or the object is bound to none. `own` is where the page says the object is: its kind as the person says it and its namespace, empty for a kind that lives in none.
 */
export function usedByPlan(spec: true | KindUsedBy | undefined, record: HostRecord | undefined, own: { readonly kind: string; readonly namespace: string | undefined }): UsedByPlan | undefined {
  if (spec === undefined || record === undefined) {
    return undefined;
  }

  const given: KindUsedBy = spec === true ? {} : spec;
  const { of } = given;
  const reference = record.record.reference;
  const byKind = given.byKind?.(record) === true ? { byKind: true as const, priority: given.priority } : {};
  if (of === undefined) {
    const namespace = own.namespace ?? '';
    return { scope: namespace === '' ? 'this cluster' : namespace, subject: `this ${own.kind}`, reference, qualified: namespace === '', ...byKind };
  }

  const target = of(record);
  if (target === undefined) {
    return undefined;
  }

  const { address } = reference;
  return {
    scope: target.namespace === '' ? 'this cluster' : target.namespace,
    subject: target.subject,
    reference: {
      address: { ...address, type: target.type, scope: target.namespace === '' ? [] : [{ dimension: 'namespace', value: target.namespace }], id: target.name },
      ...(target.uid === undefined || target.uid === '' ? {} : { incarnation: target.uid }),
    },
    qualified: target.namespace === '',
    ...byKind,
  };
}
