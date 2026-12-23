import type { MenuOutlet } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { capabilitiesOf } from './capabilities';
import { locateObject, type LocatedObject } from './object';

/**
 * The menu a list adds to ONE row (the contract's `rowOutlet`): the host calls it when the row's menu opens, with the row already in memory, and nothing is read or made before. The row's object is located the way its own page locates it
 * (`locateObject`: the row's identity, in the connection the list is read in, held to what the record says), so that a row and the page say the same of the same object. A row that is not what its record says (made by hand, with no record, or
 * of a record that names another object) has no menu to add to. `menu` makes the point and the facts of the located object, with what its cluster serves when a page of the connection has said it (`capabilities.ts`).
 */
export function rowMenu(
  record: HostRecord | undefined,
  row: { readonly namespace: string; readonly name: string },
  kind: { readonly type: string; readonly kind: string },
  menu: (object: LocatedObject, capabilities: readonly string[] | undefined) => MenuOutlet | undefined,
): MenuOutlet | undefined {
  if (record === undefined) {
    return undefined;
  }

  const object = locateObject(
    record,
    record.route.connection,
    row.namespace,
    row.name,
    kind.type,
    kind.kind,
  );
  return object === undefined
    ? undefined
    : menu(object, capabilitiesOf(object.record.route.connection));
}
