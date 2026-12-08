import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import { rowsOf, summaryText } from '../detail/testing';
import { hostRecord } from '../testing';

import { secretDefinition } from './definition';
import { secretCommands, secretOverview } from './detail';

// The page of a Secret never shows what the Secret holds: not a value, not the name of a key. The oracle is a record whose `data` throws when anything reads it, and values that name themselves.

const SENTINEL = 'sentinel-secret-value-7c1e';
const applied = 'kubectl.kubernetes.io/last-applied-configuration';
const metadata = { name: 'credentials', namespace: 'shop', creationTimestamp: '2026-11-17T20:00:00Z', labels: { app: 'cart' } };
const record = (object: unknown): HostRecord => hostRecord(object, undefined, secretDefinition.type);

/** A map whose values throw when anything reads them: its keys can be counted, and nothing more is done to it. */
const untouchable = (keys: readonly string[]): Value => ({
  kind: 'map',
  value: Object.defineProperties(
    {},
    Object.fromEntries(keys.map((key) => [key, { enumerable: true, get: (): never => { throw new Error(`the value of ${key} was read`); } }])),
  ),
});

function guarded(object: unknown, keys: readonly string[]): HostRecord {
  const base = record(object);
  const body = base.record.body;
  if (body.kind !== 'map') throw new Error('the record of a Secret is a map');
  return { ...base, record: { ...base.record, body: { kind: 'map', value: { ...body.value, data: untouchable(keys) } } } };
}

describe('the page of a Secret', () => {
  const object = {
    metadata: { ...metadata, annotations: { 'example.io/note': 'plain note', 'example.io/api-token': SENTINEL, [applied]: `{"data":{"password":"${SENTINEL}"}}` } },
    type: 'kubernetes.io/tls',
    immutable: true,
    data: { 'tls.crt': SENTINEL, 'tls.key': SENTINEL },
    stringData: { password: SENTINEL },
  };

  it('says the type, that it is immutable, and how many keys it holds, and nothing a key holds or is called', () => {
    const overview = secretOverview(record(object));
    expect(overview.state).toBeUndefined();
    expect(summaryText(overview.summary)).toEqual(['2 keys']);
    expect(rowsOf(overview)).toEqual([['Type', 'kubernetes.io/tls'], ['Immutable', 'Yes']]);
    const json = JSON.stringify(overview);
    expect(json).not.toContain(SENTINEL);
    expect(json).not.toContain('tls.crt');
    expect(json).not.toContain('password');
  });

  it('keeps the value of an annotation that can hold a credential out of the data, and shows the others', () => {
    const { annotations, labels } = secretOverview(record(object));
    expect(annotations.map((tag) => [tag.key, tag.value, tag.protected])).toEqual([
      ['example.io/api-token', undefined, true],
      ['example.io/note', 'plain note', false],
      [applied, undefined, true],
    ]);
    expect(labels.map((tag) => [tag.key, tag.value])).toEqual([['app', 'cart']]);
  });

  it('never reads a value of `data`', () => {
    const overview = secretOverview(guarded(object, ['tls.crt', 'tls.key']));
    expect(summaryText(overview.summary)).toEqual(['2 keys']);
    expect(rowsOf(overview)).toEqual([['Type', 'kubernetes.io/tls'], ['Immutable', 'Yes']]);
  });

  it('says no Immutable row for a Secret that can change, and no keys for one that holds none', () => {
    const overview = secretOverview(record({ metadata, type: 'Opaque' }));
    expect(rowsOf(overview)).toEqual([['Type', 'Opaque']]);
    expect(summaryText(overview.summary)).toEqual(['0 keys']);
  });

  it('reads an object of another shape as an empty Secret, never an error', () => {
    expect(() => secretOverview(record('not an object'))).not.toThrow();
    expect(secretOverview(record(null)).summary).toEqual([]);
  });

  it('is the page `secret`, by namespace and name, with Delete and the menu', () => {
    expect(secretDefinition.detail).toMatchObject({ page: 'secret', identity: ['namespace', 'name'], overview: secretOverview, commands: secretCommands });
    expect(secretCommands()).toEqual({ danger: { id: 'delete', label: 'Delete' }, menu: [{ id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }] });
  });
});
