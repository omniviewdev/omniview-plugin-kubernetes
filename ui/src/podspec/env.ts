import type { AccessRoute, ResourceReference } from '@omniviewdev/runtime/ui/v1';

import { isProtectedAnnotation, looksLikeCredential, MASK } from '../kinds/detail/metadata';
import type { PodDetail } from '../pod/data/object';

import { tokensOf } from './command';
import type { ContainerSpec, EnvFromSource, EnvVar, EnvVarSource, PodSpecDetail } from './object';
import { quantityOf } from './quantity';

// The environment of a container as the kubelet makes it: the variables of `envFrom` in the order it lists them, then those of `env`, a later definition of a name winning over an earlier one. One name is one row, and the definitions it
// overrides stay under it. A value is read as it stands where it is evaluated: a `$(NAME)` in it is a reference to a variable defined before it, `$$` is a `$`. A Secret's value is not here and never was: the model is given the keys of a Secret
// and the size of each, which is all the plugin's backend sends, so the row has the key, the size and the mask, and, when the page knows the Secret by its incarnation, what a press of Reveal asks the host for. An inline value whose name says it is
// a credential is masked too, with no size, and is held for a press only: the Pod's own record holds it. Every object a row reads is the cluster's, and while it is being read, denied to the person or not there, the row says so, in that
// order of care: a muted dash where the spec says the value may be missing, an error where it does not. A value that an object gave after the container's run began is a drift. Pure and time-free.

// --- what the rows are read from -----------------------------------------------------------------------------------------------------------------------------------------

/** What the page knows of an object it read, besides its keys. */
export type ObjectFacts = {
  /** Where the record was read and the reference it has, incarnation included: what names the object to the host when a value of it is asked for. Absent when the record has no incarnation, because the action refuses a request without one. */
  readonly source: { readonly route: AccessRoute; readonly reference: ResourceReference } | undefined;
  /** The version the record is at (`metadata.resourceVersion`), empty when it says none: a value read for another version is not the one that was shown. */
  readonly version: string;
  /**
   * When the keys may have been written, in epoch milliseconds, as the managed fields say: the stamp of the manager that owns a key is when that manager last changed anything it owns (a key, another key, a label), so it is as late as the key can have been written and no
   * later, and the API keeps no history of a key to say more. For the object, the latest stamp of any manager that owns a key.
   */
  readonly written: { readonly all: number | undefined; readonly keys: ReadonlyMap<string, number> };
};

/** What a press of Reveal asks for: the value of an inline variable, which the page holds, or the key of a Secret, which the host reads for the press and for nothing else. */
export type Reveal =
  | { readonly kind: 'inline'; readonly text: string }
  | { readonly kind: 'secret'; readonly route: AccessRoute; readonly reference: ResourceReference; readonly key: string; readonly version: string };

type Read<O> =
  | { readonly state: 'loading' | 'denied' | 'failed' }
  | {
    readonly state: 'ready';
    readonly objects: ReadonlyMap<string, O>;
    /** What the page knows of each object by its name, besides its keys; an object that is not in it is known by its keys alone. */
    readonly facts?: ReadonlyMap<string, ObjectFacts>;
  };

/**
 * The ConfigMaps and the Secrets the environment reads, by name: a ConfigMap as each key with its text, a Secret as each key with its size (the size is the only thing of a Secret's value that the plugin's backend sends). Each kind is read
 * as a whole, so it is loading, denied to the person, failed or ready for every name at once.
 */
export type ReferencedObjects = {
  readonly configMaps: Read<ReadonlyMap<string, string>>;
  readonly secrets: Read<ReadonlyMap<string, number | undefined>>;
};

/** Where a definition came from. */
export type EnvOrigin =
  | { readonly kind: 'inline' }
  | { readonly kind: 'object'; readonly object: 'ConfigMap' | 'Secret'; readonly name: string; readonly key: string }
  | { readonly kind: 'field'; readonly path: string }
  | { readonly kind: 'resource'; readonly resource: string }
  | { readonly kind: 'file'; readonly volume: string; readonly path: string; readonly key: string };

/**
 * A part of a value that is text, or a reference to a variable: one that is defined before the value is, one the platform may set (a service's, which the page cannot see: the kubelet reads it, so it is neither a variable here nor left as written),
 * or one that is neither (the platform leaves it as written).
 */
export type EnvSegment = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'ref'; readonly name: string; readonly defined: boolean; readonly platform: boolean };

export type AbsentReason =
  /** The spec says the value may be missing. */
  | 'optional'
  /** The object is not in the cluster. */
  | 'no-object'
  /** The object has no such key. */
  | 'no-key'
  /** The person may not read the object. */
  | 'denied'
  /** The read failed, or the value is one that this page cannot read (a file of a volume). */
  | 'unread'
  /** The Pod has not been given the field. */
  | 'unassigned';

export type EnvValue =
  /** A value that is text: its segments, and its number of lines for the badge that opens the rest of a value that has several. */
  | { readonly kind: 'text'; readonly segments: readonly EnvSegment[]; readonly lines: number }
  /** A value that is covered until a person asks for it: a Secret's key, whose value is not in the data (its size, when the Secret says one) or an inline value whose name says it is a credential (no size: the page holds it). What a press of Reveal asks for, when it can. */
  | { readonly kind: 'masked'; readonly size: number | undefined; readonly reveal?: Reveal }
  /** A field of the Pod or a resource of the container, as the kubelet resolves it. */
  | { readonly kind: 'resolved'; readonly text: string }
  /** The field of a template, which has no Pod to answer: the path itself. */
  | { readonly kind: 'path'; readonly text: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'absent'; readonly reason: AbsentReason };

/** A definition of a name that a later one overrides. */
export type EnvShadow = {
  readonly origin: EnvOrigin;
  readonly source: string;
  readonly value: EnvValue;
  /** The list that holds the definition that overrides this one. */
  readonly overriddenBy: 'env' | 'envFrom';
};

export type EnvRow = {
  readonly name: string;
  readonly origin: EnvOrigin;
  /** The id of the source it is from, one of the model's `sources`. */
  readonly source: string;
  /** Every source it is in: the one it is from, and each one whose definition it overrides. A source's count and its filter are of these. */
  readonly sources: readonly string[];
  readonly value: EnvValue;
  /** The container will not start: a required object or key is not there. */
  readonly error: boolean;
  /** The definitions this one overrides, the nearest first. */
  readonly shadowed: readonly EnvShadow[];
  /** The object it is read from was written after the container's current run began, so the container may run with what the object said before: the stamp of a write is of the owner of the key, and says nothing of which field of it moved. */
  readonly drift: boolean;
};

export type EnvSource = {
  /** `configMap:<name>`, `secret:<name>`, `inline`, `pod` or `file`. */
  readonly id: string;
  readonly label: string;
  /** The rows it is in, as the one that wins or as one it overrides, or undefined while they are not known. */
  readonly count: number | undefined;
  readonly tone: 'error' | 'warning' | undefined;
};

export type EnvModel = {
  readonly rows: readonly EnvRow[];
  readonly sources: readonly EnvSource[];
  readonly count: number;
  /** Some object is still being read. */
  readonly pending: boolean;
};

export type EnvInput = {
  readonly container: ContainerSpec;
  /** The spec the container is of: where a resource of another container is, and whether the Pod links services. */
  readonly spec: PodSpecDetail;
  /** The Pod the container runs in, which answers the fields; none for the template of a workload. */
  readonly pod: PodDetail | undefined;
  readonly objects: ReferencedObjects;
  /** When the container's current run began, in epoch milliseconds: what a value that an object gave after it is a drift against. Absent for a template and for a container that is not running. */
  readonly startedAt?: number | undefined;
};

/** The object a source is of, when it is one. */
export function sourceObjectOf(id: string): { readonly object: 'ConfigMap' | 'Secret'; readonly name: string } | undefined {
  if (id.startsWith('configMap:')) {
    return { object: 'ConfigMap', name: id.slice('configMap:'.length) };
  }

  return id.startsWith('secret:') ? { object: 'Secret', name: id.slice('secret:'.length) } : undefined;
}

// --- names and values ----------------------------------------------------------------------------------------------------------------------------------------------------

/** The variables the platform sets for every container whatever the Pod says: those of the master service (`kubernetes`), which the kubelet adds even where service links are off. */
const MASTER_SERVICE = /^KUBERNETES_(?:SERVICE_(?:HOST|PORT|PORT_HTTPS)|PORT(?:_\d+_(?:TCP|UDP|SCTP)(?:_(?:PROTO|PORT|ADDR))?)?)$/;

/** The variables the platform sets for each service of the namespace while the Pod links services: `<SERVICE>_SERVICE_HOST`, `<SERVICE>_SERVICE_PORT` and `<SERVICE>_SERVICE_PORT_<PORT>`. Which services there are is not in the Pod. */
const SERVICE_LINK = /^[A-Z0-9_]+_SERVICE_(?:HOST|PORT)(?:_[A-Z0-9_]+)?$/;

/** Whether the platform may set a variable of this name for a container of the spec, which the page cannot see: a reference to it is read by the kubelet, and is not one the container defines. */
export function platformSets(name: string, spec: PodSpecDetail): boolean {
  return MASTER_SERVICE.test(name) || (spec.enableServiceLinks !== false && SERVICE_LINK.test(name));
}

/** The lines of a value: the line a trailing newline ends is not a line of its own. */
const linesOf = (value: string): number => (value === '' ? 1 : value.replace(/\n$/, '').split('\n').length);

const textValue = (segments: readonly EnvSegment[], raw: string): EnvValue => ({ kind: 'text', segments, lines: linesOf(raw) });

/** `$(NAME)` is the variable, `$$` is a `$`, and anything else that starts with a `$` is itself, as the kubelet reads a value: the syntax is the command line's own (`tokensOf`). */
function segmentsOf(value: string, defined: ReadonlySet<string>, spec: PodSpecDetail): readonly EnvSegment[] {
  return tokensOf(value).map((part): EnvSegment => {
    if (part.kind === 'text') {
      return part;
    }

    const known = defined.has(part.name);
    return { kind: 'ref', name: part.name, defined: known, platform: !known && platformSets(part.name, spec) };
  });
}

const absent = (reason: AbsentReason): EnvValue => ({ kind: 'absent', reason });

// --- the objects a variable reads --------------------------------------------------------------------------------------------------------------------------------------

type Looked<O> = { readonly state: 'pending' | 'denied' | 'failed' | 'missing' } | { readonly state: 'found'; readonly object: O };

function look<O>(read: Read<O>, name: string): Looked<O> {
  if (read.state === 'ready') {
    const object = read.objects.get(name);
    return object === undefined ? { state: 'missing' } : { state: 'found', object };
  }

  return { state: read.state === 'loading' ? 'pending' : read.state };
}

type Valued = { readonly value: EnvValue; readonly error: boolean };

/** The value of one key of an object, or why it is not there: an object or a key that the spec requires and is not there is an error, one it marks optional is not. */
function keyValue<V>(looked: Looked<ReadonlyMap<string, V>>, key: string, optional: boolean | undefined, found: (value: V | undefined) => EnvValue): Valued {
  switch (looked.state) {
    case 'pending':
      return { value: { kind: 'pending' }, error: false };
    case 'denied':
      return { value: absent('denied'), error: false };
    case 'failed':
      return { value: absent('unread'), error: false };
    case 'missing':
      return optional === true ? { value: absent('optional'), error: false } : { value: absent('no-object'), error: true };
    case 'found':
      return looked.object.has(key) ? { value: found(looked.object.get(key)), error: false } : optional === true ? { value: absent('optional'), error: false } : { value: absent('no-key'), error: true };
  }
}

/** Every key of an object a whole list of `envFrom` reads, each with the value it has: the text of a ConfigMap's key, the size of a Secret's with what a press of Reveal asks for. */
function envFromKeys(kind: 'configMap' | 'secret', name: string, objects: ReferencedObjects): { readonly state: 'pending' | 'denied' | 'failed' | 'missing' } | { readonly state: 'found'; readonly keys: ReadonlyArray<readonly [string, EnvValue]> } {
  if (kind === 'configMap') {
    const looked = look(objects.configMaps, name);
    return looked.state === 'found' ? { state: 'found', keys: [...looked.object].map(([key, value]) => [key, configMapText(value)] as const) } : looked;
  }

  const looked = look(objects.secrets, name);
  return looked.state === 'found' ? { state: 'found', keys: [...looked.object].map(([key, size]) => [key, secretMasked(objects, name, key, size)] as const) } : looked;
}

const configMapText = (value: string | undefined): EnvValue => textValue(value === undefined || value === '' ? [] : [{ kind: 'text', text: value }], value ?? '');

/** What the page knows of an object besides its keys. */
const factsOf = (objects: ReferencedObjects, kind: 'ConfigMap' | 'Secret', name: string): ObjectFacts | undefined => {
  const read = kind === 'ConfigMap' ? objects.configMaps : objects.secrets;
  return read.state === 'ready' ? read.facts?.get(name) : undefined;
};

/** A Secret's key while it is covered: its size, and what a press of Reveal asks the host for when the page knows the Secret by its incarnation (the action refuses a request without one, so none is offered without). */
function secretMasked(objects: ReferencedObjects, name: string, key: string, size: number | undefined): EnvValue {
  const facts = factsOf(objects, 'Secret', name);
  return facts?.source === undefined
    ? { kind: 'masked', size }
    : { kind: 'masked', size, reveal: { kind: 'secret', route: facts.source.route, reference: facts.source.reference, key, version: facts.version } };
}

/** Whether an object may have given a key after the run began: the stamp of the manager that owns the key (as late as the key can have been written), else of the object. What is not known is not a drift. */
function movedAfter(facts: ObjectFacts | undefined, key: string, startedAt: number | undefined): boolean {
  if (startedAt === undefined || facts === undefined) {
    return false;
  }

  const at = facts.written.keys.get(key) ?? facts.written.all;
  return at !== undefined && at > startedAt;
}

/** A value that a later definition overrides is not what the container runs with: what a press of Reveal would ask for is not kept with it. */
const covered = (value: EnvValue): EnvValue => (value.kind === 'masked' ? { kind: 'masked', size: value.size } : value);

// --- the fields of the Pod and the resources of the container -----------------------------------------------------------------------------------------------------------

const LABEL_FIELD = /^metadata\.(labels|annotations)\['(.*)'\]$/;

const entriesText = (entries: Readonly<Record<string, string>>): string =>
  Object.entries(entries)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join('\n');

const addresses = (list: ReadonlyArray<{ readonly ip?: string }> | undefined): string => (list ?? []).flatMap((address) => (address.ip === undefined ? [] : [address.ip])).join(',');

/** The annotations as the downward API writes them, a line each: the value of a protected annotation (K19.2) is the mask, as on every page of the plugin. */
const annotationsText = (annotations: Readonly<Record<string, string>>): string => entriesText(Object.fromEntries(Object.entries(annotations).map(([key, value]) => [key, isProtectedAnnotation(key) ? MASK : value])));

/** The value of a field of the Pod, which is empty while the Pod has not been given it. */
function fieldOf(pod: PodDetail, path: string): string | undefined {
  const quoted = LABEL_FIELD.exec(path);
  if (quoted !== null) {
    return (quoted[1] === 'labels' ? pod.metadata.labels : pod.metadata.annotations)[quoted[2] ?? ''];
  }

  switch (path) {
    case 'metadata.name':
      return pod.metadata.name;
    case 'metadata.namespace':
      return pod.metadata.namespace;
    case 'metadata.uid':
      return pod.metadata.uid;
    case 'metadata.labels':
      return entriesText(pod.metadata.labels);
    case 'metadata.annotations':
      return annotationsText(pod.metadata.annotations);
    case 'spec.nodeName':
      return pod.spec.nodeName;
    case 'spec.serviceAccountName':
      return pod.spec.serviceAccountName;
    case 'status.hostIP':
      return pod.status.hostIP;
    case 'status.hostIPs':
      return addresses(pod.status.hostIPs);
    case 'status.podIP':
      return pod.status.podIP;
    case 'status.podIPs':
      return addresses(pod.status.podIPs);
    default:
      return undefined;
  }
}

function fieldValue(pod: PodDetail | undefined, path: string): EnvValue {
  if (pod === undefined) {
    return { kind: 'path', text: path };
  }

  // A protected annotation has no value in the data: the row says it is there, and the mask is all it shows.
  const [, kind, key = ''] = LABEL_FIELD.exec(path) ?? [];
  if (kind === 'annotations' && isProtectedAnnotation(key) && (pod.metadata.annotations[key] ?? '') !== '') {
    return { kind: 'masked', size: undefined };
  }

  const found = fieldOf(pod, path);
  return found === undefined || found === '' ? absent('unassigned') : { kind: 'resolved', text: found };
}

/** What the platform fills in for a limit that the container does not set: whatever the node can give. */
const ALLOCATABLE = 'Node allocatable';

/**
 * The quantity of a container divided by the divisor and rounded up, in the unit of the divisor, as the kubelet does: the processor in thousandths of a core, everything else in whole units. The container is the one the reference names, else the one it is
 * in (an init container may be named). A limit that is not set is what the node can give; a request that is not set is the limit, which the API server gives every Pod made from a template, and nothing where there is none.
 */
function resourceValue(spec: PodSpecDetail, container: ContainerSpec, from: Extract<EnvVarSource, { readonly kind: 'resourceFieldRef' }>): EnvValue {
  const { resource, divisor, containerName } = from;
  const dot = resource.indexOf('.');
  const named = containerName === undefined || containerName === '' ? container : [...(spec.initContainers ?? []), ...(spec.containers ?? [])].find((candidate) => candidate.name === containerName);
  if (dot < 0 || named === undefined) {
    return { kind: 'path', text: resource };
  }

  const kind = resource.slice(0, dot);
  const name = resource.slice(dot + 1);
  const set = kind === 'limits' ? named.limits[name] : (named.requests[name] ?? named.limits[name]);
  if (set === undefined) {
    return { kind: 'resolved', text: kind === 'limits' ? ALLOCATABLE : '0' };
  }

  const amount = quantityOf(set);
  const per = quantityOf(divisor ?? '1');
  if (amount === undefined || per === undefined || per === 0) {
    return { kind: 'path', text: resource };
  }

  const scale = name === 'cpu' ? 1000 : 1;
  return { kind: 'resolved', text: String(Math.ceil(Math.round(amount * scale) / Math.round(per * scale))) };
}

// --- the model ---------------------------------------------------------------------------------------------------------------------------------------------------------------

type Definition = {
  readonly name: string;
  readonly via: 'env' | 'envFrom';
  readonly origin: EnvOrigin;
  readonly source: string;
  readonly value: EnvValue;
  readonly error: boolean;
  /** The object it is read from was written after the container's run began, so the value may have changed. */
  readonly drift: boolean;
};

type SourceState = {
  readonly id: string;
  readonly label: string;
  tone: 'error' | 'warning' | undefined;
  /** The keys of the object are not known: it is being read, or may not be, and a whole object is a variable for each of them. */
  unknown: boolean;
};

const ids = { configMap: (name: string): string => `configMap:${name}`, secret: (name: string): string => `secret:${name}` };
const FIXED: Readonly<Record<string, string>> = { inline: 'Inline', pod: 'Pod', file: 'File' };

/** What a source is called: the name of its object, or the word of the kind of source it is. */
const labelOfSource = (id: string): string => FIXED[id] ?? sourceObjectOf(id)?.name ?? id;

/** A definition that sets nothing: an optional reference to an object or a key that is not there, which the kubelet skips before it sets the name. */
const skipped = (definition: Definition): boolean => definition.value.kind === 'absent' && definition.value.reason === 'optional';

export function envModel({ container, spec, pod, objects, startedAt }: EnvInput): EnvModel {
  const states = new Map<string, SourceState>();
  const definitions: Definition[] = [];
  const defined = new Set<string>();
  let pending = false;

  const source = (id: string): SourceState => {
    let found = states.get(id);
    if (found === undefined) {
      found = { id, label: labelOfSource(id), tone: undefined, unknown: false };
      states.set(id, found);
    }

    return found;
  };
  const raise = (state: SourceState, tone: 'error' | 'warning'): void => {
    if (state.tone !== 'error') {
      state.tone = tone;
    }
  };
  const define = (definition: Definition): void => {
    const state = source(definition.source);
    if (definition.error) {
      raise(state, 'error');
    } else if (definition.value.kind === 'absent' && (definition.value.reason === 'denied' || definition.value.reason === 'unread') && definition.origin.kind === 'object') {
      raise(state, 'warning');
    } else if (definition.value.kind === 'pending') {
      pending = true;
    }

    definitions.push(definition);
  };

  // `envFrom`, in the order it lists its objects: every key of an object is a variable, each name after the prefix, as the kubelet exports it.
  for (const entry of container.envFrom) {
    const { kind, name, optional } = entry.ref;
    const id = ids[kind](name);
    const state = source(id);
    const looked = envFromKeys(kind, name, objects);
    if (looked.state === 'found') {
      for (const [key, value] of looked.keys) {
        const variable = `${entry.prefix ?? ''}${key}`;
        defined.add(variable);
        definitions.push({
          name: variable,
          via: 'envFrom',
          origin: { kind: 'object', object: kind === 'configMap' ? 'ConfigMap' : 'Secret', name, key },
          source: id,
          value,
          error: false,
          drift: movedAfter(factsOf(objects, kind === 'configMap' ? 'ConfigMap' : 'Secret', name), key, startedAt),
        });
      }

      continue;
    }

    if (looked.state === 'missing') {
      if (optional !== true) {
        raise(state, 'error');
      }

      continue;
    }

    state.unknown = true;
    if (looked.state === 'pending') {
      pending = true;
    } else {
      raise(state, 'warning');
    }
  }

  // `env`: each variable in order, and each sees the variables that were defined before it. A variable that sets nothing defines no name.
  for (const variable of container.env) {
    const definition = definitionOf(variable, container, spec, pod, objects, defined, source, startedAt);
    define(definition);
    if (!skipped(definition)) {
      defined.add(variable.name);
    }
  }

  // One name is one row: the last definition wins, and each one it overrides is kept under it, the nearest first. A definition that sets nothing is not the one that wins, and the one it follows is not overridden by it.
  const winners = new Map<string, { winner: Definition; shadowed: EnvShadow[] }>();
  for (const definition of definitions) {
    const entry = winners.get(definition.name);
    if (entry === undefined) {
      winners.set(definition.name, { winner: definition, shadowed: [] });
    } else if (!skipped(definition)) {
      if (!skipped(entry.winner)) {
        entry.shadowed.unshift({ origin: entry.winner.origin, source: entry.winner.source, value: covered(entry.winner.value), overriddenBy: definition.via });
      }

      entry.winner = definition;
    }
  }

  const counts = new Map<string, number>();
  const rows = [...winners.entries()].map(([name, { winner, shadowed }]): EnvRow => {
    const sources = [...new Set([winner.source, ...shadowed.map((shadow) => shadow.source)])];
    for (const id of sources) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }

    return { name, origin: winner.origin, source: winner.source, sources, value: winner.value, error: winner.error, shadowed, drift: winner.drift };
  });
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  // The objects in the order they are first read, then the rest in a fixed one.
  const all = [...states.values()];
  const objectsFirst = [...all.filter((state) => sourceObjectOf(state.id) !== undefined), ...(['inline', 'pod', 'file'] as const).flatMap((id) => all.filter((state) => state.id === id))];
  return {
    rows,
    sources: objectsFirst.map((state): EnvSource => ({ id: state.id, label: state.label, count: state.unknown ? undefined : (counts.get(state.id) ?? 0), tone: state.tone })),
    count: rows.length,
    pending,
  };
}

/** The definition one variable of `env` makes. */
function definitionOf(
  variable: EnvVar,
  container: ContainerSpec,
  spec: PodSpecDetail,
  pod: PodDetail | undefined,
  objects: ReferencedObjects,
  defined: ReadonlySet<string>,
  source: (id: string) => SourceState,
  startedAt: number | undefined,
): Definition {
  const { name, from } = variable;
  const make = (origin: EnvOrigin, id: string, valued: Valued, drift = false): Definition => ({ name, via: 'env', origin, source: id, value: valued.value, error: valued.error, drift });
  /** A value that is there, read from an object that was written after the run began, so that it may have changed. */
  const moved = (valued: Valued, kind: 'ConfigMap' | 'Secret', objectName: string, key: string): boolean =>
    valued.value.kind !== 'absent' && valued.value.kind !== 'pending' && movedAfter(factsOf(objects, kind, objectName), key, startedAt);
  if (from === undefined) {
    const raw = variable.value ?? '';
    // A value whose name says it is a credential is covered, with no size: the Pod's record holds it, and the page draws it only for a press.
    const value: EnvValue = raw !== '' && looksLikeCredential(name) ? { kind: 'masked', size: undefined, reveal: { kind: 'inline', text: raw } } : textValue(raw === '' ? [] : segmentsOf(raw, defined, spec), raw);
    return make({ kind: 'inline' }, 'inline', { value, error: false });
  }

  switch (from.kind) {
    case 'fieldRef':
      return make({ kind: 'field', path: from.fieldPath }, 'pod', { value: fieldValue(pod, from.fieldPath), error: false });
    case 'resourceFieldRef':
      return make({ kind: 'resource', resource: from.resource }, 'pod', { value: resourceValue(spec, container, from), error: false });
    case 'fileKeyRef':
      return make({ kind: 'file', volume: from.volumeName, path: from.path, key: from.key }, 'file', { value: absent('unread'), error: false });
    case 'configMapKeyRef': {
      const id = ids.configMap(from.name);
      source(id);
      const valued = keyValue(look(objects.configMaps, from.name), from.key, from.optional, configMapText);
      return make({ kind: 'object', object: 'ConfigMap', name: from.name, key: from.key }, id, valued, moved(valued, 'ConfigMap', from.name, from.key));
    }

    case 'secretKeyRef': {
      const id = ids.secret(from.name);
      source(id);
      const valued = keyValue<number | undefined>(look(objects.secrets, from.name), from.key, from.optional, (size) => secretMasked(objects, from.name, from.key, size));
      return make({ kind: 'object', object: 'Secret', name: from.name, key: from.key }, id, valued, moved(valued, 'Secret', from.name, from.key));
    }
  }
}

// --- the objects a template reads ------------------------------------------------------------------------------------------------------------------------------------

/** The name of every ConfigMap and Secret that any container of a template reads a variable from, each once, in the order of their names: what the page reads to fill the rows. */
export function envReferences(spec: PodSpecDetail): { readonly configMaps: readonly string[]; readonly secrets: readonly string[] } {
  const configMaps = new Set<string>();
  const secrets = new Set<string>();
  const containers = [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])];
  const fromEntries = (entries: readonly EnvFromSource[]): void => {
    for (const { ref } of entries) {
      (ref.kind === 'configMap' ? configMaps : secrets).add(ref.name);
    }
  };
  for (const container of containers) {
    fromEntries(container.envFrom);
    for (const { from } of container.env) {
      if (from?.kind === 'configMapKeyRef') {
        configMaps.add(from.name);
      } else if (from?.kind === 'secretKeyRef') {
        secrets.add(from.name);
      }
    }
  }

  const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return { configMaps: [...configMaps].sort(byName), secrets: [...secrets].sort(byName) };
}

// --- the filter ------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type EnvFilter = {
  /** The id of a source, or null for every source. */
  readonly source: string | null;
  readonly query: string;
  /** The one variable a reference was pressed for: the rows are the row of that name alone, whatever the query says. The person typing a query sets none. */
  readonly name?: string | undefined;
};

export type EnvFiltered = {
  /** The rows of the source that match the query. */
  readonly rows: readonly EnvRow[];
  /** The rows of every source that match the query: what "All" counts. */
  readonly total: number;
  /** The rows that match the query in each source, which the source's chip counts. */
  readonly counts: ReadonlyMap<string, number>;
};

/** What a row says of its value where it is drawn: the first line of a value that has several, the value of a field once the Pod resolves it, and nothing for a mask, which says nothing that a query could find. */
function shownText(value: EnvValue): string {
  switch (value.kind) {
    case 'text':
      return (value.segments.map((segment) => (segment.kind === 'text' ? segment.text : `$(${segment.name})`)).join('').split('\n', 1)[0]) ?? '';
    case 'resolved':
    case 'path':
      return value.text.split('\n', 1)[0] ?? '';
    default:
      return '';
  }
}

/** The rows that match a query, by their names and by the values that are drawn, in any case, or the one named row; and how many each source is in among them, as the one that wins or as one it overrides. */
export function filterEnv(model: EnvModel, { source, query, name }: EnvFilter): EnvFiltered {
  const needle = query.trim().toLowerCase();
  const matching =
    name !== undefined
      ? model.rows.filter((row) => row.name === name)
      : needle === ''
        ? model.rows
        : model.rows.filter((row) => row.name.toLowerCase().includes(needle) || shownText(row.value).toLowerCase().includes(needle));
  const counts = new Map<string, number>(model.sources.map((each) => [each.id, 0]));
  for (const row of matching) {
    for (const id of row.sources) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  return { rows: source === null ? matching : matching.filter((row) => row.sources.includes(source)), total: matching.length, counts };
}
