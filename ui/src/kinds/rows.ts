import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { nothingAsked, unnamedReads, watched } from './bodyReads';
import type { KindRow, RowModel } from './definition';
import { createdAt, nameTail } from './fields';
import { leavingSince, leavingStatus } from './leaving';
import type { ObjectMeta } from './object';

/**
 * The identity every row holds, from the record and the metadata of the object it carries. `generated` says that the kind's names end in the part that tells siblings apart (a Pod's hash,
 * a Job's schedule time: MOCK GENERATED_KINDS), so a cell keeps that end whole when it cuts the name.
 */
export function identityOf(host: HostRecord, object: { readonly metadata?: ObjectMeta }, generated: boolean): KindRow {
  const name = object.metadata?.name ?? '';
  return { key: host.key, resourceReference: host.record.reference, name, namespace: object.metadata?.namespace ?? '', nameTail: generated ? nameTail(name) : 0, createdAt: createdAt(object) };
}

/** The record a kept row is made from now, where the list was handed over to a newer publication (`stableRows`). */
const handedOn = new WeakMap<KindRow, HostRecord>();

/** Says that `row` stands for `record` from now on. What acts on a row acts on its record, and the one the row was made from goes with the view it came from. */
export const standsFor = (row: KindRow, record: HostRecord): void => {
  handedOn.set(row, record);
};

/** What the lists of a row model name, and what they are called, by the model's `row`. */
const named = new WeakMap<object, { readonly kind: string; readonly reads: readonly string[] }>();

/** Has a development build read each body that `row` is given through one that notes what is read, and fail on a field that `reads` does not name. A release does not ask, and pays nothing. */
export const checkReads = (row: object, kind: string, reads: readonly string[]): void => {
  named.set(row, { kind, reads });
};

/**
 * A kind's row model. Rows are derived once per record OBJECT, never in render: the source view keeps every unchanged record as the same object, so a live update derives only the records
 * that changed (18 µs a Pod, plan 2.2), and an unchanged array of records gives the same array of rows. `searchParts` are what a person can read in a row; the text of a row is built once.
 * A kind whose rows' menus act on the object, or open a tab of its page (`rowDetail`, which names the object's incarnation), asks to keep the record a row came from (`keepRecord`): `record` answers it,
 * and only for a row this model made. Every other kind pays nothing for it.
 * A row of an object that is being deleted says `Deleting` for its status, whatever `decode` made of the object, unless the kind has a word of its own for that (`ownDeletion`: a Pod's and a Namespace's `Terminating`).
 */
export function rowModel<TRow extends KindRow>(
  decode: (host: HostRecord) => TRow,
  searchParts: (row: TRow) => ReadonlyArray<string | undefined>,
  keepRecord = false,
  ownDeletion = false,
): Required<RowModel<TRow>> {
  const rowOf = new WeakMap<HostRecord, TRow>();
  const recordOf = new WeakMap<TRow, HostRecord>();
  const rowsOf = new WeakMap<readonly HostRecord[], readonly TRow[]>();
  const searchOf = new WeakMap<TRow, string>();

  // The row that is kept is made from the body itself: nothing of the noting one is in it.
  const check = (host: HostRecord): void => {
    const list = named.get(row);
    if (list === undefined) {
      return;
    }

    const asked = nothingAsked();
    const body = watched(host.record.body, asked) as HostRecord['record']['body'];
    searchParts(decode({ ...host, record: { ...host.record, body } }));
    const [pointer] = unnamedReads(asked, list.reads);
    if (pointer !== undefined) {
      throw new Error(`${list.kind} reads ${pointer}, which "reads" does not name`);
    }
  };

  const row = (host: HostRecord): TRow => {
    let found = rowOf.get(host);
    if (found === undefined) {
      if (import.meta.env.DEV) {
        check(host);
      }

      found = decode(host);
      const since = ownDeletion ? undefined : leavingSince(host.record.body);
      if (since !== undefined) {
        // The role is read when it is drawn: nothing in the object changes when its deletion has taken long.
        const reported = Object.getOwnPropertyDescriptor(found, 'status');
        Object.defineProperties(found, {
          leaving: { enumerable: true, value: since },
          reported: reported === undefined || reported.get === undefined ? { enumerable: true, value: reported?.value as unknown } : { enumerable: true, get: () => (reported.get as () => unknown)() },
          status: { enumerable: true, get: () => leavingStatus(since, Date.now()) },
        });
      }

      rowOf.set(host, found);
      if (keepRecord) {
        recordOf.set(found, host);
      }
    }

    return found;
  };

  return {
    row,
    rows: (records) => {
      let found = rowsOf.get(records);
      if (found === undefined) {
        found = records.map(row);
        rowsOf.set(records, found);
      }

      return found;
    },
    searchText: (target) => {
      let found = searchOf.get(target);
      if (found === undefined) {
        found = searchParts(target).filter((part): part is string => part !== undefined && part !== '').join('\n').toLowerCase();
        searchOf.set(target, found);
      }

      return found;
    },
    record: (target) => {
      const made = recordOf.get(target);
      return made === undefined ? undefined : handedOn.get(target) ?? made;
    },
  };
}
