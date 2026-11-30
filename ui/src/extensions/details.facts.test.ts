import {
  deploymentActions,
  deploymentTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import { describe, expect, it } from 'vitest';

import { deploymentDefinition } from '../kinds/deployments/definition';
import { serviceDefinition } from '../kinds/services/definition';
import { hostRecord } from '../kinds/testing';

import { deploymentFacts, deploymentMenu, serviceFacts, serviceMenu } from './details';
import { locateObject, MANAGED_BY_LABEL, type LocatedObject } from './object';

// The facts a Deployment's and a Service's points publish are the contract (`ui/extension-points/index.ts`), and this is what holds the builders to it: a whole object, each rule that leaves a fact out, and what is never a fact.

const SECRET = 'hunter2-never-published';
const identity = { name: 'api', namespace: 'shop', uid: 'uid-1' };
const created = '2026-11-30T06:04:12Z';

/** The object the way a page or a row finds it: its record, in its connection, located by name and namespace. */
function located(
  kind: 'Deployment' | 'Service',
  object: Record<string, unknown>,
  incarnation = identity.uid,
): LocatedObject {
  const type = kind === 'Deployment' ? deploymentDefinition.type : serviceDefinition.type;
  const record = hostRecord({ apiVersion: kind === 'Deployment' ? 'apps/v1' : 'v1', kind, ...object }, undefined, type);
  record.route.connection = 'west';
  record.record.reference.incarnation = incarnation;
  const found = locateObject(record, 'west', identity.namespace, identity.name, type, kind);
  if (found === undefined) throw new Error(`${kind} was not located`);
  return found;
}

const labels = {
  'app.kubernetes.io/name': 'api',
  'app.kubernetes.io/instance': 'guestbook',
  'app.kubernetes.io/version': '1.4.2',
  'app.kubernetes.io/component': 'backend',
  'app.kubernetes.io/part-of': 'shop',
  'app.kubernetes.io/managed-by': 'Helm',
  [MANAGED_BY_LABEL]: 'operator',
  team: SECRET,
};
const labelFacts = {
  labelKeys: Object.keys(labels).sort(),
  appName: 'api',
  appInstance: 'guestbook',
  appVersion: '1.4.2',
  appComponent: 'backend',
  appPartOf: 'shop',
  appManagedBy: 'Helm',
  managedBy: 'operator',
};

const wholeDeployment = {
  metadata: { ...identity, creationTimestamp: created, labels, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': SECRET } },
  spec: {
    replicas: 3,
    selector: { matchLabels: { app: SECRET } },
    template: {
      metadata: { labels: { [MANAGED_BY_LABEL]: 'template-only', 'app.kubernetes.io/name': 'template-name' } },
      spec: { containers: [{ name: SECRET, image: SECRET, env: [{ name: 'TOKEN', value: SECRET }] }] },
    },
  },
  status: { observedGeneration: 4, replicas: 3, readyReplicas: 2 },
};

const wholeService = {
  metadata: { ...identity, creationTimestamp: created, labels, annotations: { note: SECRET } },
  spec: {
    type: 'LoadBalancer',
    clusterIP: '10.96.0.12',
    clusterIPs: ['10.96.0.12', 'fd00::12'],
    externalIPs: ['203.0.113.9'],
    externalName: 'db.example.com',
    selector: { app: SECRET },
    ports: [{ name: 'https', port: 8443, targetPort: SECRET }],
  },
  status: { loadBalancer: { ingress: [{ ip: '198.51.100.7' }] } },
};

const never = ['template-only', 'template-name', 'fd00::12', '203.0.113.9', 'db.example.com', '198.51.100.7', '8443', 'TOKEN', 'last-applied'];

describe('deploymentFacts', () => {
  it('publishes who the Deployment is, when it was created, what its cluster serves, its own replicas and labels, and nothing else of it', () => {
    const facts = deploymentFacts(located('Deployment', wholeDeployment), ['argo']);
    expect(facts).toEqual({
      ...identity,
      createdAt: created,
      clusterCapabilities: ['argo'],
      replicas: 3,
      readyReplicas: 2,
      ...labelFacts,
    });
    // The labels are the Deployment's own, never the Pod template's; no label value but the recommended six and the manager's, no annotation, selector or container, and no `kind` (the point says it).
    for (const word of [SECRET, ...never]) expect(JSON.stringify(facts), word).not.toContain(word);
    expect(facts).not.toHaveProperty('kind');
    // Every fact it makes is one the point declares, and it makes every one that is declared: a fact declared and never made would be a promise not kept.
    expect(Object.keys(facts ?? {}).sort()).toEqual(Object.keys(deploymentTabs.protocol.fields).sort());
  });

  /** The facts of a Deployment with this `status` (and `spec`), as the page or the row finds it. */
  const ready = (status: unknown, spec: unknown = { replicas: 3 }) =>
    deploymentFacts(located('Deployment', { metadata: identity, spec, status }), undefined);

  it('says 0 ready for a Deployment that has reported and whose status leaves the count out, as the API does for a zero: scaled to zero, or none ready, so `readyReplicas equals 0` holds', () => {
    // The controller has reported (the status says its `observedGeneration`) and the API leaves out a count of zero.
    expect(ready({ observedGeneration: 1 }, { replicas: 0 })).toMatchObject({ replicas: 0, readyReplicas: 0 });
    expect(ready({ observedGeneration: 2, replicas: 3, updatedReplicas: 3, unavailableReplicas: 3 })).toMatchObject({ replicas: 3, readyReplicas: 0 });
    // A count the status says is the count.
    expect(ready({ observedGeneration: 2, readyReplicas: 2 })).toMatchObject({ readyReplicas: 2 });
    expect(ready({ readyReplicas: 2 })).toMatchObject({ readyReplicas: 2 });
  });

  it('says nothing of the ready replicas of a Deployment that has not reported: no status yet is not known, which is not 0', () => {
    expect(deploymentFacts(located('Deployment', { metadata: identity, spec: { replicas: 3 } }), undefined)).not.toHaveProperty('readyReplicas');
    for (const status of [{}, { replicas: 3 }, { conditions: [] }]) {
      expect(ready(status), JSON.stringify(status)).not.toHaveProperty('readyReplicas');
    }
  });

  it('never makes a 0 of a wrong value: a count that is not a whole number of at least zero is no fact, and neither is a generation that is not one', () => {
    for (const odd of [-1, 1.5, '2', null]) {
      expect(ready({ observedGeneration: 1, readyReplicas: odd }), String(odd)).not.toHaveProperty('readyReplicas');
    }

    expect(ready({ observedGeneration: -1 })).not.toHaveProperty('readyReplicas');
    expect(ready({ observedGeneration: '1' })).not.toHaveProperty('readyReplicas');
  });

  it('leaves out what the Deployment does not say and makes up nothing: no labels, no spec, zero replicas, odd counts, an empty manager', () => {
    expect(deploymentFacts(located('Deployment', { metadata: identity }), undefined)).toEqual({ ...identity, labelKeys: [] });
    expect(deploymentFacts(located('Deployment', { metadata: identity, spec: { replicas: 0 } }), undefined)).toMatchObject({ replicas: 0 });
    for (const odd of [-1, 1.5, '3', null]) {
      expect(deploymentFacts(located('Deployment', { metadata: identity, spec: { replicas: odd } }), undefined), String(odd)).not.toHaveProperty('replicas');
    }

    // An empty label value is no value, and a key that only looks like a recommended label is only a key.
    const odd = deploymentFacts(located('Deployment', { metadata: { ...identity, labels: { [MANAGED_BY_LABEL]: '', 'app.kubernetes.io/Name': 'x' } } }), undefined);
    expect(odd).not.toHaveProperty('managedBy');
    expect(odd).not.toHaveProperty('appName');
    expect(odd?.labelKeys).toEqual(['app.kubernetes.io/Name', MANAGED_BY_LABEL]);
    // The time and the cluster's names are made up for nobody: a creation time that is not RFC 3339 is none, and capabilities that are not known are not `[]`.
    const bare = deploymentFacts(located('Deployment', { metadata: { ...identity, creationTimestamp: 'yesterday' } }), undefined);
    expect(bare).not.toHaveProperty('createdAt');
    expect(bare).not.toHaveProperty('clusterCapabilities');
    expect(deploymentFacts(located('Deployment', { metadata: identity }), [])).toMatchObject({ clusterCapabilities: [] });
  });

  it('has no facts for an object that cannot say who it is', () => {
    const object = located('Deployment', wholeDeployment);
    expect(deploymentFacts({ ...object, uid: '' }, undefined)).toBeUndefined();
    expect(deploymentMenu({ ...object, uid: '' }, undefined)).toBeUndefined();
  });
});

describe('serviceFacts', () => {
  it('publishes who the Service is, when it was created, what its cluster serves, its type, its primary cluster address and its own labels, and nothing else of it', () => {
    const facts = serviceFacts(located('Service', wholeService), ['argo']);
    expect(facts).toEqual({
      ...identity,
      createdAt: created,
      clusterCapabilities: ['argo'],
      type: 'LoadBalancer',
      clusterIP: '10.96.0.12',
      ...labelFacts,
    });
    // No external address, port, selector or load balancer status, no annotation, and of a dual-stack Service's addresses only the primary one.
    for (const word of [SECRET, ...never]) expect(JSON.stringify(facts), word).not.toContain(word);
    expect(Object.keys(facts ?? {}).sort()).toEqual(Object.keys(serviceTabs.protocol.fields).sort());
  });

  it('leaves out what the Service does not say: no spec, a headless Service, an ExternalName Service, no labels', () => {
    expect(serviceFacts(located('Service', { metadata: identity }), undefined)).toEqual({ ...identity, labelKeys: [] });
    // A headless Service says `None` where kubectl does, which is how a contributor finds one; an ExternalName Service has no cluster address, and an empty one is no address.
    expect(serviceFacts(located('Service', { metadata: identity, spec: { type: 'ClusterIP', clusterIP: 'None' } }), undefined)).toMatchObject({ type: 'ClusterIP', clusterIP: 'None' });
    const external = serviceFacts(located('Service', { metadata: identity, spec: { type: 'ExternalName', externalName: 'db.example.com', clusterIP: '' } }), undefined);
    expect(external).toMatchObject({ type: 'ExternalName' });
    expect(external).not.toHaveProperty('clusterIP');
    expect(JSON.stringify(external)).not.toContain('db.example.com');
  });

  it('has no facts for an object that cannot say who it is', () => {
    const object = located('Service', wholeService);
    expect(serviceFacts({ ...object, uid: '' }, undefined)).toBeUndefined();
    expect(serviceMenu({ ...object, uid: '' }, undefined)).toBeUndefined();
  });
});

describe('the menus', () => {
  it('publish exactly the facts of the tabs: the points declare the same ones, and the builders make the same', () => {
    expect(deploymentActions.protocol.fields).toEqual(deploymentTabs.protocol.fields);
    expect(deploymentActions.protocol.optional).toEqual(deploymentTabs.protocol.optional);
    expect(serviceActions.protocol.fields).toEqual(serviceTabs.protocol.fields);
    expect(serviceActions.protocol.optional).toEqual(serviceTabs.protocol.optional);
    const deployment = located('Deployment', wholeDeployment);
    const service = located('Service', wholeService);
    expect(deploymentMenu(deployment, ['argo'])).toEqual({ point: deploymentActions.id, context: deploymentFacts(deployment, ['argo']) });
    expect(serviceMenu(service, ['argo'])).toEqual({ point: serviceActions.id, context: serviceFacts(service, ['argo']) });
  });
});
