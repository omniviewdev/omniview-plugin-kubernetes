import { callAction, jsonToValue, valueToJSON, type AccessRoute, type ResourceReference } from '@omniviewdev/runtime/ui/v1';

export interface PermissionRow {
  readonly id: string;
  readonly group: string;
  readonly resource: string;
  /** Missing verb: not granted. Null: all names. A nonempty list: only those names. */
  readonly cells: Readonly<Record<string, readonly string[] | null>>;
  readonly nonResourceURL: string;
}

export interface PermissionGrid {
  readonly resourceVersion: string;
  readonly columns: readonly string[];
  readonly rows: readonly PermissionRow[];
  readonly urlColumns: readonly string[];
  readonly urlRows: readonly PermissionRow[];
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function cells(value: unknown): value is PermissionRow['cells'] {
  if (!object(value)) return false;
  for (const verb in value) {
    if (!Object.hasOwn(value, verb)) continue;
    const names = value[verb];
    if (names !== null && (!strings(names) || names.length === 0)) return false;
  }
  return true;
}

const row = (value: unknown): value is PermissionRow => object(value) && typeof value.id === 'string' && typeof value.group === 'string' && typeof value.resource === 'string' && typeof value.nonResourceURL === 'string' && cells(value.cells);
const rows = (value: unknown): value is PermissionRow[] => Array.isArray(value) && value.every(row);

export async function readPermissions(pluginID: string, route: AccessRoute, reference: ResourceReference, resourceVersion: string, signal: AbortSignal): Promise<PermissionGrid> {
  const result: unknown = valueToJSON(await callAction({ pluginID, signal, request: { route, reference, action: 'kubernetes.rbac-permissions.v1', input: jsonToValue({ resourceVersion }) } }));
  if (!object(result) || result.resourceVersion !== resourceVersion || !strings(result.columns) || !rows(result.rows) || !strings(result.urlColumns) || !rows(result.urlRows)) {
    throw new TypeError('Invalid permission grid for this resource version.');
  }
  return { resourceVersion, columns: result.columns, rows: result.rows, urlColumns: result.urlColumns, urlRows: result.urlRows };
}
