import { describe, expect, it } from 'vitest';

import { configMapDefinition } from './configmaps/definition';
import { configMapRow } from './configmaps/row';
import { hostRecord } from './testing';

import { KINDS } from './index';

// The filter catalogs of every kind: what a person finds and sees pinned before choosing anything, and the words they can type to find a field.

const catalogs = KINDS.map((kind) => [kind.kind, kind.list.filters, kind.columns] as const);

describe.each(catalogs)('%s filter catalog', (_kind, catalog, columns) => {
  it('pins existing fields only, never Labels or Annotations by default', () => {
    const ids = catalog.fields.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of catalog.pinned ?? []) expect(ids).toContain(id);
    expect(catalog.pinned ?? []).not.toContain('labels');
    expect(catalog.pinned ?? []).not.toContain('annotations');
    expect(catalog.pinned?.length ?? 0).toBeLessThanOrEqual(2);
  });

  it('names its state field Status when the table has a Status column, and keeps the stable id', () => {
    const state = catalog.fields.find(({ id }) => id === 'state');
    if (state === undefined) return;
    expect(state.label).toBe(columns.find(({ id }) => id === 'status')?.label);
    expect(state.aliases).toContain('State');
    expect(catalog.pinned).toContain('state');
  });

  it('keeps every search word distinct from another field\'s label and from the other words', () => {
    const seen = new Map<string, string>();
    for (const field of catalog.fields) seen.set(field.label.toLowerCase(), field.id);
    for (const field of catalog.fields) {
      for (const alias of field.aliases ?? []) {
        const word = alias.toLowerCase();
        expect(seen.get(word) ?? field.id, `${field.id}: ${alias}`).toBe(field.id);
        seen.set(word, field.id);
      }
    }
  });
});

describe('the ConfigMap Data key field', () => {
  const field = configMapDefinition.list.filters.fields.find(({ id }) => id === 'data');
  if (field?.kind !== 'keyed') throw new Error('Expected a keyed Data key field');
  const configMap = (extra: Record<string, unknown>, omitted?: string[]) => {
    const host = hostRecord({ metadata: { name: 'settings' }, ...extra }, 'row:1', configMapDefinition.type);
    return configMapRow(omitted === undefined ? host : { ...host, record: { ...host.record, coverage: { kind: 'partial', paths: omitted } } });
  };

  it('lists keys for presence only and never reads a value', () => {
    const target = configMap({ data: { 'app.properties': 'secret=1', 'bad key': 'x' }, binaryData: { blob: 'AAA=' } });
    expect(Array.from(field.keys(target)?.names ?? [])).toContain('app.properties');
    expect(field.keyMode('app.properties')).toBe('presence');
    expect(field.keyMode('bad key')).toBe('hidden');
    expect(field.read(target, 'app.properties')).toBe(true);
    expect(field.read(target, 'missing')).toBeUndefined();
    expect(field.read(configMap({}), 'app.properties')).toBeUndefined();
  });

  it('is unknown, not absent, when the data is withheld', () => {
    expect(field.read(configMap({ data: { a: '1' } }, ['/data']), 'a')).toBeNull();
    expect(field.read(configMap({ data: { a: '1' } }, ['/data/b']), 'a')).toBe(true);
    expect(field.read(configMap({ data: { a: '1' } }, ['/data/a']), 'a')).toBeNull();
    expect(field.keys(configMap({ data: { a: '1', b: '2' } }, ['/data/b']))?.complete).toBe(false);
  });
});
