import {
  deploymentActions,
  deploymentTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet, tabOutlet, type PointContext } from '@omniviewdev/runtime/ui/extensions/v1';
import { extensionRootOf } from '@omniviewdev/runtime/ui/v1';

import { count, defined, list, timestamp } from './facts';
import { managedBy, type LocatedObject } from './object';

// What the plugin publishes of a Deployment and of a Service to the contributors of their points (`ui/extension-points/index.ts` says what each fact means and what the stability promise is): the tabs of the object's own page, the menu of
// its header and the menu of its row in its list. A menu publishes exactly the facts the object's tabs publish (a Deployment's `kind`, `managedBy` and `replicas`; a Service's tabs publish none) and two more, `createdAt` and `clusterCapabilities`,
// each ABSENT when it is not known (`facts.ts`). The object's name, namespace and uid are never facts (the host says which object a command was chosen for), nor is a selector, a label value but the manager's, an annotation, the spec or the status.

/** The facts of the Deployment tabs, which the Deployment menu publishes too. */
export type DeploymentFacts = PointContext<typeof deploymentTabs>;

/** The facts of the Deployment menu. */
export type DeploymentMenuFacts = PointContext<typeof deploymentActions>;

/** The facts of the Service menu. */
export type ServiceMenuFacts = PointContext<typeof serviceActions>;

/** The facts the Deployment's tabs publish: `kind` comes from the verified resource, `managedBy` is the Deployment's own label (never a template's) and `replicas` is `spec.replicas`, the desired count. */
export function deploymentFacts({ kind, metadata, record }: LocatedObject): DeploymentFacts {
  const manager = managedBy(metadata);
  const body = record.record.body;
  const spec = body.kind === 'map' ? body.value.spec : undefined;
  const replicas = spec?.kind === 'map' ? spec.value.replicas : undefined;
  return {
    kind,
    ...(manager === undefined ? {} : { managedBy: manager }),
    ...defined({
      replicas:
        replicas?.kind === 'int64' || replicas?.kind === 'uint64'
          ? count(Number(replicas.value))
          : undefined,
    }),
  };
}

/** The two facts that a Deployment's and a Service's menu have besides what their tabs publish: the object's own creation time and what its cluster serves (`capabilities`, when that is known: `capabilities.ts`). */
function objectFacts({ metadata }: LocatedObject, capabilities: readonly string[] | undefined) {
  const created = metadata.creationTimestamp;
  return defined({
    createdAt: timestamp(created?.kind === 'string' ? created.value : undefined),
    clusterCapabilities: list(capabilities),
  });
}

/** The menu of a located Deployment: the point and the facts of ITS Deployment. A row of the list and the header of the Deployment's page each say it. */
export function deploymentMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  return menuOutlet(deploymentActions, {
    ...deploymentFacts(object),
    ...objectFacts(object, capabilities),
  } satisfies DeploymentMenuFacts);
}

/** The menu of a located Service: the point and the two facts it has. A row of the list and the header of the Service's page each say it. */
export function serviceMenu(object: LocatedObject, capabilities: readonly string[] | undefined) {
  return menuOutlet(serviceActions, objectFacts(object, capabilities) satisfies ServiceMenuFacts);
}

/** What the page of a located Deployment places: its place on the object (the scope key, which is the Deployment's uid and what a row's menu names when it opens this page), the strip of its tabs and the menu of its header. */
export function deploymentPlacement(
  object: LocatedObject,
  capabilities: readonly string[] | undefined,
) {
  return {
    extensionScopeKey: object.uid,
    tabOutlet: tabOutlet(deploymentTabs, deploymentFacts(object)),
    headerMenuOutlet: deploymentMenu(object, capabilities),
  };
}

/** What the page of a located Service places: its place on the object, the strip of its tabs (which publish no fact, and read through the host's witness of the record when it has one) and the menu of its header. */
export function servicePlacement(object: LocatedObject, capabilities: readonly string[] | undefined) {
  const root = extensionRootOf?.(object.record);
  return {
    extensionScopeKey: object.uid,
    tabOutlet: tabOutlet(serviceTabs, {}),
    headerMenuOutlet: serviceMenu(object, capabilities),
    ...(root === undefined ? {} : { extensionRoot: root }),
  };
}
