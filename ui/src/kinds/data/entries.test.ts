import { describe, expect, it } from 'vitest';

import { hostRecord } from '../testing';

import { base64Of } from './bytes';
import { bytesContent, textContent } from './content';
import { configMapData, secretData, storedContent } from './entries';

const configMap = (object: unknown) => hostRecord(object, 'cm', 'k8s:/configmaps');
const secret = (object: unknown) => hostRecord(object, 's', 'k8s:/secrets');

describe('a ConfigMap\'s data', () => {
  it('has every key of data and of binaryData, in the order of the keys, with its size and its value', () => {
    const data = configMapData(configMap({
      metadata: { name: 'app', namespace: 'shop', resourceVersion: '41', uid: 'u1' },
      data: { 'b.yaml': 'a: 1\n', a: 'héllo' },
      binaryData: { blob: base64Of(Uint8Array.of(0xff, 0x00, 0x01)) },
      immutable: true,
    }));
    expect(data).toMatchObject({ version: '41', immutable: true, type: undefined });
    expect(data?.entries.map(({ key, field, size }) => [key, field, size])).toEqual([['a', 'data', 6], ['b.yaml', 'data', 5], ['blob', 'binaryData', 3]]);
    expect(data?.entries.map((entry) => entry.stored)).toEqual([
      { kind: 'text', text: 'héllo' },
      { kind: 'text', text: 'a: 1\n' },
      { kind: 'base64', base64: '/wAB' },
    ]);
  });

  it('has no key when the API omits an empty map, and says the object may change unless it says it may not', () => {
    expect(configMapData(configMap({ metadata: { name: 'empty', resourceVersion: '1' } }))).toEqual({ entries: [], version: '1', immutable: false, type: undefined });
    expect(configMapData(configMap({ immutable: false }))?.immutable).toBe(false);
  });

  it('leaves out what is not text under a key, and has no data for a body that is not an object', () => {
    const data = configMapData(configMap({ data: { ok: 'yes', bad: 3, worse: { a: 1 } }, binaryData: { bad: 4 } }));
    expect(data?.entries.map((entry) => entry.key)).toEqual(['ok']);
    expect(configMapData({ ...configMap({}), record: { ...configMap({}).record, body: { kind: 'string', value: 'x' } } })).toBeUndefined();
  });

  it('reads the value a record holds, as the text it is or the bytes it stands for', () => {
    expect(storedContent({ kind: 'text', text: 'x' })).toEqual(textContent('x'));
    expect(storedContent({ kind: 'base64', base64: '/wAB' })).toEqual(bytesContent(Uint8Array.of(0xff, 0x00, 0x01)));
    expect(storedContent({ kind: 'base64', base64: 'not base64' })).toBeUndefined();
    expect(storedContent({ kind: 'covered' })).toBeUndefined();
  });
});

describe('a Secret\'s data', () => {
  it('has each key with its size and no value at all', () => {
    const data = secretData(secret({
      metadata: { name: 'creds', namespace: 'shop', resourceVersion: '9' },
      type: 'kubernetes.io/tls',
      // what the plugin's backend sends: the size of each key. The extra members stand for what a backend must never send.
      data: { 'tls.key': { size: 1704, value: 'LEAK-1' }, 'tls.crt': { size: 1139, value: 'LEAK-2', stringData: 'LEAK-3' } },
      stringData: { shadow: { size: 3 } },
    }));
    expect(data).toMatchObject({ version: '9', immutable: false, type: 'kubernetes.io/tls' });
    expect(data?.entries).toEqual([
      { key: 'tls.crt', field: 'data', size: 1139, stored: { kind: 'covered' } },
      { key: 'tls.key', field: 'data', size: 1704, stored: { kind: 'covered' } },
    ]);
    expect(JSON.stringify(data)).not.toContain('LEAK');
  });

  it('says whether it is immutable, and has no key without data', () => {
    expect(secretData(secret({ type: 'Opaque', immutable: true }))).toEqual({ entries: [], version: undefined, immutable: true, type: 'Opaque' });
  });

  it('measures a key that has no size as empty, and never reads its value as bytes', () => {
    const data = secretData(secret({ data: { odd: {}, bare: 'AAAA' } }));
    expect(data?.entries.map((entry) => [entry.key, entry.size])).toEqual([['bare', 0], ['odd', 0]]);
    expect(JSON.stringify(data)).not.toContain('AAAA');
  });
});
