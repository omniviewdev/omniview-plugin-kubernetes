import { type TileVisual, type VisualSource } from '@omniviewdev/kit';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ObjectFacts, ReferencedObjects } from '../env';
import { labConfigMapData, labSecretSizes } from '../testing';

import { answerObjects, choose, layOutTables, matrixOf, renderTab, section, templateOf, within } from './testing';

// What an object looks like is the window's to say, as what a container looks like is: a ConfigMap or a Secret the tab read has an address, and the store resolves its visual (a rule a pack has, a glyph a person set for this one) under the key of it. Every chip and link of
// the tab that stands for such an object asks the store, so what a person set for a ConfigMap is what the Environment, the Mounts and the Configuration matrix draw, over the glyph of its type.
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

afterEach(cleanup);

const SPEC = {
  containers: [
    {
      name: 'grafana',
      image: 'docker.io/grafana/grafana:13.3.0',
      envFrom: [{ configMapRef: { name: 'app-config' } }],
      env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }],
      volumeMounts: [
        { name: 'config', mountPath: '/etc/app' },
        { name: 'tls', mountPath: '/etc/tls' },
      ],
    },
  ],
  volumes: [
    { name: 'config', configMap: { name: 'app-config' } },
    { name: 'tls', secret: { secretName: 'api-tls' } },
  ],
};

const SET_BY_A_PERSON: Readonly<Record<string, TileVisual>> = {
  'res:address:app-config': { icon: 'bell', mode: 'mask' },
  'res:address:app-db': { icon: 'rocket', mode: 'mask' },
  'res:address:api-tls': { icon: 'star', mode: 'mask' },
};

const storeOf = (held: Readonly<Record<string, TileVisual>>): VisualSource => ({ get: (key) => held[key], subscribe: () => () => undefined });

const factsOf = (name: string): ObjectFacts => ({ source: undefined, version: '7', written: { all: undefined, keys: new Map() }, addressKey: `address:${name}` });

const objects: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config'].map((name) => [name, labConfigMapData(name)] as const)), facts: new Map([['app-config', factsOf('app-config')]]) },
  secrets: { state: 'ready', objects: new Map(['api-tls', 'app-db'].map((name) => [name, labSecretSizes(name)] as const)), facts: new Map(['api-tls', 'app-db'].map((name) => [name, factsOf(name)] as const)) },
};

beforeEach(() => {
  answerObjects(objects);
});

/** The registry name of the glyph a chip or a name wears, looked for by the words it is named with. */
const glyphIn = (root: HTMLElement, name: string | RegExp): string | null | undefined => {
  const named = within(root).getAllByText(name)[0]?.closest('[data-ov-part="resource-chip"]') ?? undefined;
  return named?.querySelector('svg')?.getAttribute('data-ov-glyph');
};

describe('the glyph of an object the tab read', () => {
  it('is the visual the store holds for it on the chip of an Environment variable that reads it', () => {
    renderTab(templateOf(SPEC, {}, {}, 'address:deploy'), { visuals: storeOf(SET_BY_A_PERSON) });
    choose(/: grafana/);
    const environment = section('Environment');
    expect(glyphIn(environment, 'app-config')).toBe('bell');
    expect(glyphIn(environment, 'app-db')).toBe('rocket');
  });

  it('is the visual the store holds for it on the Source chip of a mount', () => {
    renderTab(templateOf(SPEC, {}, {}, 'address:deploy'), { visuals: storeOf(SET_BY_A_PERSON) });
    choose(/: grafana/);
    const mounts = section('Mounts');
    expect(glyphIn(mounts, 'app-config')).toBe('bell');
    expect(glyphIn(mounts, 'api-tls')).toBe('star');
  });

  it('is the visual the store holds for it in the name of a row of the Configuration matrix', () => {
    renderTab(templateOf(SPEC, {}, {}, 'address:deploy'), { visuals: storeOf(SET_BY_A_PERSON) });
    choose(/^Template/);
    const configuration = within(matrixOf('Objects read by each container'));
    expect(configuration.getByRole('rowheader', { name: 'app-config' }).querySelector('svg')?.getAttribute('data-ov-glyph')).toBe('bell');
    expect(configuration.getByRole('rowheader', { name: 'app-db' }).querySelector('svg')?.getAttribute('data-ov-glyph')).toBe('rocket');
  });

  it('is the type\'s glyph, not another object\'s, for an object the store holds no visual for', () => {
    renderTab(templateOf(SPEC, {}, {}, 'address:deploy'), { visuals: storeOf({ 'res:address:app-config': SET_BY_A_PERSON['res:address:app-config'] as TileVisual }) });
    choose(/: grafana/);
    const mounts = section('Mounts');
    expect(glyphIn(mounts, 'app-config')).toBe('bell');
    expect(glyphIn(mounts, 'api-tls')).not.toBe('bell');
  });
});

