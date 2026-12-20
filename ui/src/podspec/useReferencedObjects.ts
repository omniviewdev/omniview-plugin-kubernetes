import { useBinding, useConnectionReadiness, useResourceTypes, valueToJSON, type HostRecord, type QueryScope, type ResourcesBinding, type Value } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo } from 'react';

import { configMapDefinition } from '../kinds/configmaps/definition';
import { secretDefinition } from '../kinds/secrets/definition';
import { readKindState, stateFailure, type KindState } from '../kinds/state';

import type { ObjectFacts, ReferencedObjects } from './env';

// The ConfigMaps and the Secrets the containers of a Pod or a template name, read for the Environment of the Containers tab. The page of one object reads it by its namespace and its name (`kinds/detail/useKindObject.ts`); this reads many of one kind by
// their namespace and their names, `name oneOf [...]`, through the same fenced hooks of the runtime: the catalog, then a `resources` binding of the collection (the host resolves the target the catalog's dimensions name), live where the cluster serves updates. A kind that no
// name asks for is not read at all (a read with no name is not a read of nothing), and the hook is mounted only with the tab, so a Pod whose tab is not shown reads nothing.
//
// The plugin's backend sends no value of a Secret (`pkg/plugin/resource/resourcers/projection.go`): its `data` is one `{ size }` for each key. What this reads of a Secret is each key and that size, and it reads no other member of an entry, so that what a
// backend should send by mistake reaches no row: the size is the one number it keeps.

/** The names a template reads, by kind (`objectReferences`). */
export type ReferencedNames = {
  readonly configMaps: readonly string[];
  readonly secrets: readonly string[];
};

export type UseReferencedObjectsOptions = {
  /** The id the plugin is installed under, which the host tells the page. */
  readonly pluginID: string;
  /** The connection to read. Absent while the plugin's connections are on their way, or when it has none: nothing is read. */
  readonly connectionID: string | undefined;
  /** The namespace the objects are in: the Pod's own. Absent: nothing is read. */
  readonly namespace: string | undefined;
  readonly names: ReferencedNames;
};

const member = (value: Value | undefined, name: string): Value | undefined => (value?.kind === 'map' ? value.value[name] : undefined);

/** The text of each key of a ConfigMap's `data`: a value that is not text is no key a variable can read. Decoded once for each record object. */
const configMapKeys = new WeakMap<HostRecord, ReadonlyMap<string, string>>();

function keysOfConfigMap(host: HostRecord): ReadonlyMap<string, string> {
  let keys = configMapKeys.get(host);
  if (keys === undefined) {
    const data = member(host.record.body, 'data');
    const text = data === undefined ? undefined : valueToJSON(data);
    keys = new Map(typeof text === 'object' && text !== null ? Object.entries(text).flatMap(([key, value]): ReadonlyArray<readonly [string, string]> => (typeof value === 'string' ? [[key, value]] : [])) : []);
    configMapKeys.set(host, keys);
  }

  return keys;
}

/** The size a Secret's entry says its value has: the whole number of the one member this reads, and nothing for any other shape of entry. */
function sizeOf(entry: Value): number | undefined {
  const size = member(entry, 'size');
  if (size?.kind !== 'int64' && size?.kind !== 'uint64') {
    return undefined;
  }

  const bytes = Number(size.value);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/** Each key of a Secret's `data` with the size of its value. Decoded once for each record object. */
const secretKeys = new WeakMap<HostRecord, ReadonlyMap<string, number | undefined>>();

function keysOfSecret(host: HostRecord): ReadonlyMap<string, number | undefined> {
  let keys = secretKeys.get(host);
  if (keys === undefined) {
    const data = member(host.record.body, 'data');
    keys = new Map(data?.kind === 'map' ? Object.entries(data.value).map(([key, entry]): readonly [string, number | undefined] => [key, sizeOf(entry)]) : []);
    secretKeys.set(host, keys);
  }

  return keys;
}

const textOf = (value: Value | undefined): string | undefined => (value?.kind === 'string' || value?.kind === 'timestamp' ? value.value : undefined);

/** A time as epoch milliseconds, or nothing for a text that is no time. */
function timeOf(value: Value | undefined): number | undefined {
  const at = Date.parse(textOf(value) ?? '');
  return Number.isNaN(at) ? undefined : at;
}

/** The keys a manager of the object owns, from the managed fields it keeps: the names under `f:data` and `f:binaryData` (`f:password` is the key `password`), and whether it owns the data at all. */
function ownedKeys(fields: Value | undefined): { readonly data: boolean; readonly keys: readonly string[] } {
  const parts = [member(fields, 'f:data'), member(fields, 'f:binaryData')].filter((part): part is Extract<Value, { readonly kind: 'map' }> => part?.kind === 'map');
  return { data: parts.length > 0, keys: parts.flatMap((part) => Object.keys(part.value).flatMap((name) => (name.startsWith('f:') ? [name.slice(2)] : []))) };
}

/**
 * When the keys of an object may have been written, from the managers that own them. A manager's entry is stamped when that manager last changed anything it owns: a key, another key, a label it owns too, or the removal of a field. So the stamp of the latest entry that
 * owns a key is as late as the key can have been written and no later (a key that no entry stamps after a time was not written after it), and the API keeps no history of a key to say which field of the entry moved the stamp. The last write of the object by any key is the
 * latest of the entries that own any. A manager that only wrote a label or an annotation owns no key and is no write of one. Where no manager says, the object was made no later than its last write, so its creation is the earliest that it can be.
 */
function writesOf(metadata: Value | undefined): ObjectFacts['written'] {
  const entries = member(metadata, 'managedFields');
  const keys = new Map<string, number>();
  let all = timeOf(member(metadata, 'creationTimestamp'));
  for (const entry of entries?.kind === 'list' ? entries.value : []) {
    const at = timeOf(member(entry, 'time'));
    const owned = ownedKeys(member(entry, 'fieldsV1'));
    if (at === undefined || !owned.data) {
      continue;
    }

    all = Math.max(all ?? at, at);
    for (const key of owned.keys) {
      keys.set(key, Math.max(keys.get(key) ?? at, at));
    }
  }

  return { all, keys };
}

/** What the page knows of an object besides its keys: the record it read (what names it to the host, when the record has an incarnation), the version it is at, and when its keys were written. Decoded once for each record object. */
const objectFacts = new WeakMap<HostRecord, ObjectFacts>();

function factsOfRecord(host: HostRecord): ObjectFacts {
  let facts = objectFacts.get(host);
  if (facts === undefined) {
    const metadata = member(host.record.body, 'metadata');
    const { incarnation } = host.record.reference;
    facts = {
      source: incarnation === undefined || incarnation === '' ? undefined : { route: host.route, reference: host.record.reference },
      version: textOf(member(metadata, 'resourceVersion')) ?? '',
      written: writesOf(metadata),
      addressKey: host.addressKey,
    };
    objectFacts.set(host, facts);
  }

  return facts;
}

type Outcome = 'loading' | 'denied' | 'failed' | 'ready';

function outcomeOf(state: KindState): Outcome {
  switch (state.kind) {
    // A connection that is not ready is a wait: the page starts the one it finds stopped.
    case 'connecting':
    case 'disconnected':
    case 'loading':
      return 'loading';
    case 'denied':
      return 'denied';
    case 'needs-sign-in':
    case 'unreachable':
    case 'not-found':
    case 'failed':
    case 'unsupported':
      return 'failed';
    case 'empty':
    case 'loaded':
      return 'ready';
  }
}

type Read = { readonly outcome: Outcome; readonly records: readonly HostRecord[] };

const NO_RECORDS: readonly HostRecord[] = [];

/** The names as they say, one array for the same names: a caller that hands a new array of them reads the same. */
function useHeld(names: readonly string[]): readonly string[] {
  const key = names.join('\u0000');
  return useMemo(() => (key === '' ? [] : key.split('\u0000')), [key]);
}

/** One kind's objects by name, in a namespace: the read chain of one object's page, narrowed by several names. */
function useNamed(type: string, { pluginID, connectionID, namespace }: Omit<UseReferencedObjectsOptions, 'names'>, names: readonly string[]): Read {
  const reading = connectionID !== undefined && namespace !== undefined && namespace !== '' && names.length > 0;
  const route = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID, connectionID: route.connection, enabled: reading });
  const { resourceTypes } = useResourceTypes({ pluginID, route, enabled: reading });
  const served = resourceTypes.data?.find((entry) => entry.type === type);
  const scope = useMemo<QueryScope>(() => [{ dimension: 'namespace', match: 'oneOf', values: [namespace ?? ''] }, { dimension: 'name', match: 'oneOf', values: names }], [namespace, names]);
  // The binding names the type and the names asked for, and no provider and no authority: the host resolves the target itself.
  const binding: ResourcesBinding | undefined = !reading || served === undefined ? undefined : { source: 'resources', plugin: pluginID, connection: route.connection, type, scope };
  const { data: everything, state: read, refresh } = useBinding(binding);
  const connected = readiness.phase === 'connected';
  // A binding the host closed (a plugin that restarted, a panel that stayed hidden) keeps the records it committed and says `idle`: they are not an answer, and nothing says that they are current. It is asked to open again, which it does each time the page
  // is shown, so that what it reads is read again; what it says while it is closed is that the source cannot be reached.
  const closed = binding !== undefined && connected && read.phase === 'idle';
  useEffect(() => {
    if (closed) {
      refresh().catch(() => undefined);
    }
  }, [closed, refresh]);
  const records = connected && !closed ? everything : undefined;
  const { state } = readKindState({
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    read: { failure: closed ? { kind: 'unreachable', message: undefined } : stateFailure(read) },
    rows: records?.length ?? 0,
    complete: connected && read.phase === 'ready',
  });
  const outcome = outcomeOf(state);
  const held = records ?? NO_RECORDS;
  return useMemo(() => ({ outcome, records: held }), [outcome, held]);
}

/** The records that are the objects asked for, by name: of the namespace, and each name once, with what the page knows of each besides its keys. */
function wanted<O>(read: Read, namespace: string | undefined, names: readonly string[], keysOf: (host: HostRecord) => O): { readonly objects: ReadonlyMap<string, O>; readonly facts: ReadonlyMap<string, ObjectFacts> } {
  const asked = new Set(names);
  const objects = new Map<string, O>();
  const facts = new Map<string, ObjectFacts>();
  for (const host of read.records) {
    const { address } = host.record.reference;
    if (asked.has(address.id) && address.scope.some((entry) => entry.dimension === 'namespace' && entry.value === namespace)) {
      objects.set(address.id, keysOf(host));
      facts.set(address.id, factsOfRecord(host));
    }
  }

  return { objects, facts };
}

type Objects<O> = { readonly state: 'loading' | 'denied' | 'failed' } | { readonly state: 'ready'; readonly objects: ReadonlyMap<string, O>; readonly facts?: ReadonlyMap<string, ObjectFacts> };

/** What a kind's read says of its objects: nothing is asked of a kind with no name, so it is ready with none. */
function objectsOf<O>(read: Read, namespace: string | undefined, names: readonly string[], keysOf: (host: HostRecord) => O): Objects<O> {
  if (names.length === 0) {
    return { state: 'ready', objects: new Map() };
  }

  return read.outcome === 'ready' ? { state: 'ready', ...wanted(read, namespace, names, keysOf) } : { state: read.outcome };
}

/**
 * The ConfigMaps and the Secrets of the namespace that the containers name, as the Environment model reads them: each ConfigMap as its keys with their text, each Secret as its keys with their sizes. A kind is loading until its read has
 * answered, denied when the cluster refuses it to the person, and failed for any other failure; each kind is its own, so a person who may read ConfigMaps and not Secrets has the one. A name that is not in the answer is not in the objects, which
 * the model says is missing. The same answer is returned while nothing it is made of changed.
 */
export function useReferencedObjects(options: UseReferencedObjectsOptions): ReferencedObjects {
  const { namespace } = options;
  const configMapNames = useHeld(options.names.configMaps);
  const secretNames = useHeld(options.names.secrets);
  const configMapRead = useNamed(configMapDefinition.type, options, configMapNames);
  const secretRead = useNamed(secretDefinition.type, options, secretNames);
  const configMaps = useMemo(() => objectsOf(configMapRead, namespace, configMapNames, keysOfConfigMap), [configMapRead, namespace, configMapNames]);
  const secrets = useMemo(() => objectsOf(secretRead, namespace, secretNames, keysOfSecret), [secretRead, namespace, secretNames]);
  return useMemo(() => ({ configMaps, secrets }), [configMaps, secrets]);
}
