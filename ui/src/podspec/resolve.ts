import { isProtectedAnnotation, MASK } from '../kinds/detail/metadata';
import type { PodDetail } from '../pod/data/object';

import { tokensOf } from './command';
import type { ContainerSpec, EnvVarSource, PodSpecDetail, StringMap } from './object';
import { quantityOf } from './quantity';

// Where a spec refers to something the platform fills in (a field of the Pod, a limit of the container, the value of an earlier variable), what the reference comes to. The answers are made here and nowhere else, so every place that refers, the environment of
// a container, the files of a downward API volume, says the same. Pure and time-free: a reference comes to the same in a test, in a browser and in a different year. What a reference cannot come to is said in the one way it cannot: a Pod that has not been
// given the field yet, or the template of a workload, whose Pods will each have their own.

/**
 * What a reference to a field of the Pod is read against: a Pod, which answers every field it holds, or the template of a workload, which answers what it says itself and what every Pod it makes is given (its namespace, its account, its labels and
 * annotations) and nothing that is each Pod's own.
 */
export type Referent =
  | { readonly mode: 'pod'; readonly pod: PodDetail }
  | { readonly mode: 'template'; readonly spec: PodSpecDetail; readonly namespace: string | undefined; readonly labels: StringMap; readonly annotations: StringMap };

/** What a reference comes to. */
export type Answer =
  /** What the platform fills in. */
  | { readonly kind: 'text'; readonly text: string }
  /** An annotation that can hold a credential: its value is never in the data. */
  | { readonly kind: 'masked' }
  /** A Pod that has not been given the field (yet): no value, which is not an empty one. */
  | { readonly kind: 'unassigned' }
  /** A template cannot say it: each Pod the workload makes is given its own. */
  | { readonly kind: 'per-pod' }
  /** A reference that is none the page can read (a resource of the wrong form, a quantity that is not one). */
  | { readonly kind: 'unknown' };

// --- the fields of the Pod ---------------------------------------------------------------------------------------------------------------------------------------------

const LABEL_FIELD = /^metadata\.(labels|annotations)\['(.*)'\]$/;

const entriesText = (entries: Readonly<Record<string, string>>): string =>
  Object.entries(entries)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join('\n');

const addresses = (list: ReadonlyArray<{ readonly ip?: string }> | undefined): string => (list ?? []).flatMap((address) => (address.ip === undefined ? [] : [address.ip])).join(',');

/** The annotations as the downward API writes them, a line each: the value of a protected annotation (K19.2) is the mask, as on every page of the plugin. */
const annotationsText = (annotations: Readonly<Record<string, string>>): string => entriesText(Object.fromEntries(Object.entries(annotations).map(([key, value]) => [key, isProtectedAnnotation(key) ? MASK : value])));

/** The value of a field of a Pod, which is empty while the Pod has not been given it. */
function podField(pod: PodDetail, path: string): string | undefined {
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

/** A value that is there, or none: the empty text is no value. */
const given = (found: string | undefined): Answer => (found === undefined || found === '' ? { kind: 'unassigned' } : { kind: 'text', text: found });

/** What a template says of a field every Pod it makes is given, or that the field is each Pod's own. A label or an annotation the template does not say may be added by a controller or a webhook, so it is each Pod's own, not one the Pod lacks. */
function templateField(template: Extract<Referent, { readonly mode: 'template' }>, path: string): Answer {
  const quoted = LABEL_FIELD.exec(path);
  if (quoted !== null) {
    const [, kind, key = ''] = quoted;
    const value = (kind === 'labels' ? template.labels : template.annotations)[key];
    return value === undefined ? { kind: 'per-pod' } : given(value);
  }

  switch (path) {
    case 'metadata.namespace':
      return template.namespace === undefined || template.namespace === '' ? { kind: 'per-pod' } : { kind: 'text', text: template.namespace };
    case 'spec.serviceAccountName':
      return template.spec.serviceAccountName === undefined ? { kind: 'per-pod' } : given(template.spec.serviceAccountName);
    default:
      return { kind: 'per-pod' };
  }
}

/** What a reference to a field of the Pod (`status.podIP`, `metadata.labels['app']`) comes to. */
export function resolveField(referent: Referent, path: string): Answer {
  const [, kind, key = ''] = LABEL_FIELD.exec(path) ?? [];
  // A protected annotation has no value in the data: the row says it is there, and the mask is all it shows.
  if (kind === 'annotations' && isProtectedAnnotation(key)) {
    const value = referent.mode === 'pod' ? referent.pod.metadata.annotations[key] : referent.annotations[key];
    if ((value ?? '') !== '') {
      return { kind: 'masked' };
    }
  }

  return referent.mode === 'pod' ? given(podField(referent.pod, path)) : templateField(referent, path);
}

// --- the resources of a container ---------------------------------------------------------------------------------------------------------------------------------

/** What the platform fills in for a limit that the container does not set: whatever the node can give. */
const ALLOCATABLE = 'Node allocatable';

/**
 * The quantity of a container divided by the divisor and rounded up, in the unit of the divisor, as the kubelet does: the processor in thousandths of a core, everything else in whole units. The container is the one the reference names, else the one it is
 * in (an init container may be named). A limit that is not set is what the node can give; a request that is not set is the limit, which the API server gives every Pod made from a template, and nothing where there is none.
 */
export function resolveResource(spec: PodSpecDetail, container: ContainerSpec, from: Pick<Extract<EnvVarSource, { readonly kind: 'resourceFieldRef' }>, 'resource' | 'containerName' | 'divisor'>): Answer {
  const { resource, divisor, containerName } = from;
  const dot = resource.indexOf('.');
  const named = containerName === undefined || containerName === '' ? container : [...(spec.initContainers ?? []), ...(spec.containers ?? [])].find((candidate) => candidate.name === containerName);
  if (dot < 0 || named === undefined) {
    return { kind: 'unknown' };
  }

  const kind = resource.slice(0, dot);
  const name = resource.slice(dot + 1);
  const set = kind === 'limits' ? named.limits[name] : (named.requests[name] ?? named.limits[name]);
  if (set === undefined) {
    return { kind: 'text', text: kind === 'limits' ? ALLOCATABLE : '0' };
  }

  const amount = quantityOf(set);
  const per = quantityOf(divisor ?? '1');
  if (amount === undefined || per === undefined || per === 0) {
    return { kind: 'unknown' };
  }

  const scale = name === 'cpu' ? 1000 : 1;
  return { kind: 'text', text: String(Math.ceil(Math.round(amount * scale) / Math.round(per * scale))) };
}

// --- the variables defined before a value -----------------------------------------------------------------------------------------------------------------------------

/** A part of a value that is text, or a reference to a variable: whether a variable of that name is defined before the value, and what it holds when that is known. */
export type Part = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'ref'; readonly name: string; readonly defined: boolean; readonly resolved: string | undefined };

/** What the variables defined before a value hold, by name: a name whose value is not known (a Secret's key, a field a template cannot answer) is in it, defined and with no value. */
export type Scope = ReadonlyMap<string, string | undefined>;

export type Expanded = {
  readonly parts: readonly Part[];
  /** What the value comes to, once every reference it holds to a defined variable is known; none while one is not. A reference to a name that is defined nowhere before the value stays as it was written, as the kubelet leaves it. */
  readonly text: string | undefined;
};

/**
 * A value as the kubelet expands it: `$(NAME)` is the variable defined before the value (the syntax is the command line's own, `tokensOf`), `$$` is one `$`, and a reference to a name that nothing defined before is left as it was written. `platform` says
 * which of those names the platform may set after all (a service's variables), whose value the page cannot know, so the value they stand in cannot be known either.
 */
export function expand(value: string, scope: Scope, platform: (name: string) => boolean = () => false): Expanded {
  let known = true;
  let text = '';
  const parts = tokensOf(value).map((token): Part => {
    if (token.kind === 'text') {
      text += token.text;
      return token;
    }

    const defined = scope.has(token.name);
    const resolved = defined ? scope.get(token.name) : undefined;
    if (!defined && !platform(token.name)) {
      text += `$(${token.name})`;
    } else if (resolved === undefined) {
      known = false;
    } else {
      text += resolved;
    }

    return { kind: 'ref', name: token.name, defined, resolved };
  });
  return { parts, text: known ? text : undefined };
}
