import type { DetailKvRow, DetailKvSection, DetailListSection, DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it } from 'vitest';

import { valueText } from '../kinds/detail/testing';

import { bundlesSection, certificateSection, periodsOf, registriesSection, tokenSection } from './cards';
import { inspectionOf } from './testing';

// What the Overview of a Secret or a ConfigMap says of what the backend found. The clock is the test's: every `now` is an instant that is given.

const DAY = 86_400_000;
// After the start of every golden that was made for the day they were written, and before the end of each.
const NOW = Date.UTC(2027, 0, 1);
const VIEWER = { open: () => undefined };

const cardOf = (section: DetailSection | undefined): DetailKvSection => {
  if (section?.kind !== 'kv') {
    throw new Error('Expected a card.');
  }

  return section;
};
const listOf = (section: DetailSection | undefined): DetailListSection => {
  if (section?.kind !== 'list') {
    throw new Error('Expected a list.');
  }

  return section;
};
const rowOf = (section: DetailKvSection, id: string): DetailKvRow | undefined => section.rows.find((row) => row.id === id);
const textOf = (section: DetailKvSection, id: string): string | undefined => {
  const row = rowOf(section, id);
  return row === undefined ? undefined : valueText(row.cell);
};
const stateOf = (section: DetailKvSection, id: string) => {
  const value = rowOf(section, id)?.cell;
  return value?.kind === 'status' ? { word: value.label, role: value.role, tip: value.tip } : undefined;
};

describe('the certificate of a TLS Secret', () => {
  const card = cardOf(certificateSection(inspectionOf('tls-pair'), NOW, VIEWER, 'tls.crt'));

  it('says who it was issued to and by, and the names it is valid for', () => {
    expect(card.title).toBe('Certificate chain');
    expect(textOf(card, 'issued-to')).toBe('pair.example.com');
    expect(textOf(card, 'issued-by')).toBe('TLS Pair Issuing CA');
    expect(textOf(card, 'names')).toBe('pair.example.com, *.pair.example.com');
    expect(textOf(card, 'chain')).toBe('2 certificates in tls.crt');
  });

  it('says it is valid, and for how long, and that the private key is the one of the certificate', () => {
    expect(stateOf(card, 'status')).toEqual({ word: 'Valid', role: 'healthy', tip: 'Expires in 98 years' });
    expect(stateOf(card, 'key')).toMatchObject({ word: 'Matches', role: 'healthy' });
  });

  it('opens the viewer from its heading, and holds no surface of its own: the sheet it opens is the page\'s layer', () => {
    const opened: string[] = [];
    const withViewer = cardOf(certificateSection(inspectionOf('tls-pair'), NOW, { open: () => { opened.push('open'); } }, 'tls.crt'));
    expect(withViewer.action?.label).toBe('View certificate');
    withViewer.action?.onSelect();
    expect(opened).toEqual(['open']);
    expect(withViewer).not.toHaveProperty('layer');
  });
});

describe('the state of a certificate against the clock', () => {
  const answer = inspectionOf('tls-pair');
  const leaf = answer.sources[0]?.bundle.blocks[0];
  const notAfter = leaf?.kind === 'certificate' ? leaf.certificate.notAfter : 0;

  it('is a warning for the thirty days before it ends, with the days that are left', () => {
    const card = cardOf(certificateSection(answer, notAfter - 10 * DAY, VIEWER, 'tls.crt'));
    expect(stateOf(card, 'status')).toEqual({ word: 'Expires soon', role: 'attention', tip: 'Expires in 10 days' });
  });

  it('is an error once it has ended', () => {
    const card = cardOf(certificateSection(inspectionOf('tls-expired'), NOW, VIEWER, 'tls.crt'));
    expect(stateOf(card, 'status')).toMatchObject({ word: 'Expired', role: 'error' });
    expect(stateOf(card, 'status')?.tip).toMatch(/^Expired \d+ years ago$/u);
  });

  it('is told for a certificate that is not valid yet', () => {
    const card = cardOf(certificateSection(answer, Date.UTC(2024, 11, 1), VIEWER, 'tls.crt'));
    expect(stateOf(card, 'status')).toMatchObject({ word: 'Not yet valid', role: 'progress' });
  });

  it('is the one that moved with the clock, and no other: the same answer says another state at another instant', () => {
    const early = cardOf(certificateSection(answer, notAfter - 60 * DAY, VIEWER, 'tls.crt'));
    const late = cardOf(certificateSection(answer, notAfter - 6 * DAY, VIEWER, 'tls.crt'));
    expect(stateOf(early, 'status')?.word).toBe('Valid');
    expect(stateOf(late, 'status')?.word).toBe('Expires soon');
  });
});

describe('a private key that does not belong to the certificate', () => {
  it('says so, in the error role, and names the key', () => {
    const card = cardOf(certificateSection(inspectionOf('tls-mismatch'), NOW, VIEWER, 'tls.crt'));
    expect(stateOf(card, 'key')).toEqual({ word: 'Does not match', role: 'error', tip: 'tls.key is not the private key of this certificate.' });
  });
});

describe('a Secret whose certificate cannot be read', () => {
  it('says that the key could not be read as a certificate, and offers the details', () => {
    const card = cardOf(certificateSection(inspectionOf('tls-broken'), NOW, VIEWER, 'tls.crt'));
    expect(textOf(card, 'unread')).toBe('tls.crt could not be read as a certificate');
    expect(card.action?.label).toBe('View details');
  });

  it('says nothing for an object whose main key is not among the keys it read', () => {
    expect(certificateSection(inspectionOf('nothing'), NOW, VIEWER, 'tls.crt')).toBeUndefined();
  });
});

describe('a key that is not the Secret\'s own main one', () => {
  it('is described by the first key that holds a certificate when none is named', () => {
    const card = cardOf(certificateSection(inspectionOf('token-legacy'), NOW, VIEWER));
    expect(textOf(card, 'issued-to')).toBe('Example Root CA');
  });
});

describe('the registries of a pull Secret', () => {
  const list = listOf(registriesSection(inspectionOf('pull').pullSecret!));

  it('lists each host, who signs in and what it signs in with, and counts them', () => {
    expect(list.count).toBe(5);
    expect(list.rows.map(({ title, detail, meta }) => [valueText(title), detail, meta === undefined ? undefined : valueText(meta)])).toEqual([
      ['broken.example.com', undefined, 'Invalid auth value'],
      ['empty.example.com', undefined, 'No credential'],
      ['ghcr.io', 'Signs in as bob', 'Password'],
      ['index.docker.io', 'Signs in as alice', 'Password'],
      ['registry.example.com:5000', undefined, 'Token'],
    ]);
  });

  it('gives the whole server as the tip of a host that is only a part of it', () => {
    const docker = list.rows.find(({ id }) => id === 'https://index.docker.io/v1/');
    expect(docker?.title).toMatchObject({ text: 'index.docker.io', tip: 'https://index.docker.io/v1/' });
  });

  it('says what is wrong with a pull Secret that names no registry', () => {
    const card = cardOf(registriesSection({ registries: [], omitted: 0, problem: 'invalid-json' }));
    expect(textOf(card, 'problem')).toBe('The key is not a JSON object.');
  });

  it('counts the registries beyond the limit', () => {
    expect(listOf(registriesSection({ registries: inspectionOf('pull').pullSecret!.registries, omitted: 7 })).count).toBe(12);
  });

});

describe('the token of a service account', () => {
  it('says who it is for, who made it and when it ends', () => {
    const card = cardOf(tokenSection(inspectionOf('token-bound').token!, NOW));
    expect(textOf(card, 'subject')).toBe('system:serviceaccount:shop:api');
    expect(textOf(card, 'audience')).toBe('https://kubernetes.default.svc');
    expect(textOf(card, 'algorithm')).toBe('ES256');
    expect(stateOf(card, 'expires')).toMatchObject({ word: 'Not yet valid', role: 'progress' });
    expect(stateOf(cardOf(tokenSection(inspectionOf('token-bound').token!, Date.UTC(2099, 5, 1))), 'expires')).toMatchObject({ word: 'Valid', role: 'healthy' });
  });

  it('is a warning near its end and an error after it', () => {
    const { token } = inspectionOf('token-bound');
    expect(stateOf(cardOf(tokenSection(token!, token!.expiresAt! - 3 * DAY)), 'expires')).toMatchObject({ word: 'Expires soon', role: 'attention' });
    expect(stateOf(cardOf(tokenSection(token!, token!.expiresAt! + 3 * DAY)), 'expires')).toMatchObject({ word: 'Expired', role: 'error' });
  });

  it('says that a token that states no end never ends', () => {
    const card = cardOf(tokenSection(inspectionOf('token-legacy').token!, NOW));
    expect(textOf(card, 'expires')).toBe('Does not expire');
    expect(rowOf(card, 'issued')).toBeUndefined();
  });

  it('says what is wrong with a key that holds no token', () => {
    expect(textOf(cardOf(tokenSection({ audience: [], problem: 'not-a-token' }, NOW)), 'problem')).toBe('The key does not hold a token.');
  });
});

describe('the certificates of a ConfigMap', () => {
  it('says for each key that holds some how many, and the state of the first to end; and nothing of a key that holds none', () => {
    const card = cardOf(bundlesSection(inspectionOf('config-bundle'), NOW, VIEWER));
    expect(card.rows.map(({ label }) => label)).toEqual(['ca-bundle.crt', 'leaf.der']);
    expect(stateOf(card, 'bundle-ca-bundle.crt')).toMatchObject({ word: 'Valid', role: 'healthy' });
    expect(stateOf(card, 'bundle-ca-bundle.crt')?.tip).toMatch(/^2 certificates\. /u);
    expect(card.action?.label).toBe('View certificates');
  });

  it('is the state of the worst certificate of a key', () => {
    const answer = inspectionOf('chain-real');
    const ends = answer.sources.flatMap(({ bundle }) => bundle.blocks.flatMap((block) => (block.kind === 'certificate' ? [block.certificate.notAfter] : [])));
    const card = cardOf(bundlesSection(answer, Math.min(...ends) - DAY, VIEWER));
    expect(card.rows.some((row) => row.cell.kind === 'status' && row.cell.label === 'Expires soon')).toBe(true);
  });

  it('has no card for an object whose keys hold none', () => {
    expect(bundlesSection(inspectionOf('nothing'), NOW, VIEWER)).toBeUndefined();
  });
});

describe('what the clock must look at again', () => {
  it('is every certificate and the token, and nothing when there is no answer', () => {
    expect(periodsOf(undefined)).toEqual([]);
    expect(periodsOf(inspectionOf('tls-pair'))).toHaveLength(2);
    expect(periodsOf(inspectionOf('token-bound'))).toEqual([{ notBefore: 4070908800000, notAfter: 4102444800000 }]);
    expect(periodsOf(inspectionOf('token-legacy'))).toHaveLength(1);
  });
});
