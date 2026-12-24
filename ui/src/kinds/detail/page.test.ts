import { describe, expect, it } from 'vitest';

import { podSpecOf } from '../../podspec/object';
import type { TemplateSubject } from '../../podspec/subject';
import { configMapData } from '../data/entries';
import type { KindDetail } from '../definition';

import type { KindOverview } from './overview';
import { detailPage } from './page';
import type { DetailedKind } from './useKindDetailPage';

// The page of one object as the plugin contributes it (`contributionV1.pages`): what the host draws of it before it has read anything (the kind and its tile, how a route names the object, the list it is
// read from, the tabs) and its one data hook, from a kind's definition.

const EMPTY: KindOverview = { state: undefined, createdAt: undefined, details: [], conditions: [], labels: [], annotations: [] };
const TEMPLATE: TemplateSubject = { mode: 'template', spec: podSpecOf({}), labels: {}, annotations: {}, namespace: undefined, addressKey: undefined, selector: undefined };

const kindOf = (kind: string, page: string, identity: KindDetail['identity']): DetailedKind => ({
  kind,
  type: `k8s:apps/${page}s`,
  nouns: { one: kind, other: `${kind}s` },
  tile: { icon: 'rocket', tone: 'blue' },
  page: `${page}s`,
  detail: { page, identity, overview: () => EMPTY },
}) as DetailedKind;

const withTemplate = (kind: DetailedKind): DetailedKind => ({ ...kind, detail: { ...kind.detail, podTemplate: () => TEMPLATE } }) as DetailedKind;

const withData = (kind: DetailedKind): DetailedKind => ({ ...kind, detail: { ...kind.detail, data: { noun: 'ConfigMap', covered: false, dataOf: configMapData } } }) as DetailedKind;

const resolve = () => undefined;

describe('detailPage', () => {
  it('is a detail page whose definition names the kind, its tile (with the key of its type\'s visual, as the backend sends it), the list it is read from and one tab, the Overview', () => {
    const page = detailPage(kindOf('Deployment', 'deployment', ['namespace', 'name']), resolve);
    expect(page.kind).toBe('detail');
    expect(page.definition).toEqual({
      kind: 'Deployment',
      tile: { icon: 'rocket', tone: 'blue', type: 'type:kubernetes/k8s:apps/deployments' },
      identity: { name: 'name', facets: ['namespace'] },
      list: { page: 'deployments', label: 'Deployments' },
      tabs: [{ id: 'overview', label: 'Overview' }, { id: 'events', label: 'Events' }, { id: 'editor', label: 'Editor', icon: 'code' }],
    });
  });

  it('names an object that lives in no namespace by its name alone: no facet qualifies it', () => {
    const { definition } = detailPage(kindOf('Node', 'node', ['name']), resolve);
    expect(definition.identity).toEqual({ name: 'name' });
    expect(definition.identity).not.toHaveProperty('facets');
  });

  it('is named by exactly the parameters the kind\'s identity gives: a link carries those and no other', () => {
    for (const identity of [['namespace', 'name'], ['name']] as const) {
      const { definition } = detailPage(kindOf('X', 'x', identity), resolve);
      expect([definition.identity.name, ...(definition.identity.facets ?? [])].sort()).toEqual([...identity].sort());
    }
  });

  it('has its one data hook', () => {
    expect(detailPage(kindOf('Deployment', 'deployment', ['namespace', 'name']), resolve).usePage).toBeTypeOf('function');
  });

  it('has the Editor tab on every page, after the Containers tab for a kind that reads a Pod template', () => {
    const deployment = kindOf('Deployment', 'deployment', ['namespace', 'name']);
    const ids = (kind: DetailedKind) => detailPage(kind, resolve).definition.tabs.map((tab) => [tab.id, tab.label]);
    expect(ids(withTemplate(deployment))).toEqual([['overview', 'Overview'], ['containers', 'Containers'], ['events', 'Events'], ['editor', 'Editor']]);
    expect(ids(deployment)).toEqual([['overview', 'Overview'], ['events', 'Events'], ['editor', 'Editor']]);
  });

  it('has the Data tab before the Editor for a kind that holds data, also for one whose record holds no value', () => {
    const map = kindOf('ConfigMap', 'configmap', ['namespace', 'name']);
    const ids = (kind: DetailedKind) => detailPage(kind, resolve).definition.tabs.map((tab) => tab.id);
    expect(ids(withData(map))).toEqual(['overview', 'events', 'data', 'editor']);
    const covered = withData(map);
    expect(ids({ ...covered, detail: { ...covered.detail, data: { noun: 'Secret', covered: true, dataOf: configMapData } } })).toEqual(['overview', 'events', 'data', 'editor']);
  });
});
