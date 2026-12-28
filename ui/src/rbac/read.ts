import { callAction, jsonToValue, parseAppError, valueToJSON, type AccessRoute, type ResourceReference } from '@omniviewdev/runtime/ui/v2';

export type PermissionMode = 'declared' | 'all';
export const permissionFilterLabels = {
  granted: 'With grants',
  ungranted: 'Without grants',
  limited: 'Name-limited grants',
  available: 'Advertised operations',
} as const;
export type PermissionFilter = keyof typeof permissionFilterLabels;
export const noSelection: readonly [] = [];

export interface PermissionQuery {
  readonly resourceVersion: string;
  readonly mode: PermissionMode;
  readonly domain: 'resources' | 'urls';
  readonly search: string;
  readonly groups?: readonly string[];
  readonly filters: readonly PermissionFilter[];
}
const WINDOW_SIZE = 32;

export interface PermissionRow {
  readonly id: string;
  readonly group: string;
  readonly resource: string;
  readonly label?: string;
  /** Missing verb: not granted. Null: all names. A nonempty list: only those names. */
  readonly cells: Readonly<Record<string, readonly string[] | null>>;
  /** Discovery evidence only. Missing keys are unknown, not unsupported. */
  readonly operations: Readonly<Record<string, 'served' | 'not-served'>>;
  readonly nonResourceURL: string;
}

export interface PermissionContext {
  readonly rulesRevision: string;
}

export interface PermissionGrid<TRow extends PermissionRow = PermissionRow, TContext extends PermissionContext = never> {
  readonly resourceVersion: string;
  /** Revision of the backend's discovery inventory, not the host acquisition's catalog revision. */
  readonly catalogRevision: string;
  readonly discoveryIncomplete: boolean;
  readonly nextCursor: string;
  readonly columns: readonly string[];
  readonly rows: readonly TRow[];
  readonly groups: readonly string[];
  readonly urlCount: number;
  readonly context?: TContext;
}

export const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
export const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function grantMap(value: unknown): value is PermissionRow['cells'] {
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

export const permissionTarget = (value: unknown): value is Omit<PermissionRow, 'cells'> & Record<string, unknown> =>
  object(value) && typeof value.id === 'string' && typeof value.group === 'string' && typeof value.resource === 'string' && typeof value.nonResourceURL === 'string' && operations(value.operations);

const permissionRow = (value: unknown): value is PermissionRow => permissionTarget(value) && grantMap(value.cells);

type ExtraInput = Readonly<Record<string, string | number | boolean | readonly string[]>>;

/** The input of a permission action for one window of a query: only what differs from the action's defaults is sent. `extra` is what the action adds to the window (a scope, a page size). */
export function permissionInput(query: PermissionQuery, cursor: string, collapsedGroups: readonly string[], extra?: ExtraInput): Readonly<Record<string, unknown>> {
  const { resourceVersion, mode, domain, search, groups, filters } = query;
  return { resourceVersion, pageSize: WINDOW_SIZE, ...(mode === 'all' && { mode }), ...(domain === 'urls' && { domain }),
    ...(search && { search }), ...(groups?.length && { groups }), ...(filters.length > 0 && { filters }),
    ...(collapsedGroups.length > 0 && { collapsedGroups }), ...(cursor && { cursor }), ...extra };
}

export async function callPermissionAction(pluginID: string, route: AccessRoute, reference: ResourceReference, action: string, query: PermissionQuery, cursor: string, collapsedGroups: readonly string[], signal: AbortSignal, extra?: ExtraInput): Promise<unknown> {
  const input = permissionInput(query, cursor, collapsedGroups, extra);
  // The catalog moved since the host last read it: the plugin refuses the old revision, and the host the call that finds the new one. A first page depends on nothing read before, so it is asked again; a later page cannot be.
  for (let again = cursor === '' ? 2 : 0; ; again--) {
    try {
      return valueToJSON(await callAction({ pluginID, signal, request: { route, reference, action, input: jsonToValue(input) } }));
    } catch (error) {
      if (again === 0 || signal.aborted || parseAppError(error).code !== 'RESET_REQUIRED') throw error;
    }
  }
}

export function decodePermissionGrid<TRow extends PermissionRow>(result: unknown, { resourceVersion, domain }: PermissionQuery, readRows: (values: readonly unknown[]) => readonly TRow[] | undefined): PermissionGrid<TRow> {
  if (!object(result) || result.resourceVersion !== resourceVersion || typeof result.catalogRevision !== 'string' || typeof result.discoveryIncomplete !== 'boolean' || typeof result.nextCursor !== 'string' || !strings(result.groups) || typeof result.urlCount !== 'number' || !Number.isSafeInteger(result.urlCount) || result.urlCount < 0) {
    throw new TypeError('Invalid permission grid for this resource version.');
  }
  const axis = domain === 'urls' ? result.urlColumns : result.columns;
  const targets = domain === 'urls' ? result.urlRows : result.rows;
  const rows = Array.isArray(targets) ? readRows(targets) : undefined;
  if (!strings(axis) || !rows) throw new TypeError('Invalid permission target window.');
  return { resourceVersion, catalogRevision: result.catalogRevision, discoveryIncomplete: result.discoveryIncomplete, nextCursor: result.nextCursor, groups: result.groups, urlCount: result.urlCount, columns: axis, rows };
}

export async function readPermissions(pluginID: string, route: AccessRoute, reference: ResourceReference, query: PermissionQuery, cursor: string, collapsedGroups: readonly string[], signal: AbortSignal): Promise<PermissionGrid> {
  const result = await callPermissionAction(pluginID, route, reference, 'kubernetes.rbac-permissions.v1', query, cursor, collapsedGroups, signal);
  return decodePermissionGrid(result, query, values => values.every(permissionRow) ? values : undefined);
}
