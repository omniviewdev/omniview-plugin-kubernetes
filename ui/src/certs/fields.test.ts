import { describe, expect, it } from 'vitest';

import { fieldsOf, type Field } from './fields';
import type { Block, Extension } from './model';
import { GOLDENS, inspectionOf } from './testing';

// The Details of a block: every field a certificate has is in the tree, in the order the viewers of a browser lay them out, and a field is text that a person can copy as it is read.

const blocksOf = (name: string): readonly Block[] => inspectionOf(name).sources.flatMap(({ bundle }) => bundle.blocks);
const certificateOf = (name: string, key: string): Extract<Block, { readonly kind: 'certificate' }> => {
  const found = inspectionOf(name).sources.find((source) => source.key === key)?.bundle.blocks.find((block) => block.kind === 'certificate');
  if (found?.kind !== 'certificate') {
    throw new Error('The golden holds no certificate there.');
  }

  return found;
};
const walk = (fields: readonly Field[]): readonly Field[] => fields.flatMap((field) => [field, ...walk(field.children ?? [])]);
const child = (fields: readonly Field[], label: string): Field | undefined => fields.find((field) => field.label === label);

it('lays a certificate out as the viewers of a browser do', () => {
  expect(fieldsOf(certificateOf('tls-pair', 'tls.crt')).map(({ label }) => label)).toEqual([
    'Version',
    'Serial number',
    'Signature algorithm',
    'Issuer',
    'Validity',
    'Subject',
    'Public key',
    'Extensions',
    'Signature value',
    'Fingerprints',
  ]);
});

it('writes bytes as pairs of hex digits and a name by its attributes', () => {
  const fields = fieldsOf(certificateOf('tls-pair', 'tls.crt'));
  expect(child(fields, 'Serial number')?.value).toBe('02');
  expect(child(child(fields, 'Fingerprints')?.children ?? [], 'SHA-256')?.value).toBe('1C:D8:D1:AA:98:62:CD:BB:FA:27:73:81:08:4F:22:01:BD:C8:5D:51:03:E9:9D:1A:3D:9D:F1:30:1D:9F:C0:E4');
  expect(child(child(fields, 'Subject')?.children ?? [], 'Common Name')?.value).toBe('pair.example.com');
});

describe('every extension is a field', () => {
  it.each(GOLDENS)('%s: one group for each extension of each certificate and request', (name) => {
    for (const block of blocksOf(name)) {
      const extensions = block.kind === 'certificate' ? block.certificate.extensions : block.kind === 'request' ? block.request.extensions : undefined;
      if (extensions === undefined) {
        continue;
      }

      const groups = child(fieldsOf(block), block.kind === 'certificate' ? 'Extensions' : 'Requested extensions')?.children ?? [];
      expect(groups).toHaveLength(extensions.length);
      expect(groups.map(({ children }) => children?.[0]?.value)).toEqual(extensions.map(({ oid }) => oid));
    }
  });

  it('an OID the backend does not name keeps its critical flag and its value as bytes', () => {
    const extensions = child(fieldsOf(certificateOf('tls-rsa', 'tls.crt')), 'Extensions')?.children ?? [];
    const unknown = extensions.find(({ label }) => label === '1.2.3.4.5.6.7');
    expect(unknown?.value).toBe('Critical');
    expect(unknown?.children?.map(({ label, value }) => [label, value])).toEqual([
      ['Object ID', '1.2.3.4.5.6.7'],
      ['Critical', 'Yes'],
      ['Value', '0C:1E:61:6E:20:65:78:74:65:6E:73:69:6F:6E:20:6E:6F:62:6F:64:79:20:68:65:72:65:20:6B:6E:6F:77:73'],
    ]);
  });

  it('a certificate with three hundred names lists each of them', () => {
    const block = certificateOf('tls-many-names', 'tls.crt');
    const names = block.certificate.extensions.find(({ kind }) => kind === 'subjectAltName');
    const group = child(child(fieldsOf(block), 'Extensions')?.children ?? [], 'Subject Alternative Name');
    expect(names?.names?.length).toBeGreaterThan(200);
    expect(group?.children?.filter(({ label }) => label === 'DNS name')).toHaveLength(names?.names?.filter(({ type }) => type === 'dns').length ?? -1);
  });

  it('an extension that was cut says how much of its value the field holds, and one that did not parse says why', () => {
    const base = certificateOf('tls-rsa', 'tls.crt');
    const cut: Extension = { oid: '1.9', critical: false, kind: 'unknown', raw: 'AABB', rawSize: 4000 };
    const broken: Extension = { oid: '2.5.29.17', name: 'Subject Alternative Name', critical: false, kind: 'subjectAltName', error: 'The extension could not be read', raw: 'FF' };
    const block: Block = { ...base, certificate: { ...base.certificate, extensions: [cut, broken] } };
    const groups = child(fieldsOf(block), 'Extensions')?.children ?? [];
    expect(groups[0]?.children?.map(({ label }) => label)).toContain('Value (first 2 of 4000 bytes)');
    expect(groups[1]?.children?.map(({ label, value }) => [label, value])).toContainEqual(['Not read', 'The extension could not be read']);
  });
});

describe('a block that is not a certificate', () => {
  it('a private key is what identifies it, and never a byte of it', () => {
    const key = blocksOf('tls-pair').find((block) => block.kind === 'privateKey');
    expect(key).toBeDefined();
    const fields = fieldsOf(key as Block);
    expect(fields.map(({ label }) => label)).toEqual(['Format', 'Passphrase protected', 'Algorithm', 'Size', 'SHA-256 of the public key']);
  });

  it('a request has its subject, key, requested extensions and whether its signature verifies', () => {
    const request = blocksOf('requests-keys').find((block) => block.kind === 'request');
    expect(fieldsOf(request as Block).map(({ label }) => label)).toEqual(expect.arrayContaining(['Subject', 'Public key', 'Signature verifies', 'Fingerprints']));
  });

  it('a public key has its algorithm, size and the digest that ties a private key to it', () => {
    const key = blocksOf('requests-keys').find((block) => block.kind === 'publicKey');
    const labels = walk(fieldsOf(key as Block)).map(({ label }) => label);
    expect(labels).toEqual(expect.arrayContaining(['Algorithm', 'Size', 'SHA-256 of the key']));
  });
});

it('gives every field of a tree a place of its own', () => {
  for (const name of GOLDENS) {
    for (const block of blocksOf(name)) {
      const ids = walk(fieldsOf(block)).map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  }
});
