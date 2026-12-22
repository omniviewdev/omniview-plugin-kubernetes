import type { ListFilterCatalog, ListFilterField } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';

type MapBody = Extract<Value, { kind: 'map' }>;
type ValueMap = MapBody['value'];
type RecordOf<TRow> = (row: TRow) => HostRecord | undefined;
type ScalarField<TRow> = Extract<ListFilterField<TRow>, { kind: 'choice' | 'string' }>;
type DeclaredScalarField<TRow> = {
  [Kind in ScalarField<TRow>['kind']]: Omit<Extract<ScalarField<TRow>, { kind: Kind }>, 'read'>;
}[ScalarField<TRow>['kind']] & {
  readonly paths: readonly string[];
  readonly read: (row: TRow, body: MapBody) => string | undefined | null;
};
type FilterOptions = Pick<ListFilterCatalog<unknown>, 'primary' | 'pinned' | 'legacy'> & {
  readonly hiddenAnnotationKeys?: readonly string[];
  /** Offer the top-level `data` keys as a presence-only keyed field (ConfigMap). Values are never read. */
  readonly dataKeys?: { readonly label: string; readonly description: string; readonly aliases?: readonly string[] };
};

type MapRecord = HostRecord['record'] & { readonly body: MapBody };
const NATIVE_TYPE = /^k8s:[a-z0-9.-]*\/[a-z0-9-]+$/;
const NATIVE_REPRESENTATION = /^kubernetes\.(?:object|model)\.v1\/(?:v1|[a-z0-9.-]+\/v[0-9]+(?:(?:alpha|beta)[0-9]+)?)$/;

function readableRecord(host: HostRecord | undefined): MapRecord | undefined {
  const record = host?.record;
  if (record?.body.kind !== 'map') return undefined;
  const { id, revision } = record.representation;
  const { provider, type } = record.reference.address;
  if (provider !== 'kubernetes' || !NATIVE_TYPE.test(type) || revision !== id || !NATIVE_REPRESENTATION.test(id)) return undefined;

  // Discovery selects the served version, independently of the list definition's preferred version.
  // The native type fixes the group; the object's apiVersion, when provided, must agree with that selection.
  const apiStart = id.indexOf('/') + 1;
  const groupEnd = id.indexOf('/', apiStart);
  const group = type.slice('k8s:'.length, type.indexOf('/'));
  if (groupEnd === -1 ? group !== '' : groupEnd - apiStart !== group.length || !id.startsWith(group, apiStart)) return undefined;
  const { kind, paths } = record.coverage;
  if (!Array.isArray(paths)) return undefined;
  if (kind === 'complete' ? paths.length !== 0 : kind !== 'partial' || paths.length === 0) return undefined;
  const apiVersion = Object.hasOwn(record.body.value, 'apiVersion') ? record.body.value.apiVersion : undefined;
  if (apiVersion !== undefined && (apiVersion.kind !== 'string' || apiVersion.value !== id.slice(apiStart))) return undefined;
  return record as MapRecord;
}

// The empty pointer omits the whole record and cannot support a known result.
const isOmissionPath = (path: unknown): path is string =>
  typeof path === 'string' && path.startsWith('/') && !/~(?![01])/.test(path);
const inSubtree = (path: string, root: string): boolean =>
  path.startsWith(root) && (path.length === root.length || path[root.length] === '/');
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

function overlaps(omitted: string, dependency: readonly string[]): boolean {
  let start = 1;
  for (const token of dependency) {
    const slash = omitted.indexOf('/', start);
    const end = slash === -1 ? omitted.length : slash;
    // Valid pointers have a unique encoding, so exact tokens need no unescaping.
    const matches = token === '*'
      ? ARRAY_INDEX.test(omitted.slice(start, end))
      : token.length === end - start && omitted.startsWith(token, start);
    if (!matches) return false;
    if (slash === -1) break;
    start = slash + 1;
  }
  // Equal, ancestor or descendant: no token disagreed before either path ended.
  return true;
}

function scalarField<TRow>(recordOf: RecordOf<TRow>, declaration: DeclaredScalarField<TRow>): ScalarField<TRow> {
  const { id, label, visual, description, aliases, paths, read } = declaration;
  const dependencies = paths.map((path) => path === '' ? [] : path.slice(1).split('/'));
  let choices: Set<string> | undefined;
  if (declaration.kind === 'choice') {
    choices = new Set();
    for (const { value } of declaration.options) choices.add(value);
  }
  const field = {
    id,
    label,
    ...(visual === undefined ? {} : { visual }),
    ...(description === undefined ? {} : { description }),
    ...(aliases === undefined ? {} : { aliases }),
    read(row: TRow) {
      const record = readableRecord(recordOf(row));
      if (record === undefined) return null;
      for (const omitted of record.coverage.paths) {
        if (!isOmissionPath(omitted)) return null;
        for (const dependency of dependencies) {
          if (overlaps(omitted, dependency)) return null;
        }
      }
      const value = read(row, record.body);
      return choices !== undefined && typeof value === 'string' && !choices.has(value) ? null : value;
    },
  };
  return declaration.kind === 'choice'
    ? { ...field, kind: 'choice', options: declaration.options }
    : { ...field, kind: 'string', suggest: declaration.suggest };
}

// Kubernetes qualified names: an optional DNS subdomain, then an alphanumeric name with interior dots, dashes or underscores.
const DNS_SUBDOMAIN = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/;
const TAG_NAME = /^[A-Za-z0-9](?:[-_.A-Za-z0-9]{0,61}[A-Za-z0-9])?$/;
function isTagKey(key: string, annotation: boolean): boolean {
  if (key.length > 317) return false; // 253 for the prefix, 1 for the slash, 63 for the name.
  // Kubernetes validates a simple-lowercased copy of annotations. Unlike Go, JS expands İ to i + a combining dot.
  const qualified = annotation ? key.replaceAll('\u0130', 'i').toLowerCase() : key;
  const slash = qualified.indexOf('/');
  return slash === -1
    ? TAG_NAME.test(qualified)
    : slash <= 253 && DNS_SUBDOMAIN.test(qualified.slice(0, slash)) && TAG_NAME.test(qualified.slice(slash + 1));
}

const EMPTY_TAG_NAMES: readonly string[] = [];
const EMPTY_TAG_KEYS = { names: EMPTY_TAG_NAMES, complete: true };
const PARTIAL_TAG_KEYS = { names: EMPTY_TAG_NAMES, complete: false };
// ConfigMap keys: alphanumerics, dash, underscore and dot, at most 253 characters.
const DATA_KEY = /^[-._a-zA-Z0-9]{1,253}$/;
/** The state of a kind is its most frequent filter: the one field pinned when a kind does not say otherwise. Labels and annotations are on every object and are never pinned by default. */
export const STATUS_FIELD = 'state';

type KeyedField<TRow> = Extract<ListFilterField<TRow>, { kind: 'keyed' }>;
function* tagNames(
  map: ValueMap,
  withheld: ReadonlySet<string> | undefined,
  hidden: ReadonlySet<string> | undefined,
): IterableIterator<string> {
  // Leave syntax checks to the budgeted caller. Do not read map entries or copy the set of names.
  for (const key in map) {
    if (!hidden?.has(key) && !withheld?.has(key) && Object.hasOwn(map, key)) yield key;
  }
}

function tagField<TRow>(
  recordOf: RecordOf<TRow>,
  id: 'labels' | 'annotations' | 'data',
  presentation: Pick<KeyedField<TRow>, 'label' | 'visual' | 'description' | 'aliases'>,
  hidden?: ReadonlySet<string>,
): KeyedField<TRow> {
  const data = id === 'data';
  const mapPath = data ? '/data' : `/metadata/${id}`;
  const entryPath = `${mapPath}/`;
  const annotation = id === 'annotations';
  const mode = id === 'labels' ? 'values' : 'presence';
  const validKey = (key: string) => data ? DATA_KEY.test(key) : isTagKey(key, annotation);
  const keyMode = (key: string) => !hidden?.has(key) && validKey(key) ? mode : 'hidden';

  function tags(body: MapBody): ValueMap | undefined | null {
    if (data) {
      const map = Object.hasOwn(body.value, 'data') ? body.value.data : undefined;
      return map === undefined ? undefined : map.kind === 'map' ? map.value : null;
    }
    const metadata = Object.hasOwn(body.value, 'metadata') ? body.value.metadata : undefined;
    if (metadata === undefined) return undefined;
    if (metadata.kind !== 'map') return null;
    const map = Object.hasOwn(metadata.value, id) ? metadata.value[id] : undefined;
    return map === undefined ? undefined : map.kind === 'map' ? map.value : null;
  }

  return {
    id,
    ...presentation,
    kind: 'keyed',
    keyMode,
    keys(row) {
      const record = readableRecord(recordOf(row));
      if (record === undefined) return null;
      let withheld: Set<string> | undefined;
      for (const omitted of record.coverage.paths) {
        if (!isOmissionPath(omitted) || inSubtree(mapPath, omitted)) return null;
        if (!omitted.startsWith(entryPath)) continue;
        // A descendant omission withholds its whole tag. Decode only the first segment.
        const end = omitted.indexOf('/', entryPath.length);
        const token = omitted.slice(entryPath.length, end === -1 ? undefined : end);
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
        if (!hidden?.has(key)) (withheld ??= new Set()).add(key);
      }

      const map = tags(record.body);
      if (map === null) return null;
      const complete = withheld === undefined;
      if (map === undefined) return complete ? EMPTY_TAG_KEYS : PARTIAL_TAG_KEYS;
      return { names: tagNames(map, withheld, hidden), complete };
    },
    read(row, key) {
      if (keyMode(key) === 'hidden') return null;
      const record = readableRecord(recordOf(row));
      if (record === undefined) return null;
      let keyPath: string | undefined;
      for (const omitted of record.coverage.paths) {
        if (!isOmissionPath(omitted) || inSubtree(mapPath, omitted)) return null;
        if (!omitted.startsWith(entryPath)) continue;
        keyPath ??= `${entryPath}${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
        if (inSubtree(omitted, keyPath)) return null;
      }

      const map = tags(record.body);
      if (map === null) return null;
      if (map === undefined || !Object.hasOwn(map, key)) return undefined;
      // Presence never retrieves the entry, not even to inspect its tag.
      if (mode === 'presence') return true;
      const value = map[key];
      return value?.kind === 'string' && (value.value === '' || TAG_NAME.test(value.value)) ? value.value : null;
    },
  };
}

/** Bind Kubernetes facets to the record getter of this resource's row model. */
export function resourceFilters<TRow>(
  recordOf: RecordOf<TRow>,
  fields: readonly DeclaredScalarField<TRow>[],
  options: FilterOptions = {},
): ListFilterCatalog<TRow> {
  const { legacy, hiddenAnnotationKeys, dataKeys } = options;
  const primary = options.primary ?? fields[0]?.id ?? 'labels';
  const catalog = fields.map<ListFilterField<TRow>>((field) => scalarField(recordOf, field));
  if (dataKeys !== undefined) {
    catalog.push(tagField(recordOf, 'data', { ...dataKeys, visual: { icon: 'file-cog', tone: 'blue' } }));
  }
  catalog.push(
    tagField(recordOf, 'labels', {
      label: 'Labels',
      aliases: ['Label', 'Tags', 'Selector'],
      visual: { icon: 'bookmark', tone: 'teal' },
      description: 'Match label keys or their exact values.',
    }),
    tagField(recordOf, 'annotations', {
      label: 'Annotations',
      aliases: ['Annotation', 'Notes'],
      visual: { icon: 'scroll-text', tone: 'orange' },
      description: 'Match whether an annotation key is present or missing.',
    }, hiddenAnnotationKeys?.length ? new Set(hiddenAnnotationKeys) : undefined),
  );
  return {
    fields: catalog,
    primary,
    pinned: options.pinned ?? (fields[0]?.id === STATUS_FIELD ? [STATUS_FIELD] : []),
    ...(legacy === undefined ? {} : { legacy }),
  };
}
