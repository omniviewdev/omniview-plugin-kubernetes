import { readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { decodeInspection } from './decode';
import { GOLDENS, inspectionOf, wireOf } from './testing';

// What the page makes of what the backend answers. The goldens are the backend's own answers for the objects of its tests, so each of them must be read whole; and an answer in which one part is not what the backend says it is must be refused as a whole,
// never drawn in part.

type Json = Record<string, unknown>;

const clone = (name: string): Json => structuredClone(wireOf(name)) as Json;

/** The certificate block `index` of the key `key` of a golden, to change it in a copy. */
function blockOf(answer: Json, key: string, index: number): Json {
  const sources = answer.sources as Json[];
  const source = sources.find((candidate) => candidate.key === key);
  if (!source) throw new Error(`Missing certificate source: ${key}`);
  return ((source.bundle as Json).blocks as Json[])[index] as Json;
}

it('holds a golden for every file the backend wrote', () => {
  const files = readdirSync(path.join(import.meta.dirname, 'fixtures'))
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.replace(/\.json$/u, ''))
    .sort();
  expect(files).toEqual([...GOLDENS].sort());
});

describe('every golden is read whole', () => {
  it.each(GOLDENS)('%s', (name) => {
    expect(decodeInspection(wireOf(name))).toBeDefined();
  });
});

describe('what a golden says', () => {
  it('a TLS Secret: the certificate chain leaf first, and a private key that belongs to the leaf', () => {
    const answer = inspectionOf('tls-pair');
    expect(answer.type).toBe('kubernetes.io/tls');
    const crt = answer.sources.find(({ key }) => key === 'tls.crt');
    expect(crt?.bundle.chain).toMatchObject({ order: 'leaf-first', path: [0, 1], leaves: [0] });
    const key = answer.sources.find(({ key: name }) => name === 'tls.key')?.bundle.blocks[0];
    expect(key?.kind === 'privateKey' && key.privateKey.matches).toEqual([{ key: 'tls.crt', block: 0 }]);
  });

  it('a pull Secret: its registries and who signs in, with no word of a password or of a token', () => {
    const answer = inspectionOf('pull');
    expect(answer.pullSecret?.registries.map(({ host, username, credential }) => [host, username, credential])).toEqual([
      ['broken.example.com', undefined, 'none'],
      ['empty.example.com', undefined, 'none'],
      ['ghcr.io', 'bob', 'password'],
      ['index.docker.io', 'alice', 'password'],
      ['registry.example.com:5000', undefined, 'token'],
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/password":|auth":|identitytoken|registrytoken/iu);
  });

  it('a service account token: its claims, and an instant that is a whole number of milliseconds', () => {
    const answer = inspectionOf('token-bound');
    expect(answer.token).toMatchObject({ subject: 'system:serviceaccount:shop:api', serviceAccount: 'api', expiresAt: 4102444800000, audience: ['https://kubernetes.default.svc'] });
  });

  it('a key that does not parse: its words, and the blocks that were lost counted', () => {
    const answer = inspectionOf('tls-broken');
    expect(answer.sources.find(({ key }) => key === 'tls.crt')?.bundle).toMatchObject({ blocks: [], skipped: 1 });
  });

  it('an object that holds nothing it reads: no source, no registry, no token', () => {
    expect(inspectionOf('nothing')).toEqual({ resourceVersion: '41', type: 'Opaque', sources: [], omittedKeys: 0, pullSecret: undefined, token: undefined });
  });

  it('every extension of a real certificate is kept', () => {
    const answer = inspectionOf('chain-real');
    const kinds = new Set(answer.sources.flatMap(({ bundle }) => bundle.blocks.flatMap((block) => (block.kind === 'certificate' ? block.certificate.extensions.map(({ kind }) => kind) : []))));
    expect(kinds).toContain('subjectAltName');
    expect(kinds).toContain('signedCertificateTimestamps');
  });

  it('an OID the backend does not name is kept with its critical flag and its value', () => {
    const block = inspectionOf('tls-rsa').sources[0]?.bundle.blocks[0];
    const unknown = block?.kind === 'certificate' ? block.certificate.extensions.find(({ kind }) => kind === 'unknown') : undefined;
    expect(unknown).toMatchObject({ oid: '1.2.3.4.5.6.7', critical: true, raw: '0C1E616E20657874656E73696F6E206E6F626F64792068657265206B6E6F7773', rawSize: 32 });
  });
});

describe('an answer that is not what the backend says is refused whole', () => {
  it.each([
    ['nothing at all', undefined],
    ['a list', []],
    ['no resource version', (() => { const answer = clone('tls-pair'); delete answer.resourceVersion; return answer; })()],
    ['sources that are not a list', { ...clone('tls-pair'), sources: {} }],
  ])('%s', (_, answer) => {
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a block of a kind it does not know', () => {
    const answer = clone('tls-pair');
    blockOf(answer, 'tls.crt', 0).kind = 'bundle';
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a certificate whose validity is not a number', () => {
    const answer = clone('tls-pair');
    ((blockOf(answer, 'tls.crt', 0).certificate as Json).notAfter) = 'later';
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('an instant that is not a whole number, and one past what a number holds', () => {
    const fractional = clone('tls-pair');
    ((blockOf(fractional, 'tls.crt', 0).certificate as Json).notAfter) = 1.5;
    expect(decodeInspection(fractional)).toBeUndefined();
    const huge = clone('tls-pair');
    ((blockOf(huge, 'tls.crt', 0).certificate as Json).notAfter) = '99999999999999999999';
    expect(decodeInspection(huge)).toBeUndefined();
  });

  it('a certificate block without its PEM', () => {
    const answer = clone('tls-pair');
    delete blockOf(answer, 'tls.crt', 0).pem;
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a block whose index is not its place', () => {
    const answer = clone('tls-pair');
    blockOf(answer, 'tls.crt', 1).index = 5;
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a chain that names a block the value does not hold', () => {
    const answer = clone('tls-pair');
    ((((answer.sources as Json[])[0]!.bundle as Json).chain) as Json).path = [0, 7];
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a chain that names a block that is no certificate', () => {
    const answer = clone('mixed');
    const bundle = (answer.sources as Json[])[0]!.bundle as Json;
    // Block 2 of the value is a private key.
    (bundle.chain as Json).leaves = [2];
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a problem of the chain that names a block the value does not hold', () => {
    const answer = clone('chain-problems');
    const bundle = (answer.sources as Json[])[0]!.bundle as Json;
    (bundle.chain as Json).problems = [{ code: 'outOfOrder', blocks: [9] }];
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a private key that belongs to a block that is not there', () => {
    const answer = clone('tls-pair');
    const key = (blockOf(answer, 'tls.key', 0).privateKey as Json);
    key.matches = [{ key: 'tls.crt', block: 9 }];
    expect(decodeInspection(answer)).toBeUndefined();
    key.matches = [{ key: 'other.crt', block: 0 }];
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('an extension of a kind it does not know, and one whose members are not what its kind says', () => {
    const answer = clone('tls-pair');
    const extensions = (blockOf(answer, 'tls.crt', 0).certificate as Json).extensions as Json[];
    extensions[0]!.kind = 'somethingNew';
    expect(decodeInspection(answer)).toBeUndefined();
    extensions[0]!.kind = 'keyUsage';
    extensions[0]!.usages = 'Digital Signature';
    expect(decodeInspection(answer)).toBeUndefined();
  });

  it('a registry with a credential it does not say, and a token whose audience is not a list', () => {
    const pull = clone('pull');
    (((pull.pullSecret as Json).registries as Json[])[0]!).credential = 'cookie';
    expect(decodeInspection(pull)).toBeUndefined();
    const token = clone('token-bound');
    (token.token as Json).audience = 'x';
    expect(decodeInspection(token)).toBeUndefined();
  });
});

describe('the wire may carry a 64 bit integer as its decimal text', () => {
  it('reads an instant given as text, negative or not', () => {
    const answer = clone('tls-pair');
    const certificate = blockOf(answer, 'tls.crt', 0).certificate as Json;
    certificate.notBefore = '-62135596800000';
    certificate.notAfter = '4891363200000';
    const decoded = decodeInspection(answer);
    const block = decoded?.sources[0]?.bundle.blocks[0];
    expect(block?.kind === 'certificate' && [block.certificate.notBefore, block.certificate.notAfter]).toEqual([-62135596800000, 4891363200000]);
  });
});

it('keeps no credential of a pull Secret, nor the token of a service account, if the wire carried one', () => {
  const pull = clone('pull');
  Object.assign(((pull.pullSecret as Json).registries as Json[])[2]!, { password: 'hunter2', auth: 'dXNlcjpwYXNz', identitytoken: 'tok-1' });
  expect(JSON.stringify(decodeInspection(pull))).not.toMatch(/hunter2|dXNlcjpwYXNz|tok-1/u);
  const token = clone('token-bound');
  Object.assign(token.token as Json, { token: 'eyJhbGciOi', signature: 'c2ln' });
  expect(JSON.stringify(decodeInspection(token))).not.toMatch(/eyJhbGciOi|c2ln/u);
});

it('copies nothing the page does not name: a member the model has no place for is not in what it reads', () => {
  const answer = clone('tls-pair');
  blockOf(answer, 'tls.crt', 0).extra = 'x';
  ((blockOf(answer, 'tls.key', 0).privateKey) as Json).material = 'SECRET';
  const decoded = decodeInspection(answer);
  expect(JSON.stringify(decoded)).not.toContain('SECRET');
  expect(JSON.stringify(decoded)).not.toContain('"extra"');
});
