import { callAction, jsonToValue, valueToJSON, type AccessRoute, type ResourceReference } from '@omniviewdev/runtime/ui/v1';

export type PermissionMode = 'declared' | 'all';
export type PermissionFilter = 'all' | 'granted' | 'limited' | 'ungranted' | 'available';
export interface PermissionQuery {
  readonly resourceVersion: string;
  readonly mode: PermissionMode;
  readonly domain: 'resources' | 'urls';
  readonly search: string;
  readonly group?: string;
  readonly filter: PermissionFilter;
}
const WINDOW_SIZE = 32;

export interface PermissionRow {
  readonly id: string;
  readonly group: string;
  readonly resource: string;
  /** Missing verb: not granted. Null: all names. A nonempty list: only those names. */
  readonly cells: Readonly<Record<string, readonly string[] | null>>;
  /** Discovery evidence only. Missing keys are unknown, not unsupported. */
  readonly operations: Readonly<Record<string, 'served' | 'not-served'>>;
  readonly nonResourceURL: string;
}

export interface PermissionGrid {
  readonly resourceVersion: string;
  /** Revision of the backend's discovery inventory, not the host acquisition's catalog revision. */
  readonly catalogRevision: string;
  readonly discoveryIncomplete: boolean;
  readonly nextCursor: string;
  readonly columns: readonly string[];
  readonly rows: readonly PermissionRow[];
  readonly groups: readonly string[];
  readonly urlCount: number;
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

function operations(value: unknown): value is PermissionRow['operations'] {
  if (!object(value)) return false;
  for (const verb in value) {
    if (Object.hasOwn(value, verb) && value[verb] !== 'served' && value[verb] !== 'not-served') return false;
  }
  return true;
}

const row = (value: unknown): value is PermissionRow => object(value) && typeof value.id === 'string' && typeof value.group === 'string' && typeof value.resource === 'string' && typeof value.nonResourceURL === 'string' && cells(value.cells) && operations(value.operations);
const rows = (value: unknown): value is PermissionRow[] => Array.isArray(value) && value.every(row);

export async function readPermissions(pluginID: string, route: AccessRoute, reference: ResourceReference, query: PermissionQuery, cursor: string, collapsedGroups: readonly string[], signal: AbortSignal): Promise<PermissionGrid> {
  const { resourceVersion, mode, domain, search, group, filter } = query;
  const input = { resourceVersion, pageSize: WINDOW_SIZE, ...(mode === 'all' && { mode }), ...(domain === 'urls' && { domain }),
    ...(search && { search }), ...(group !== undefined && { group }), ...(filter !== 'all' && { filter }),
    ...(collapsedGroups.length > 0 && { collapsedGroups }), ...(cursor && { cursor }) };
  const result: unknown = valueToJSON(await callAction({ pluginID, signal, request: { route, reference, action: 'kubernetes.rbac-permissions.v1', input: jsonToValue(input) } }));
  if (!object(result) || result.resourceVersion !== resourceVersion || typeof result.catalogRevision !== 'string' || typeof result.discoveryIncomplete !== 'boolean' || typeof result.nextCursor !== 'string' || !strings(result.groups) || typeof result.urlCount !== 'number' || !Number.isSafeInteger(result.urlCount) || result.urlCount < 0) {
    throw new TypeError('Invalid permission grid for this resource version.');
  }
  const axis = domain === 'urls' ? result.urlColumns : result.columns;
  const targets = domain === 'urls' ? result.urlRows : result.rows;
  if (!strings(axis) || !rows(targets)) throw new TypeError('Invalid permission target window.');
  return { resourceVersion, catalogRevision: result.catalogRevision, discoveryIncomplete: result.discoveryIncomplete, nextCursor: result.nextCursor, groups: result.groups, urlCount: result.urlCount, columns: axis, rows: targets };
}
