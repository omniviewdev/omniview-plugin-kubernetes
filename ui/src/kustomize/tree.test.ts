import { describe, expect, it } from 'vitest';

import type { Kustomization, Problem, Role } from './facts';
import { nodesOf, placeOf, standingsOf, type Node } from './tree';
import { endOf, namesOf } from './words';

const one = (path: string, role: Role, uses: readonly string[] = [], codes: readonly string[] = [], broken = codes.length > 0): Kustomization =>
  ({ path, role, broken, file: `${path}/kustomization.yaml`, uses: uses.map(to => ({ path: to })), usedBy: [], problems: codes.map((code): Problem => ({ code, file: '', index: 0 })) });
const labels = (nodes: readonly Node[]): unknown[] => nodes.map(({ label, children }) => children ? [label, labels(children)] : label);

describe('the name of a kustomization', () => {
  it('is as much of the end of its path as no other one has', () => {
    const names = namesOf(['.', 'base', 'a/production', 'b/production', 'x/b/staging'], 'shop');
    expect([...names.values()]).toEqual([{ name: 'shop' }, { name: 'base' }, { name: 'a/production' }, { name: 'b/production' }, { name: 'staging', above: 'x/b' }]);
    // The end of one is all of the other.
    expect([...namesOf(['production', 'a/production'], '').values()].map(({ name }) => name)).toEqual(['production', 'a/production']);
  });
  it('is never cut before the path above it is', () => {
    const name = 'a-very-long-name-of-an-overlay-that-fills-it', [group] = nodesOf([one(`some/where/deep/${name}`, 'overlay'), one('examples/springboot/overlays/dev', 'overlay')], new Set([':overlay']), '');
    expect(group.children?.map(({ label, detail }) => [label, detail])).toEqual([[name, undefined], ['dev', '…/springboot/overlays']]);
  });
  it('and a field path lose their front, and a name in brackets stays whole', () => {
    expect(endOf('spec.template.spec.containers[a.b/c].resources.limits.cpu', 40, '.')).toBe('…containers[a.b/c].resources.limits.cpu');
    expect(endOf('spec.replicas', 44, '.')).toBe('spec.replicas');
    expect(endOf('a/b/c/dddd', 8, '/')).toBe('…/c/dddd');
  });
});

describe('the tree', () => {
  const items = [one('prod', 'overlay', ['base', 'tls']), one('eu', 'overlay', ['prod']), one('base', 'base'), one('tls', 'component')];
  it('shows under each what it uses, and makes only what is open', () => {
    expect(labels(nodesOf(items, new Set([':overlay']), ''))).toEqual([['Overlays', [['prod', ['base', 'tls']], ['eu', ['prod']]]], ['Bases', ['base']], ['Components', ['tls']]]);
    expect(labels(nodesOf(items, new Set([':overlay', ':overlay>eu']), ''))[0]).toEqual(['Overlays', [['prod', ['base', 'tls']], ['eu', [['prod', ['base', 'tls']]]]]]);
    expect(placeOf(items[2])).toBe(':base>base');
  });
  it('ends where files use each other in a circle, and stays small where everything uses everything', () => {
    const all = Array.from({ length: 60 }, (_, at) => `k${at}`), many = all.map(path => one(path, 'overlay', all));
    const count = (nodes: readonly Node[]): number => nodes.reduce((sum, { children = [] }) => sum + 1 + count(children), 0);
    expect(count(nodesOf(many, new Set([':overlay', ':overlay>k0', ':overlay>k0>k1']), ''))).toBeLessThan(12_000);
  });
  it('is a list of what fits when a person looks for words', () => {
    expect(labels(nodesOf(items, new Set(), '', 'PRO'))).toEqual([['Overlays', ['prod']]]);
  });
});

it('calls broken only what Kustomize refuses too, wherever below it stands', () => {
  const items = [
    one('fine', 'overlay'), one('remote', 'overlay', [], ['remote']), one('above', 'overlay', ['remote'], [], true), one('typo', 'base', [], ['malformed']),
    one('mixed', 'overlay', ['remote', 'typo'], [], true), one('circle', 'overlay', ['circle'], ['cycle']), one('unsaid', 'overlay', [], [], true),
  ];
  expect(Object.fromEntries(standingsOf(items))).toEqual({ remote: 'unrendered', above: 'unrendered', typo: 'broken', mixed: 'broken', circle: 'broken', unsaid: 'broken' });
});
