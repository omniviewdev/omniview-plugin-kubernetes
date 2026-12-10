import { callAction, jsonToValue, valueToJSON, type AccessRoute, type ResourceReference } from '@omniviewdev/runtime/ui/v1';

export interface PermissionRow {
  readonly id: string;
  readonly group: string;
  readonly resource: string;
  readonly resourceNames: readonly string[];
  readonly nonResourceURL: string;
  readonly verbs: readonly string[];
}

export interface PermissionGrid {
  readonly resourceVersion: string;
  readonly columns: readonly string[];
  readonly rows: readonly PermissionRow[];
  readonly urlColumns: readonly string[];
  readonly urlRows: readonly PermissionRow[];
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const row = (value: unknown): value is PermissionRow => object(value) && typeof value.id === 'string' && typeof value.group === 'string' && typeof value.resource === 'string' && typeof value.nonResourceURL === 'string' && strings(value.resourceNames) && strings(value.verbs);
const rows = (value: unknown): value is PermissionRow[] => Array.isArray(value) && value.every(row);

export async function readPermissions(pluginID: string, route: AccessRoute, reference: ResourceReference, resourceVersion: string, signal: AbortSignal): Promise<PermissionGrid> {
  const result: unknown = valueToJSON(await callAction({ pluginID, signal, request: { route, reference, action: 'kubernetes.rbac-permissions.v1', input: jsonToValue({ resourceVersion }) } }));
  if (!object(result) || result.resourceVersion !== resourceVersion || !strings(result.columns) || !rows(result.rows) || !strings(result.urlColumns) || !rows(result.urlRows)) {
    throw new TypeError('Invalid permission grid for this resource version.');
  }
  return { resourceVersion, columns: result.columns, rows: result.rows, urlColumns: result.urlColumns, urlRows: result.urlRows };
}
