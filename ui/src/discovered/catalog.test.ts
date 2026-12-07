import type { ResourceType } from '@omniviewdev/runtime/ui/v1';
import { expect, it } from 'vitest';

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
    type('k8s:custom.example/prometheusresources', 'Prometheus'),
    type('k8s:monitoring.coreos.com/prometheuses', 'Prometheus'),
    type('k8s:custom.example/other', 'Other', false),
  ])?.children;
  expect(items?.map(({ label, params }) => [label, params?.type])).toEqual([
    ['Prometheus · custom.example', 'k8s:custom.example/prometheusresources'],
    ['Prometheus · monitoring.coreos.com', 'k8s:monitoring.coreos.com/prometheuses'],
  ]);
});

it('draws each discovered kind as its type is drawn by the packs and the rules: the entry carries the type key, which the sidebar reads over its glyph', () => {
  const items = discoveredGroup([
    type('k8s:custom.example/widgets', 'Widget'),
    type('k8s:monitoring.coreos.com/prometheuses', 'Prometheus'),
  ])?.children;
  expect(items?.map(({ params, visual }) => [params?.type, visual])).toEqual([
    ['k8s:monitoring.coreos.com/prometheuses', 'type:kubernetes/k8s:monitoring.coreos.com/prometheuses'],
    ['k8s:custom.example/widgets', 'type:kubernetes/k8s:custom.example/widgets'],
  ]);
});
