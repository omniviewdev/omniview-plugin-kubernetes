import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { secretDefinition } from './definition';
import { secretOverview } from './detail';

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
    expect(rowsOf(overview)).toEqual([['Type', 'kubernetes.io/tls'], ['Keys', '2'], ['Immutable', 'Yes']]);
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
    expect(rowsOf(overview)).toEqual([['Type', 'kubernetes.io/tls'], ['Keys', '2'], ['Immutable', 'Yes']]);
  });

  it('says no Immutable row for a Secret that can change, and no keys for one that holds none', () => {
    const overview = secretOverview(record({ metadata, type: 'Opaque' }));
    expect(rowsOf(overview)).toEqual([['Type', 'Opaque'], ['Keys', '0']]);
  });

  it('says which service account a token Secret is the token of, as a link to it, and says nothing for a Secret of another type that carries the annotation', () => {
    const annotations = { 'kubernetes.io/service-account.name': 'builder' };
    const token = secretOverview(record({ metadata: { ...metadata, annotations }, type: 'kubernetes.io/service-account-token' }));
    expect(rowsOf(token)).toEqual([['Type', 'kubernetes.io/service-account-token'], ['Keys', '0'], ['Service account', 'builder']]);
    expect(token.details.find((fact) => fact.id === 'account')?.value).toEqual({ kind: 'ref', ref: { kind: 'ServiceAccount', name: 'builder', namespace: 'shop' }, text: 'builder' });
    expect(rowsOf(secretOverview(record({ metadata: { ...metadata, annotations }, type: 'Opaque' }))).map(([label]) => label)).toEqual(['Type', 'Keys']);
  });

  it('says who made it and keeps it, as any page does, and never reads a value to say it', () => {
    const made = {
      metadata: { ...metadata, labels: { 'app.kubernetes.io/managed-by': 'Helm' }, annotations: { 'meta.helm.sh/release-name': 'shop' }, ownerReferences: [{ kind: 'Certificate', name: 'shop-tls', controller: true }] },
      type: 'kubernetes.io/tls',
      data: { 'tls.crt': SENTINEL },
    };
    expect(rowsOf(secretOverview(guarded(made, ['tls.crt']))).slice(2)).toEqual([['Managed by', 'Helm'], ['Helm release', 'shop'], ['Owner', 'Certificate shop-tls']]);
  });

  it('says which release a Secret of Helm\'s keeps, from its labels: the name, the revision, the status and when it was last written', () => {
    const release = { metadata: { ...metadata, name: 'sh.helm.release.v1.shop.v3', labels: { owner: 'helm', name: 'shop', version: '3', status: 'deployed', modifiedAt: '1767225600' } }, type: 'helm.sh/release.v1', data: { release: SENTINEL } };
    const overview = secretOverview(guarded(release, ['release']));
    const section = overview.sections?.find((candidate) => candidate.id === 'helm');
    expect(section).toMatchObject({ kind: 'card', title: 'Helm release' });
    expect(section?.kind === 'card' ? section.rows.map((fact) => [fact.label, fact.value.kind === 'text' ? fact.value.text : fact.value.kind]) : undefined).toEqual([['Release', 'shop'], ['Revision', '3'], ['Status', 'deployed'], ['Last written', 'moment']]);
    expect(section?.kind === 'card' ? section.rows.find((fact) => fact.id === 'updated')?.value : undefined).toEqual({ kind: 'moment', at: 1767225600000 });
  });

  it('has no release card for a Secret that is not Helm\'s, and no last written time for a label that is not a time', () => {
    expect(secretOverview(record({ metadata: { ...metadata, labels: { name: 'shop' } }, type: 'Opaque' })).sections).toEqual([]);
    const odd = secretOverview(record({ metadata: { ...metadata, labels: { owner: 'helm', name: 'shop', modifiedAt: 'yesterday' } }, type: 'helm.sh/release.v1' }));
    const card = odd.sections?.[0];
    expect(card?.kind === 'card' ? card.rows.map((fact) => fact.id) : undefined).toEqual(['release']);
  });

  it('reads an object of another shape as an empty Secret, never an error', () => {
    expect(() => secretOverview(record('not an object'))).not.toThrow();
  });

  it('is the page `secret`, by namespace and name', () => {
    expect(secretDefinition.detail).toMatchObject({ page: 'secret', identity: ['namespace', 'name'], overview: secretOverview });
  });
});
