import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import {
  menuOutlet,
  outlet,
  tabOutlet,
  type PointContext,
} from '@omniviewdev/runtime/ui/extensions/v1';

import type { DetailView } from '../contract/v1';
import { podIP, podNode } from '../kinds/pods/fields';
import { podStatusWord } from '../kinds/pods/status';
import { podDetail, type PodDetail } from '../pod/data/object';

import { MANAGED_BY_LABEL, type LocatedObject } from './object';

// What the plugin publishes of a Pod to the contributors of its three Pod points (`ui/extension-points/index.ts`, `podFacts`, which says what each fact means and what the stability promise is). ONE builder makes
// the facts from the decoded Pod, so that the page's header, its tabs, its Overview, a row of the list and a shell session's tab say the same of the same Pod; what differs between them is only how the Pod was
// found. Nothing here reads a cluster or a connection: the Pod is a record the page or the list already holds, and the connection's capabilities are handed in.
//
// The rules, each held by `pod.test.ts`:
//   - a fact that is not known is ABSENT: no `''`, no `0`, no `[]` made up (a condition on it never matches), and a Pod without its identity (name, namespace, uid) has no facts at all;
//   - a text or a list is published whole or not at all, within the host's bounds: never cut to fit;
//   - labels: the sorted KEYS, and the values of the six recommended `app.kubernetes.io/*` labels and of the one label that names an extension as the Pod's manager. No other value;
//   - annotations: ONE, `kubectl.kubernetes.io/default-container`, because it names a container, which kubectl itself acts on, and because the others are unbounded and can hold a whole manifest or a secret; and only when it IS a container name (a DNS label of at most 63) that is one of the Pod's regular containers, so no other text of the annotation is ever published;
//   - `restarts` is known only once EVERY regular container of the spec has said its count: none reported, or only some, is not zero. Init containers, the sidecars among them, and ephemeral containers are never counted;
//   - never the environment, the spec, the status, a volume, an image or a secret.

/** The facts of the Pod tabs and of the Pod menus: the same, as the point package declares them. */
export type PodFacts = PointContext<typeof podTabs>;
/** The facts of a Pod's Overview card: only what every Pod with a phase has (a section protocol has no optional fact). */
export type PodSectionFacts = PointContext<typeof podOverview>;

/** The six recommended labels of the Kubernetes documentation, by the fact each one's value is published as. */
export const APP_LABELS = {
  appName: 'app.kubernetes.io/name',
  appInstance: 'app.kubernetes.io/instance',
  appVersion: 'app.kubernetes.io/version',
  appComponent: 'app.kubernetes.io/component',
  appPartOf: 'app.kubernetes.io/part-of',
  appManagedBy: 'app.kubernetes.io/managed-by',
} as const;

/** The only annotation of a Pod that is published (as `defaultContainer`). */
export const DEFAULT_CONTAINER_ANNOTATION = 'kubectl.kubernetes.io/default-container';

/** The host's bounds on a fact (`MAX_LIST_ITEMS`, `MAX_LIST_ITEM` and the string bound of the runtime's wire contract). */
const MAX_TEXT = 4096;
const MAX_ITEMS = 64;
const MAX_ITEM = 256;

/** A fact that is text: the string when there is one the host takes whole, never an empty one made up for a missing value. */
function text(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' && value.length <= MAX_TEXT ? value : undefined;
}

/** A fact that is a list: the list when the host takes it whole (at most 64 entries of at most 256 units, none empty), else nothing. A list is never cut: a cut list says a different thing. */
function list(values: readonly string[] | undefined): readonly string[] | undefined {
  return values !== undefined &&
    values.length <= MAX_ITEMS &&
    values.every((value) => value !== '' && value.length <= MAX_ITEM)
    ? values
    : undefined;
}

/** A fact that is a count: a whole number that is not negative. */
function count(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A container name as the API server holds it: a DNS label of at most 63 characters (RFC 1123). */
const CONTAINER_NAME = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

/** An RFC 3339 time (`2026-11-30T06:04:12Z`), which is how the API server writes `metadata.creationTimestamp`. */
const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A fact that is a time: the text the Pod says when it is an RFC 3339 time of a real date, else nothing. */
function timestamp(value: string | undefined): string | undefined {
  return value !== undefined && RFC_3339.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

/**
 * The restarts of the regular containers, known only once EVERY container of `spec.containers` has a status that says its count (a status belongs to its container by name): the sum is then the Pod's. A Pod that has reported
 * none, or only some, has not said it has none: the fact is absent, so a condition on it never matches (`restarts` equals 0 is a Pod whose every container says 0). Init containers (the sidecars among them, which restart
 * under their own policy) and ephemeral containers are never counted: only `containerStatuses` is read.
 */
function restartsOf(pod: PodDetail): number | undefined {
  const containers = pod.spec.containers;
  if (containers === undefined || containers.length === 0) {
    return undefined;
  }

  const reported = new Map(
    pod.status.containerStatuses?.map((status) => [status.name, status.restartCount] as const),
  );
  let total = 0;
  for (const { name } of containers) {
    const restarts = count(reported.get(name));
    if (restarts === undefined) {
      return undefined;
    }

    total += restarts;
  }

  return count(total);
}

/** The container `kubectl.kubernetes.io/default-container` names, when it is a container name (a DNS label of at most 63) and one of the Pod's regular containers; any other text the annotation holds is no fact. */
function defaultContainerOf(pod: PodDetail): string | undefined {
  const named: string | undefined = pod.metadata.annotations[DEFAULT_CONTAINER_ANNOTATION];
  const regular = pod.spec.containers?.some((container) => container.name === named) === true;
  return named !== undefined && CONTAINER_NAME.test(named) && regular ? named : undefined;
}

/** The members that have a value. An absent fact is a missing key, never an `undefined` (the host refuses the one and keeps the other). */
function defined<T extends Record<string, unknown>>(
  facts: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/**
 * The facts of a Pod, or undefined when it has no identity to publish (a name, a namespace and a uid, all text). `capabilities` (published as `clusterCapabilities`) is what the Pod's connection serves, when that is known
 * (`capabilities.ts`): not known is absent, and so is a connection with none to say it.
 */
export function podFacts(
  pod: PodDetail,
  capabilities: readonly string[] | undefined,
): PodFacts | undefined {
  const { labels, ownerReferences } = pod.metadata;
  const name = text(pod.metadata.name);
  const namespace = text(pod.metadata.namespace);
  const uid = text(pod.metadata.uid);
  if (name === undefined || namespace === undefined || uid === undefined) {
    return undefined;
  }

  const value = (key: string) => text(labels[key]);
  // The controller is the owner reference that says it is. An owner that lacks its kind or its name is no owner: half of one is not a fact.
  const controller = ownerReferences.find((reference) => reference.controller === true);
  const ownerKind = text(controller?.kind);
  const ownerName = text(controller?.name);
  const owned = ownerKind !== undefined && ownerName !== undefined;
  return {
    name,
    namespace,
    uid,
    ...defined({
      createdAt: timestamp(pod.metadata.creationTimestamp),
      phase: text(pod.status.phase),
      status: text(podStatusWord(pod)),
      node: text(podNode(pod)),
      podIP: text(podIP(pod)),
      ownerKind: owned ? ownerKind : undefined,
      ownerName: owned ? ownerName : undefined,
      serviceAccount: text(pod.spec.serviceAccountName),
      containers: list(pod.spec.containers?.map((container) => container.name)),
      restarts: restartsOf(pod),
      labelKeys: list(Object.keys(labels).sort()),
      appName: value(APP_LABELS.appName),
      appInstance: value(APP_LABELS.appInstance),
      appVersion: value(APP_LABELS.appVersion),
      appComponent: value(APP_LABELS.appComponent),
      appPartOf: value(APP_LABELS.appPartOf),
      appManagedBy: value(APP_LABELS.appManagedBy),
      managedBy: value(MANAGED_BY_LABEL),
      defaultContainer: defaultContainerOf(pod),
      clusterCapabilities: list(capabilities),
    }),
  };
}

/** The facts of a Pod's Overview card: the five that a section can publish, and only for a Pod that has a phase (and so a status word). */
export function podSectionFacts(facts: PodFacts): PodSectionFacts | undefined {
  const { name, namespace, uid, phase, status } = facts;
  return phase === undefined || status === undefined
    ? undefined
    : { name, namespace, uid, phase, status };
}

/** The facts of the Pod a located object is: the object was found by the route or by the row, so its uid must be the uid the Pod's own metadata says. Otherwise nothing. */
function locatedFacts(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
): PodFacts | undefined {
  const facts = podFacts(podDetail(object.record), capabilities);
  return facts?.uid === object.uid ? facts : undefined;
}

/** The menu of a located Pod: the point and the facts of ITS Pod. A row of the list, the header of the Pod's page and the tab of its shell session each say it. */
export function podMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = locatedFacts(object, capabilities);
  return facts === undefined ? undefined : menuOutlet(podActions, facts);
}

/** One outlet of a page, as the detail contract holds it. */
type DetailOutlet = NonNullable<DetailView['tabOutlet']>;

/** What the Pod's page places for a located Pod: its place on the object (the scope key and the points of the strip and of the header menu) and the outlets of its Overview. */
export type PodPlacement = {
  readonly view: Pick<DetailView, 'extensionScopeKey' | 'tabOutlet' | 'headerMenuOutlet'>;
  readonly overview: readonly DetailOutlet[];
};

/**
 * What the page places for a Pod that was located in the page's own route and connection (`locateObject`) and is read, current and not refreshing: the page's scope key is the Pod's uid, which is what a row's
 * menu names when it opens this page (`rowDetail`), and the three points are placed with the Pod's facts. The Overview card is placed only for a Pod that has a phase.
 */
export function podPlacement(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
): PodPlacement | undefined {
  const facts = locatedFacts(object, capabilities);
  if (facts === undefined) {
    return undefined;
  }

  const section = podSectionFacts(facts);
  return {
    view: {
      extensionScopeKey: object.uid,
      tabOutlet: tabOutlet(podTabs, facts),
      headerMenuOutlet: menuOutlet(podActions, facts),
    },
    overview: section === undefined ? [] : [outlet(podOverview, section)],
  };
}
