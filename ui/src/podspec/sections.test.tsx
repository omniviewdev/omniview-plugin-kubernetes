import { LinkProvider, type LinkHandler } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { detailTarget } from '../kinds';
import { cronJobOverview } from '../kinds/cronjobs/detail';
import { deploymentOverview } from '../kinds/deployments/detail';
import { detailView } from '../kinds/detail/view';
import { statefulSetOverview } from '../kinds/statefulsets/detail';
import { hostRecord } from '../kinds/testing';

import { podSpecModel } from './model';
import { podSpecOf } from './object';
import { podSpecSections } from './sections';

// The tables a template draws: the same wherever it is drawn, with the columns of a Pod's containers where the platform says something of each and without them where it does not.

const template = {
  serviceAccountName: 'deployer',
  containers: [
    { name: 'app', image: 'registry.example.io/orders/app:1.2.3', ports: [{ containerPort: 8080 }], resources: { requests: { cpu: '100m' }, limits: { cpu: '500m' } }, volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }] },
  ],
  initContainers: [{ name: 'setup', image: 'busybox:1.37.0' }],
  volumes: [{ name: 'config', configMap: { name: 'settings' } }, { name: 'creds', secret: { secretName: 'credentials' } }],
};

const sectionsOf = (status: boolean): readonly DetailSection[] => podSpecSections(podSpecModel(podSpecOf(template), 'checkout'), { resolve: detailTarget, status });
const idsOf = (section: DetailSection | undefined) => (section?.kind === 'table' ? section.columns.map((column: { readonly id: string }) => column.id) : []);

describe('the rows of the tables of a template', () => {
  it('carry the key of the visual of each container, the part of the workload the window\'s store resolves (the logo of its image), once the page has read the workload, as the rows of a Pod do', () => {
    const model = podSpecModel(podSpecOf(template), 'checkout', 'address:deploy');
    expect(model.containers.map((row) => row.visual)).toEqual([resourceVisualKey('address:deploy', ['container', 'app'])]);
    expect(model.initContainers.map((row) => row.visual)).toEqual([resourceVisualKey('address:deploy', ['initContainer', 'setup'])]);
  });

  it('have no key before then: the generic container', () => {
    expect(podSpecModel(podSpecOf(template), 'checkout').containers.map((row) => row.visual)).toEqual([undefined]);
  });

  it('are made with the address of the record the page of a workload reads, by every kind that makes Pods', () => {
    const of = (kind: string, spec: unknown) => ({ apiVersion: 'apps/v1', kind, metadata: { name: 'orders', namespace: 'checkout', labels: {}, annotations: {} }, spec, status: {} });
    const deployment = hostRecord(of('Deployment', { replicas: 1, selector: {}, template: { spec: template } }), 'deployment:orders', 'k8s:apps/deployments');
    expect(deploymentOverview(deployment).template?.containers.map((row) => row.visual)).toEqual([resourceVisualKey(deployment.addressKey, ['container', 'app'])]);
    const set = hostRecord(of('StatefulSet', { replicas: 1, selector: {}, template: { spec: template } }), 'statefulset:orders', 'k8s:apps/statefulsets');
    expect(statefulSetOverview(set).template?.initContainers.map((row) => row.visual)).toEqual([resourceVisualKey(set.addressKey, ['initContainer', 'setup'])]);
    const cron = hostRecord(of('CronJob', { schedule: '0 * * * *', jobTemplate: { spec: { template: { spec: template } } } }), 'cronjob:orders', 'k8s:batch/cronjobs');
    expect(cronJobOverview(cron).template?.containers.map((row) => row.visual)).toEqual([resourceVisualKey(cron.addressKey, ['container', 'app'])]);
  });
});

describe('the sections of a template', () => {
  it('are the containers, the init containers and the volumes, in the order of the design, and none for what the template does not have', () => {
    expect(sectionsOf(false).map((section) => [section.id, section.priority])).toEqual([['containers', 20], ['init-containers', 21], ['volumes', 30]]);
    expect(podSpecSections(podSpecModel(podSpecOf({}), 'checkout'), { resolve: detailTarget, status: false })).toEqual([]);
  });

  it('have the State, Ready and Restarts of a Pod\'s containers only where the platform says something of them', () => {
    const [containers, init] = sectionsOf(true);
    expect(idsOf(containers)).toEqual(['name', 'image', 'ports', 'resources', 'state', 'ready', 'restarts']);
    expect(idsOf(init)).toEqual(['name', 'image', 'state', 'restarts']);
    const [bare, bareInit] = sectionsOf(false);
    expect(idsOf(bare)).toEqual(['name', 'image', 'ports', 'resources']);
    expect(idsOf(bareInit)).toEqual(['name', 'image']);
  });

  it('keep the identity of their columns across renders, so a table is not asked to rebuild them', () => {
    const [a, , volumesA] = sectionsOf(false);
    const [b, , volumesB] = sectionsOf(false);
    expect(a?.kind === 'table' && b?.kind === 'table' && a.columns === b.columns).toBe(true);
    expect(volumesA?.kind === 'table' && volumesB?.kind === 'table' && volumesA.columns === volumesB.columns).toBe(true);
  });

  it('count the volumes and draw a rule above the first row of each, and no column can be sorted, since a sort would scatter the rows of a volume', () => {
    const twice = { containers: [{ name: 'c', volumeMounts: [{ name: 'v', mountPath: '/a' }, { name: 'v', mountPath: '/b' }] }], volumes: [{ name: 'v', emptyDir: {} }] };
    const volumes = podSpecSections(podSpecModel(podSpecOf(twice), 'checkout'), { resolve: detailTarget, status: false }).find((section) => section.id === 'volumes');
    if (volumes?.kind !== 'table') {
      throw new TypeError('no volumes table');
    }

    expect(volumes.count).toBe(1);
    expect(volumes.rows.map((row: unknown) => volumes.groupStart?.(row))).toEqual([true, false]);
    expect(volumes.columns.every((column: { readonly sortKey?: unknown }) => column.sortKey === undefined)).toBe(true);
  });

  it('draw no rule where every volume has one mount: a rule between every pair of rows is a plain table', () => {
    const once = { containers: [{ name: 'c', volumeMounts: [{ name: 'a', mountPath: '/a' }, { name: 'b', mountPath: '/b' }] }], volumes: [{ name: 'a', emptyDir: {} }, { name: 'b', emptyDir: {} }] };
    const volumes = podSpecSections(podSpecModel(podSpecOf(once), 'checkout'), { resolve: detailTarget, status: false }).find((section) => section.id === 'volumes');
    expect(volumes?.kind === 'table' ? volumes.groupStart : 'no table').toBeUndefined();
  });
});

describe('the template of a workload', () => {
  const body = (kind: string, spec: unknown) => ({ apiVersion: 'apps/v1', kind, metadata: { name: 'orders', namespace: 'checkout', labels: {}, annotations: {} }, spec, status: {} });
  const inputs = { kind: 'Deployment', namespace: 'checkout', age: '3d', commands: undefined, resolve: detailTarget };

  it('is drawn on the page of a Deployment as a Pod\'s is, from the template of its spec, with the references that the plugin has a page for as links', () => {
    const record = hostRecord(body('Deployment', { replicas: 1, selector: {}, template: { spec: template } }), 'deployment:orders', 'k8s:apps/deployments');
    const overview = deploymentOverview(record);
    expect(overview.template?.containers.map((row) => row.name)).toEqual(['app']);
    expect(overview.template?.volumes.rows.map((row) => row.volume)).toEqual(['config', 'creds']);
    const view = detailView(overview, inputs);
    const content = view.tabs.overview;
    expect(content?.kind === 'overview' ? content.sections.map((section) => section.id) : []).toEqual(['details', 'containers', 'init-containers', 'volumes']);
  });

  it('is read from the job template of a CronJob, one level down', () => {
    const record = hostRecord(body('CronJob', { schedule: '0 * * * *', jobTemplate: { spec: { template: { spec: template } } } }), 'cronjob:orders', 'k8s:batch/cronjobs');
    expect(cronJobOverview(record).template?.containers.map((row) => row.name)).toEqual(['app']);
  });

  it('has the claim templates of a StatefulSet as volumes that its containers mount by name', () => {
    const claims = [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'fast', resources: { requests: { storage: '20Gi' } } } }];
    const pods = { containers: [{ name: 'db', image: 'postgres:17', volumeMounts: [{ name: 'data', mountPath: '/var/lib/postgresql/data' }] }] };
    const record = hostRecord(body('StatefulSet', { replicas: 1, selector: {}, template: { spec: pods }, volumeClaimTemplates: claims }), 'statefulset:orders', 'k8s:apps/statefulsets');
    const rows = statefulSetOverview(record).template?.volumes.rows;
    expect(rows?.map((row) => [row.volume, row.mark.word, row.mount?.path])).toEqual([['data', 'PVC template', '/var/lib/postgresql/data']]);
  });

  it('lists the claim and not the volume it shadows when a claim template has the name of a volume of the template: the claim is the one that is mounted', () => {
    const pods = { containers: [{ name: 'db', volumeMounts: [{ name: 'data', mountPath: '/var/lib/db' }] }], volumes: [{ name: 'data', emptyDir: {} }, { name: 'scratch', emptyDir: {} }] };
    const claims = [{ metadata: { name: 'data' }, spec: { resources: { requests: { storage: '5Gi' } } } }];
    const record = hostRecord(body('StatefulSet', { replicas: 1, selector: {}, template: { spec: pods }, volumeClaimTemplates: claims }), 'statefulset:orders', 'k8s:apps/statefulsets');
    const rows = statefulSetOverview(record).template?.volumes.rows;
    expect(rows?.map((row) => [row.volume, row.mark.word, row.mount?.path])).toEqual([['scratch', 'EmptyDir', undefined], ['data', 'PVC template', '/var/lib/db']]);
  });
});

describe('the references of the Volumes section', () => {
  const references = {
    serviceAccountName: 'deployer',
    containers: [{ name: 'app', image: 'app:1', volumeMounts: [{ name: 'creds', mountPath: '/creds' }, { name: 'data', mountPath: '/data' }, { name: 'scratch', mountPath: '/scratch' }, { name: 'token', mountPath: '/token' }] }],
    volumes: [
      { name: 'creds', secret: { secretName: 'credentials' } },
      { name: 'data', persistentVolumeClaim: { claimName: 'orders-data' } },
      { name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { storageClassName: 'fast', resources: { requests: { storage: '1Gi' } } } } } },
      { name: 'token', projected: { sources: [{ serviceAccountToken: { path: 'token' } }] } },
    ],
  };
  const handler: LinkHandler = { hrefOf: ({ page, params }) => `#/${page}?${new URLSearchParams(params).toString()}`, onOpen: () => undefined };

  afterEach(cleanup);

  it('are links to the pages of a Secret, a PersistentVolumeClaim, a StorageClass and a ServiceAccount, with the identity the page names the object by', () => {
    const volumes = podSpecSections(podSpecModel(podSpecOf(references), 'checkout'), { resolve: detailTarget, status: false }).find((section) => section.id === 'volumes');
    if (volumes?.kind !== 'table') throw new Error('the template has a Volumes table');
    const source = volumes.columns.find((column) => column.id === 'source');
    if (source === undefined) throw new Error('the Volumes table has a Source column');
    render(
      <LinkProvider handler={handler}>
        {volumes.rows.map((row) => (
          <div key={row.key}>{source.cell(row)}</div>
        ))}
      </LinkProvider>,
    );
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Secret credentials', '#/secret?namespace=checkout&name=credentials'],
      ['PersistentVolumeClaim orders-data', '#/persistentvolumeclaim?namespace=checkout&name=orders-data'],
      ['StorageClass fast', '#/storageclass?name=fast'],
      ['Service account Token', '#/serviceaccount?namespace=checkout&name=deployer'],
    ]);
  });
});
