import {
  deploymentActions,
  deploymentTabs,
  ingressOverview,
  ingressTabs,
  nodeOverview,
  nodeTabs,
  persistentVolumeOverview,
  persistentVolumeTabs,
  serviceAccountOverview,
  serviceAccountTabs,
  serviceActions,
  serviceOverview,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet, outlet, tabOutlet, type PointContext } from '@omniviewdev/runtime/ui/extensions/v2';
import type { DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import type { Value } from '@omniviewdev/runtime/ui/v2';

import { count, defined, labelFacts, list, text, timestamp } from './facts';
import { ownLabels, type LocatedObject } from './object';

// What the plugin publishes of a Deployment and of a Service to the contributors of their points (`ui/extension-points/index.ts` says what each fact means and what the stability promise is): the tabs of the object's own page, the menu of
// its header and the menu of its row in its list publish the SAME facts about the object: who it is (its name, namespace and uid), when it was created and what its cluster serves (`createdAt`, `clusterCapabilities`, each ABSENT when it is not
// known: `facts.ts`), the facts of its own labels and the kind's own (a Deployment's `replicas` and `readyReplicas`, a Service's `type` and `clusterIP`). An object that cannot say its name, namespace and uid has no facts at all. Never a fact: an
// annotation, the selector, a port, an external address, a label value but the recommended ones and the manager's, the rest of the spec or the status.

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

/** The facts of the Deployment tabs and of the Deployment menu: the same. */
export type DeploymentFacts = PointContext<typeof deploymentTabs>;

/** The facts of the Service tabs and of the Service menu: the same. */
export type ServiceFacts = PointContext<typeof serviceTabs>;

const stringIn = (map: ValueMap | undefined, key: string): string | undefined => {
  const value = map?.[key];
  return value?.kind === 'string' ? value.value : undefined;
};

const mapIn = (map: ValueMap | undefined, key: string): ValueMap | undefined => {
  const value = map?.[key];
  return value?.kind === 'map' ? value.value : undefined;
};

/** A whole number the object says (`spec.replicas`, `status.readyReplicas`): its own, never made up for one it does not say. */
const countIn = (map: ValueMap | undefined, key: string): number | undefined => {
  const value = map?.[key];
  return value?.kind === 'int64' || value?.kind === 'uint64' ? count(Number(value.value)) : undefined;
};

/** The body of the object's record, which `locateObject` held to the object the page or the row names. */
function bodyOf({ record }: LocatedObject): ValueMap | undefined {
  const body = record.record.body;
  return body.kind === 'map' ? body.value : undefined;
}

/** Which object it is: its name and namespace (the ones `locateObject` verified) and its uid, all text; or nothing, for an object that cannot say. */
function identityOf(object: LocatedObject) {
  const name = text(stringIn(object.metadata, 'name'));
  const namespace = text(stringIn(object.metadata, 'namespace'));
  const uid = text(object.uid);
  return name === undefined || namespace === undefined || uid === undefined
    ? undefined
    : { name, namespace, uid };
}

/** What a Deployment and a Service say of when they were created and of their cluster: the object's own creation time and what its cluster serves (`capabilities`, when that is known: `capabilities.ts`). */
function objectFacts({ metadata }: LocatedObject, capabilities: readonly string[] | undefined) {
  return defined({
    createdAt: timestamp(stringIn(metadata, 'creationTimestamp')),
    clusterCapabilities: list(capabilities),
  });
}

/**
 * How many replicas of a Deployment are ready (`status.readyReplicas`), known once the controller has reported: the status says an `observedGeneration`. The API leaves out a count of zero, so a Deployment that has reported and whose status has no
 * `readyReplicas` has none ready (scaled to zero, or none ready yet): 0, and `readyReplicas equals 0` holds for it. Absent only for a Deployment with no status yet, and for one whose status says a count that is not a count (a wrong value is no fact, and
 * is never turned into 0).
 */
function readyReplicasOf(status: ValueMap | undefined): number | undefined {
  if (status?.readyReplicas !== undefined) {
    return countIn(status, 'readyReplicas');
  }

  return countIn(status, 'observedGeneration') === undefined ? undefined : 0;
}

/** The facts of a located Deployment: `replicas` is `spec.replicas` (the desired count) and `readyReplicas` is `status.readyReplicas` once the controller has reported (`readyReplicasOf`), each only when the record says it. */
export function deploymentFacts(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
): DeploymentFacts | undefined {
  const identity = identityOf(object);
  if (identity === undefined) {
    return undefined;
  }

  const body = bodyOf(object);
  return {
    ...identity,
    ...objectFacts(object, capabilities),
    ...defined({
      replicas: countIn(mapIn(body, 'spec'), 'replicas'),
      readyReplicas: readyReplicasOf(mapIn(body, 'status')),
    }),
    ...labelFacts(ownLabels(object.metadata)),
  };
}

/** The facts of a located Service: `type` is `spec.type` and `clusterIP` is `spec.clusterIP`, its primary address (`None` for a headless Service), each only when the record says it. Never `clusterIPs`, `externalIPs`, `externalName`, the ports, the selector or the load balancer's status. */
export function serviceFacts(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
): ServiceFacts | undefined {
  const identity = identityOf(object);
  if (identity === undefined) {
    return undefined;
  }

  const spec = mapIn(bodyOf(object), 'spec');
  return {
    ...identity,
    ...objectFacts(object, capabilities),
    ...defined({ type: text(stringIn(spec, 'type')), clusterIP: text(stringIn(spec, 'clusterIP')) }),
    ...labelFacts(ownLabels(object.metadata)),
  };
}

/** The menu of a located Deployment: the point and the facts of ITS Deployment. A row of the list and the header of the Deployment's page each say it. */
export function deploymentMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = deploymentFacts(object, capabilities);
  return facts === undefined ? undefined : menuOutlet(deploymentActions, facts);
}

/** The menu of a located Service: the point and the facts of ITS Service. A row of the list and the header of the Service's page each say it. */
export function serviceMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = serviceFacts(object, capabilities);
  return facts === undefined ? undefined : menuOutlet(serviceActions, facts);
}

/** What the page of a located Deployment places: its place on the object (the scope key, which is the Deployment's uid and what a row's menu names when it opens this page), the strip of its tabs and the menu of its header, with the same facts. */
export function deploymentPlacement(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
) {
  const facts = deploymentFacts(object, capabilities);
  return facts === undefined
    ? undefined
    : {
        extensionScopeKey: object.uid,
        tabOutlet: tabOutlet(deploymentTabs, facts),
        headerMenuOutlet: menuOutlet(deploymentActions, facts),
      };
}

/** What names a cluster-scoped object: its name and uid. */
function clusterIdentityOf(object: LocatedObject) {
  const name = text(stringIn(object.metadata, 'name'));
  const uid = text(object.uid);
  return name === undefined || uid === undefined ? undefined : { name, uid };
}

/** The facts of a namespaced object that only says which it is (`namespacedObjectFacts`). */
export function namespacedFacts(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const identity = identityOf(object);
  return identity === undefined
    ? undefined
    : { ...identity, ...objectFacts(object, capabilities), ...labelFacts(ownLabels(object.metadata)) };
}

/** The facts of a cluster-scoped object that only says which it is (`clusterObjectFacts`). */
export function clusterScopedFacts(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const identity = clusterIdentityOf(object);
  return identity === undefined
    ? undefined
    : { ...identity, ...objectFacts(object, capabilities), ...labelFacts(ownLabels(object.metadata)) };
}

type DetailOutlet = NonNullable<DetailView['tabOutlet']>;

/** What a detail page places for its contributors: its place on the object, the strip of its tabs, the menu of its header and the cards of its Overview. */
export type ObjectPlacement = Pick<DetailView, 'extensionScopeKey' | 'tabOutlet' | 'headerMenuOutlet'> & {
  readonly overviewOutlets?: readonly DetailOutlet[];
};

/** The placement of a kind whose pages have tabs and cards for contributors and nothing else. */
function placed<Facts>(
  factsOf: (object: LocatedObject, capabilities: readonly string[] | undefined) => Facts | undefined,
  tabs: (facts: Facts) => DetailOutlet,
  cards: (facts: Facts) => DetailOutlet,
) {
  return (object: LocatedObject, capabilities: readonly string[] | undefined): ObjectPlacement | undefined => {
    const facts = factsOf(object, capabilities);
    return facts === undefined
      ? undefined
      : { extensionScopeKey: object.uid, tabOutlet: tabs(facts), overviewOutlets: [cards(facts)] };
  };
}

export const ingressPlacement = placed(
  namespacedFacts,
  (facts) => tabOutlet(ingressTabs, facts),
  (facts) => outlet(ingressOverview, facts),
);
export const serviceAccountPlacement = placed(
  namespacedFacts,
  (facts) => tabOutlet(serviceAccountTabs, facts),
  (facts) => outlet(serviceAccountOverview, facts),
);
export const nodePlacement = placed(
  clusterScopedFacts,
  (facts) => tabOutlet(nodeTabs, facts),
  (facts) => outlet(nodeOverview, facts),
);
export const persistentVolumePlacement = placed(
  clusterScopedFacts,
  (facts) => tabOutlet(persistentVolumeTabs, facts),
  (facts) => outlet(persistentVolumeOverview, facts),
);

/** What the page of a located Service places: its place on the object, the strip of its tabs, the menu of its header with the same facts, and the cards of its Overview, which only say which Service it is. */
export function servicePlacement(object: LocatedObject, capabilities: readonly string[] | undefined): ObjectPlacement | undefined {
  const facts = serviceFacts(object, capabilities);
  const plain = namespacedFacts(object, capabilities);
  return facts === undefined || plain === undefined
    ? undefined
    : {
        extensionScopeKey: object.uid,
        tabOutlet: tabOutlet(serviceTabs, facts),
        headerMenuOutlet: menuOutlet(serviceActions, facts),
        overviewOutlets: [outlet(serviceOverview, plain)],
      };
}
