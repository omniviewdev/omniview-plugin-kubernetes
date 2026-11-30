import {
  deploymentActions,
  deploymentTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet, tabOutlet, type PointContext } from '@omniviewdev/runtime/ui/extensions/v1';
import { extensionRootOf, type Value } from '@omniviewdev/runtime/ui/v1';

import { count, defined, labelFacts, list, text, timestamp } from './facts';
import type { LocatedObject } from './object';

// What the plugin publishes of a Deployment and of a Service to the contributors of their points (`ui/extension-points/index.ts` says what each fact means and what the stability promise is): the tabs of the object's own page, the menu of
// its header and the menu of its row in its list. The tabs and the menu publish the same facts about the object (its identity, the facts of its own labels, and the kind's own: a Deployment's `kind`, `replicas` and `readyReplicas`, a
// Service's `type` and `clusterIP`), and a menu two more, `createdAt` and `clusterCapabilities`, each ABSENT when it is not known (`facts.ts`). An object that cannot say its name, namespace and uid has no facts at all. Never a fact: an annotation, the
// selector, a port, an external address, a label value but the recommended ones and the manager's, the rest of the spec or the status.

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

/** The facts of the Deployment tabs, which the Deployment menu publishes too. */
export type DeploymentFacts = PointContext<typeof deploymentTabs>;

/** The facts of the Service tabs, which the Service menu publishes too. */
export type ServiceFacts = PointContext<typeof serviceTabs>;

/** The facts of the Deployment menu. */
export type DeploymentMenuFacts = PointContext<typeof deploymentActions>;

/** The facts of the Service menu. */
export type ServiceMenuFacts = PointContext<typeof serviceActions>;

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

/** The object's own labels (`metadata.labels`): those whose value is text. */
function ownLabels(metadata: ValueMap): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(mapIn(metadata, 'labels') ?? {}).flatMap(([key, value]) =>
      value.kind === 'string' ? [[key, value.value] as const] : [],
    ),
  );
}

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

/** The facts of a located Deployment: `kind` comes from the verified resource, `replicas` is `spec.replicas` (the desired count) and `readyReplicas` is `status.readyReplicas`, each only when the record says it. */
export function deploymentFacts(object: LocatedObject): DeploymentFacts | undefined {
  const identity = identityOf(object);
  if (identity === undefined) {
    return undefined;
  }

  const body = bodyOf(object);
  return {
    ...identity,
    kind: object.kind,
    ...defined({
      replicas: countIn(mapIn(body, 'spec'), 'replicas'),
      readyReplicas: countIn(mapIn(body, 'status'), 'readyReplicas'),
    }),
    ...labelFacts(ownLabels(object.metadata)),
  };
}

/** The facts of a located Service: `type` is `spec.type` and `clusterIP` is `spec.clusterIP` (`None` for a headless Service), each only when the record says it. Never `externalIPs`, `externalName`, the ports, the selector or the load balancer's status. */
export function serviceFacts(object: LocatedObject): ServiceFacts | undefined {
  const identity = identityOf(object);
  if (identity === undefined) {
    return undefined;
  }

  const spec = mapIn(bodyOf(object), 'spec');
  return {
    ...identity,
    ...defined({ type: text(stringIn(spec, 'type')), clusterIP: text(stringIn(spec, 'clusterIP')) }),
    ...labelFacts(ownLabels(object.metadata)),
  };
}

/** The two facts that a Deployment's and a Service's menu have besides what their tabs publish: the object's own creation time and what its cluster serves (`capabilities`, when that is known: `capabilities.ts`). */
function objectFacts({ metadata }: LocatedObject, capabilities: readonly string[] | undefined) {
  return defined({
    createdAt: timestamp(stringIn(metadata, 'creationTimestamp')),
    clusterCapabilities: list(capabilities),
  });
}

/** The menu of a located Deployment: the point and the facts of ITS Deployment. A row of the list and the header of the Deployment's page each say it. */
export function deploymentMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = deploymentFacts(object);
  return facts === undefined
    ? undefined
    : menuOutlet(deploymentActions, {
        ...facts,
        ...objectFacts(object, capabilities),
      } satisfies DeploymentMenuFacts);
}

/** The menu of a located Service: the point and the facts of ITS Service. A row of the list and the header of the Service's page each say it. */
export function serviceMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = serviceFacts(object);
  return facts === undefined
    ? undefined
    : menuOutlet(serviceActions, { ...facts, ...objectFacts(object, capabilities) } satisfies ServiceMenuFacts);
}

/** What the page of a located Deployment places: its place on the object (the scope key, which is the Deployment's uid and what a row's menu names when it opens this page), the strip of its tabs and the menu of its header. */
export function deploymentPlacement(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
) {
  const facts = deploymentFacts(object);
  const menu = deploymentMenu(object, capabilities);
  return facts === undefined || menu === undefined
    ? undefined
    : {
        extensionScopeKey: object.uid,
        tabOutlet: tabOutlet(deploymentTabs, facts),
        headerMenuOutlet: menu,
      };
}

/** What the page of a located Service places: its place on the object, the strip of its tabs (which read through the host's witness of the record when it has one) and the menu of its header. */
export function servicePlacement(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const facts = serviceFacts(object);
  const menu = serviceMenu(object, capabilities);
  if (facts === undefined || menu === undefined) {
    return undefined;
  }

  const root = extensionRootOf?.(object.record);
  return {
    extensionScopeKey: object.uid,
    tabOutlet: tabOutlet(serviceTabs, facts),
    headerMenuOutlet: menu,
    ...(root === undefined ? {} : { extensionRoot: root }),
  };
}
