import { describe, expect, it } from 'vitest';

import { CERTIFICATE_FACTS, certificateFactsOf } from './facts';

// What the page takes of the facts of a TLS Secret's record: the plugin's six, in the shapes it gives them, and nothing for a record that carries others. The names and shapes are the plugin's (`pkg/plugin/resource/facts/certificate.go`).

const FACTS = { certSubject: 'shop.example.com', certIssuer: 'Acme Root CA', certNotBefore: 1_772_352_000_000, certNotAfter: 1_803_888_000_000, certChainLength: 2, certKeyMatch: true } as const;

it('names the facts the plugin declares, and no other', () => {
  expect([...CERTIFICATE_FACTS].sort()).toEqual(Object.keys(FACTS).sort());
});

describe('a record that carries the facts', () => {
  it('is the certificate they describe', () => {
    expect(certificateFactsOf(FACTS)).toEqual({ subject: 'shop.example.com', issuer: 'Acme Root CA', notBefore: 1_772_352_000_000, notAfter: 1_803_888_000_000, chainLength: 2, keyMatch: true });
  });

  it.each([true, false])('says the key as %s', (matches) => {
    expect(certificateFactsOf({ ...FACTS, certKeyMatch: matches })?.keyMatch).toBe(matches);
  });

  it('says nothing of the key when the plugin could not, or of a shape that is not the boolean it says', () => {
    const { certKeyMatch: _none, ...without } = FACTS;
    expect(certificateFactsOf(without)?.keyMatch).toBeUndefined();
    expect(certificateFactsOf({ ...FACTS, certKeyMatch: 'matches' })?.keyMatch).toBeUndefined();
    expect(certificateFactsOf({ ...FACTS, certKeyMatch: 1 })?.keyMatch).toBeUndefined();
  });

  it('says nothing of the chain when the plugin did not, because it was not clear: the certificate is still said', () => {
    const { certChainLength: _none, ...without } = FACTS;
    expect(certificateFactsOf(without)).toMatchObject({ subject: 'shop.example.com', chainLength: undefined });
  });
});

describe('a record that carries no certificate', () => {
  it.each([
    ['no facts at all', undefined],
    ['none of the six', {}],
    ['a subject that is no text', { ...FACTS, certSubject: 7 }],
    ['an issuer that is a list', { ...FACTS, certIssuer: ['a'] }],
    ['a start that is text', { ...FACTS, certNotBefore: 'march' }],
    ['an end that is not finite', { ...FACTS, certNotAfter: Number.POSITIVE_INFINITY }],
    ['a chain of none', { ...FACTS, certChainLength: 0 }],
    ['a chain that is half a certificate', { ...FACTS, certChainLength: 1.5 }],
    ['a chain that is text', { ...FACTS, certChainLength: 'two' }],
  ])('is none for %s', (_what, facts) => {
    expect(certificateFactsOf(facts as never)).toBeUndefined();
  });
});
