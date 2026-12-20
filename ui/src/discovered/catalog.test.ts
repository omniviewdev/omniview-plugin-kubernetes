import type { ResourceType } from '@omniviewdev/runtime/ui/v2';
import { expect, it } from 'vitest';

import { contributionV1 } from '../entry';

import { discoveredGroup } from './catalog';

function type(type: string, displayName: string, listed = true): ResourceType {
  return {
    type, displayName, identityDimensions: [], queryDimensions: [{ name: 'name', allowEmpty: false }],
    representations: [], capabilities: [{ operation: listed ? 'enumerate' : 'get', scope: [] }],
  };
}

it('routes two discovered kinds with the same name to their distinct admitted catalog types', () => {
  const items = discoveredGroup([
    type('k8s:apps/deployments', 'Deployment'),
    type('k8s:monitoring.coreos.com/prometheuses', 'Prometheus'),
    type('k8s:custom.example/prometheusresources', 'Prometheus'),
    type('k8s:monitoring.coreos.com/alertmanagers', 'Alertmanager'),
    type('k8s:custom.example/other', 'Other', false),
  ])?.children;
  expect(items?.map(({ label, children }) => [label, children?.map(item => [item.label, item.params?.type])])).toEqual([
    ['custom.example', [['Prometheus', 'k8s:custom.example/prometheusresources']]],
    ['monitoring.coreos.com', [
      ['Alertmanager', 'k8s:monitoring.coreos.com/alertmanagers'],
      ['Prometheus', 'k8s:monitoring.coreos.com/prometheuses'],
    ]],
  ]);
});

it('opens a ConfigMap and equally named custom objects by exact type and namespace', () => {
  const read = contributionV1.palette.resourceTarget;
  const address = { provider: 'kubernetes', id: 'settings' };
  const scope = [{ dimension: 'namespace', value: 'checkout' }];
  expect(read({ ...address, type: 'k8s:/configmaps', scope })).toEqual({
    page: 'configmap', params: { namespace: 'checkout', name: 'settings' },
  });

  const namespaced = 'k8s:inventory.example/widgets';
  const cluster = 'k8s:global.example/widgets';
  expect(read({ ...address, type: namespaced, scope })).toEqual({
    page: 'custom-resource', params: { type: namespaced, namespace: 'checkout', name: 'settings' },
  });
  expect(read({ ...address, type: cluster, scope: [] })).toEqual({
    page: 'custom-resource', params: { type: cluster, name: 'settings' },
  });
});

it('does not substitute a route for a foreign provider, unsupported kind, or invalid scope', () => {
  const read = contributionV1.palette.resourceTarget;
  const address = { provider: 'kubernetes', type: 'k8s:/configmaps', id: 'settings', scope: [{ dimension: 'namespace', value: 'checkout' }] };
  expect(read({ ...address, provider: 'other' })).toBeUndefined();
  expect(read({ ...address, type: 'k8s:apps/controllerrevisions' })).toBeUndefined();
  expect(read({ ...address, type: 'k8s:/resourcequotas' })).toBeUndefined();
  expect(read({ ...address, id: '' })).toBeUndefined();
  expect(read({ ...address, scope: [] })).toBeUndefined();
  expect(read({ ...address, type: 'k8s:/namespaces' })).toBeUndefined();
  expect(read({ ...address, scope: [...address.scope, { dimension: 'namespace', value: 'another' }] })).toBeUndefined();
  expect(read({ ...address, type: 'k8s:inventory.example/widgets', scope: [{ dimension: 'zone', value: 'checkout' }] })).toBeUndefined();
});

it('draws each discovered kind as its type is drawn by the packs and the rules: the entry carries the type key, which the sidebar reads over its glyph', () => {
  const items = discoveredGroup([
    type('k8s:custom.example/widgets', 'Widget'),
    type('k8s:monitoring.coreos.com/prometheuses', 'Prometheus'),
  ])?.children;
  expect(items?.flatMap(group => group.children ?? []).map(({ params, visual }) => [params?.type, visual])).toEqual([
    ['k8s:custom.example/widgets', 'type:kubernetes/k8s:custom.example/widgets'],
    ['k8s:monitoring.coreos.com/prometheuses', 'type:kubernetes/k8s:monitoring.coreos.com/prometheuses'],
  ]);
});
