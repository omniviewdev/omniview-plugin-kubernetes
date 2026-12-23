import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { isValidElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CERTIFICATE_FACTS } from '../../certs/facts';
import { dataState, fakeBindings, wireOf, type FakeBindings } from '../../certs/testing';
import { hostRecord } from '../testing';

import { useSecretSections } from './sections';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// What a Secret's Overview asks of the host and what it draws of the answer. The certificate of a TLS Secret is facts of its record: the card asks for them through an `object` binding and for nothing else, and the viewer it opens reads the Secret only while
// it is open. The registries of a pull Secret and the claims of a token are the backend's description of the keys, asked for through a `read` binding of the action that follows its object. A Secret of any other type is not asked about.

const useBinding = vi.mocked(runtime.useBinding);
let fake: FakeBindings;

const FACTS = { certSubject: 'shop.example.com', certIssuer: 'Acme Root CA', certNotBefore: Date.UTC(2026, 2, 1), certNotAfter: Date.UTC(2125, 0, 1), certChainLength: 2, certKeyMatch: true } as const;

const secret = (type: string | undefined, uid = 'u1', version = '1', facts?: HostRecord['facts']): HostRecord => {
  const record = hostRecord({ apiVersion: 'v1', kind: 'Secret', ...(type === undefined ? {} : { type }), metadata: { name: 'web', namespace: 'shop', uid, resourceVersion: version }, data: { 'tls.crt': 'x' } }, `row:web:${uid}`, 'k8s:/secrets');
  return { ...record, ...(facts === undefined ? {} : { facts }), record: { ...record.record, sourceRevision: version, reference: { ...record.record.reference, incarnation: uid } } };
};

/** The TLS Secret the host tells, with the facts that the card's reader named. */
const tls = (facts: HostRecord['facts'] = FACTS, uid = 'u1'): HostRecord => secret('kubernetes.io/tls', uid, '1', facts);

function mount(record: HostRecord | undefined) {
  return renderHook((input: { record: HostRecord | undefined }) => useSecretSections({ history: undefined, pluginID: 'kubernetes', record: input.record, target: undefined }), { initialProps: { record } });
}

const sectionIds = (sections: readonly DetailSection[]) => sections.map(({ id }) => id);
const find = (sections: readonly DetailSection[], id: string) => sections.find((section) => section.id === id);
const reads = () => fake.asked.filter(({ binding }) => binding.source === 'read');
const objects = () => fake.asked.filter(({ binding }) => binding.source === 'object');
/** Presses the control in the heading of a card. */
const select = (section: DetailSection | undefined): void => {
  if (section?.kind === 'kv') {
    section.action?.onSelect();
  }
};
/** The surface the card of a section holds, when it holds one. */
const rowOf = (sections: readonly DetailSection[], card: string, row: string) => {
  const section = find(sections, card);
  return section?.kind === 'kv' ? section.rows.find(({ id }) => id === row)?.cell : undefined;
};

beforeEach(() => {
  fake = fakeBindings();
  useBinding.mockReset();
  useBinding.mockImplementation(fake.use as never);
});

afterEach(cleanup);

describe('which Secrets are asked about, and how', () => {
  it('a TLS Secret: one object binding of that Secret whose reader names the six facts and one field, and nothing is read for the viewer', () => {
    fake.serve('object', { data: tls(), state: dataState('ready') });
    const record = tls();
    const { result } = mount(record);
    expect(objects()[0]?.binding).toEqual({ source: 'object', plugin: 'kubernetes', subject: { route: record.route, reference: record.record.reference } });
    expect(objects()[0]?.projection).toEqual({ fields: ['/type'], facts: [...CERTIFICATE_FACTS] });
    expect(reads()).toEqual([]);
    expect(sectionIds(result.current.sections)).toEqual(['certificate']);
  });

  it.each([
    ['kubernetes.io/dockerconfigjson', 'pull', ['registries']],
    ['kubernetes.io/dockercfg', 'pull', ['registries']],
    ['kubernetes.io/service-account-token', 'token-bound', ['token']],
  ])('%s: one read binding of the backend\'s description of the keys, and draws what it answered', (type, golden, ids) => {
    fake.serve('read', { data: jsonToValue(wireOf(golden) as never), state: dataState('ready') });
    const record = secret(type);
    const { result } = mount(record);
    expect(reads()[0]?.binding).toEqual({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.data-inspect.v1', target: { route: record.route, reference: record.record.reference }, params: jsonToValue({}) });
    expect(objects()).toEqual([]);
    expect(sectionIds(result.current.sections)).toEqual(ids);
  });

  it.each(['Opaque', 'kubernetes.io/basic-auth', 'kubernetes.io/ssh-auth', undefined])('%s: is not asked about', (type) => {
    const { result } = mount(secret(type));
    expect(fake.asked).toEqual([]);
    expect(result.current.sections).toEqual([]);
  });

  it('asks nothing until the page holds the Secret', () => {
    const { result } = mount(undefined);
    expect(fake.asked).toEqual([]);
    expect(result.current.sections).toEqual([]);
  });

  it('draws nothing while the answer is on its way', () => {
    expect(mount(tls()).result.current.sections).toEqual([]);
    expect(mount(secret('kubernetes.io/dockerconfigjson')).result.current.sections).toEqual([]);
  });
});

describe('the certificate of a TLS Secret, from the facts of its record', () => {
  const card = (facts: HostRecord['facts']) => {
    fake.serve('object', { data: tls(facts), state: dataState('ready') });
    return find(mount(tls(facts)).result.current.sections, 'certificate');
  };

  it('says who it was issued to and by, whether it is valid and until when, the chain, and whether the private key belongs to it', () => {
    expect(card(FACTS)).toMatchObject({ kind: 'kv', title: 'Certificate chain', action: { label: 'View certificate' } });
    const sections = mount(tls()).result.current.sections;
    expect(rowOf(sections, 'certificate', 'issued-to')).toMatchObject({ kind: 'text', text: 'shop.example.com' });
    expect(rowOf(sections, 'certificate', 'issued-by')).toMatchObject({ kind: 'text', text: 'Acme Root CA' });
    expect(rowOf(sections, 'certificate', 'status')).toMatchObject({ kind: 'status', label: 'Valid' });
    expect(rowOf(sections, 'certificate', 'chain')).toMatchObject({ kind: 'text', text: '2 certificates from the leaf' });
    expect(rowOf(sections, 'certificate', 'key')).toMatchObject({ kind: 'status', label: 'Matches', role: 'healthy' });
  });

  it.each([
    [false, 'Does not match', 'error'],
    [undefined, 'Not checked', 'attention'],
  ])('says a private key that is %s in words, and never calls it a match: a key the plugin could not check is not checked, whatever the reason', (keyMatch, word, role) => {
    const facts = { ...FACTS, certKeyMatch: keyMatch } as unknown as HostRecord['facts'];
    fake.serve('object', { data: tls(facts), state: dataState('ready') });
    expect(rowOf(mount(tls(facts)).result.current.sections, 'certificate', 'key')).toMatchObject({ kind: 'status', label: word, role });
  });

  it('changes with the facts the host tells when the certificate is rotated, and draws nothing of what it was: no read is made for it', () => {
    fake.serve('object', { data: tls(), state: dataState('ready') });
    const { result, rerender } = mount(tls());
    expect(rowOf(result.current.sections, 'certificate', 'issued-to')).toMatchObject({ text: 'shop.example.com' });

    const rotated = { ...FACTS, certSubject: 'shop.example.org', certIssuer: 'Acme Issuing CA', certChainLength: 1, certKeyMatch: false } as const;
    fake.serve('object', { data: tls(rotated), state: dataState('ready') });
    rerender({ record: tls(rotated) });
    expect(find(result.current.sections, 'certificate')).toMatchObject({ title: 'Certificate' });
    expect(rowOf(result.current.sections, 'certificate', 'issued-to')).toMatchObject({ text: 'shop.example.org' });
    expect(rowOf(result.current.sections, 'certificate', 'issued-by')).toMatchObject({ text: 'Acme Issuing CA' });
    expect(rowOf(result.current.sections, 'certificate', 'key')).toMatchObject({ label: 'Does not match' });
    expect(reads()).toEqual([]);
  });

  it('is one certificate, with no chain row, when the chain is one or was not said, and says the key is not checked when the Secret holds none to compare', () => {
    for (const chain of [1, undefined]) {
      const facts = { ...FACTS, certChainLength: chain, certKeyMatch: undefined } as unknown as HostRecord['facts'];
      fake.serve('object', { data: tls(facts), state: dataState('ready') });
      const sections = mount(tls(facts)).result.current.sections;
      expect(find(sections, 'certificate')).toMatchObject({ title: 'Certificate' });
      expect(rowOf(sections, 'certificate', 'chain')).toBeUndefined();
      expect(rowOf(sections, 'certificate', 'key')).toMatchObject({ kind: 'status', label: 'Not checked' });
    }
  });

  it.each([
    ['facts the plugin did not derive', {}],
    ['a subject that is no text', { ...FACTS, certSubject: 7 }],
    ['an instant that is no number', { ...FACTS, certNotAfter: 'tomorrow' }],
    ['a chain of no certificates', { ...FACTS, certChainLength: 0 }],
  ])('says that tls.crt holds no certificate that could be summarized, for %s, and opens the viewer, which shows what it holds', (_what, facts) => {
    const sections = (fake.serve('object', { data: tls(facts as HostRecord['facts']), state: dataState('ready') }), mount(tls(facts as HostRecord['facts'])).result.current.sections);
    expect(find(sections, 'certificate')).toMatchObject({ kind: 'kv', rows: [{ id: 'unread', cell: { kind: 'text', text: 'tls.crt holds no certificate that could be summarized' } }], action: { label: 'View details' } });
  });
});

describe('the viewer a card opens', () => {
  it('is mounted with the card once the heading control is pressed, reads the Secret only while it is open, and is gone when it is closed', async () => {
    fake.serve('object', { data: tls(), state: dataState('ready') });
    fake.serve('read', { data: jsonToValue(wireOf('tls-pair') as never), state: dataState('ready') });
    const { result } = mount(tls());
    const card = find(result.current.sections, 'certificate');
    expect(result.current.layer).toBeUndefined();
    expect(reads()).toEqual([]);

    act(() => { select(card); });
    const layer = result.current.layer;
    if (!isValidElement<{ readonly onClose: () => void }>(layer)) {
      throw new Error('The card holds no viewer.');
    }

    // The viewer asks when it is mounted: one read binding of the action, for the Secret the card is of, that follows it.
    render(layer);
    expect(screen.getByRole('dialog', { name: 'Certificate' })).toBeInTheDocument();
    expect(reads().map(({ binding }) => binding)).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'read', action: 'kubernetes.data-inspect.v1', target: expect.objectContaining({ reference: tls().record.reference }) })]));

    act(() => { layer.props.onClose(); });
    expect(result.current.layer).toBeUndefined();
  });

  it('closes, and does not come back, when the facts it opened from are withdrawn while the Secret itself stays readable', () => {
    fake.serve('object', { data: tls(), state: dataState('ready') });
    const { result, rerender } = mount(tls());
    act(() => { select(find(result.current.sections, 'certificate')); });
    expect(result.current.layer).toBeDefined();

    fake.serve('object', { data: undefined, state: dataState('denied', { freshness: 'stale', coverage: 'unknown' }) });
    rerender({ record: tls() });
    expect(result.current.layer).toBeUndefined();

    fake.serve('object', { data: tls(), state: dataState('ready'), generation: 1 });
    rerender({ record: tls() });
    expect(find(result.current.sections, 'certificate')).toBeDefined();
    expect(result.current.layer).toBeUndefined();
  });

  it('draws nothing of retained facts after the host took its answer back, through a recovery of the status alone, until a new delivery', () => {
    fake.serve('object', { data: tls(), state: dataState('ready'), generation: 1 });
    const { result, rerender } = mount(tls());
    act(() => { select(find(result.current.sections, 'certificate')); });
    expect(result.current.layer).toBeDefined();

    // The runtime keeps its data through `replaced`: what it kept is not an answer.
    fake.serve('object', { data: tls(), state: dataState('replaced', { freshness: 'stale', coverage: 'unknown' }), generation: 1 });
    rerender({ record: tls() });
    expect(find(result.current.sections, 'certificate')).toMatchObject({ rows: [{ cell: { text: 'The object changed' } }] });
    expect(result.current.layer).toBeUndefined();

    fake.serve('object', { data: tls(), state: dataState('ready'), generation: 1 });
    rerender({ record: tls() });
    expect(find(result.current.sections, 'certificate')).toBeUndefined();
    expect(result.current.layer).toBeUndefined();

    fake.serve('object', { data: tls(), state: dataState('ready'), generation: 2 });
    rerender({ record: tls() });
    expect(find(result.current.sections, 'certificate')).toMatchObject({ title: 'Certificate chain' });
    expect(result.current.layer).toBeUndefined();
  });

  it('is not open for the object that took its name: an object made again is another object', () => {
    fake.serve('object', { data: tls(), state: dataState('ready') });
    const { result, rerender } = mount(tls(FACTS, 'u1'));
    act(() => { select(find(result.current.sections, 'certificate')); });
    expect(result.current.layer).toBeDefined();

    rerender({ record: tls(FACTS, 'u2') });
    expect(find(result.current.sections, 'certificate')).toBeDefined();
    expect(result.current.layer).toBeUndefined();
  });
});

describe('when the answer does not come', () => {
  it.each([
    ['denied', 'The cluster refused the read', 'Retry'],
    ['failed', 'Could not be read', 'Retry'],
    ['unavailable', 'Could not be read', 'Retry'],
    ['replaced', 'The object changed', undefined],
    ['not-found', 'The object changed', undefined],
  ] as const)('a TLS Secret that is %s says so in the card of what it would have said, and offers Retry only where asking again can help', (phase, words, action) => {
    fake.serve('object', { data: undefined, state: dataState(phase, { freshness: 'stale', coverage: 'unknown' }) });
    const card = find(mount(tls()).result.current.sections, 'certificate');
    expect(card).toMatchObject({ kind: 'kv', title: 'Certificate', rows: [{ label: 'Certificate', cell: { kind: 'text', text: words } }] });
    expect(card?.kind === 'kv' && card.action?.label).toBe(action);
  });

  it('asks the host to read again when the person presses Retry, and the host\'s answer is what is drawn', () => {
    fake.serve('object', { data: undefined, state: dataState('failed', { freshness: 'stale', coverage: 'unknown' }) });
    const { result, rerender } = mount(tls());
    act(() => { select(find(result.current.sections, 'certificate')); });
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    fake.serve('object', { data: tls(), state: dataState('ready') });
    rerender({ record: tls() });
    expect(find(result.current.sections, 'certificate')).toMatchObject({ title: 'Certificate chain' });
  });

  it('keeps the card of the facts the host still holds when a later read fails: what was drawn stays drawn', () => {
    fake.serve('object', { data: tls(), state: dataState('failed', { freshness: 'stale', coverage: 'unknown' }) });
    expect(find(mount(tls()).result.current.sections, 'certificate')).toMatchObject({ title: 'Certificate chain' });
  });

  it.each([
    ['kubernetes.io/dockerconfigjson', 'registries', 'Registries'],
    ['kubernetes.io/service-account-token', 'token', 'Token'],
  ])('%s says it under the title %s', (type, id, title) => {
    fake.serve('read', { data: undefined, state: dataState('denied', { freshness: 'stale', coverage: 'unknown' }) });
    expect(find(mount(secret(type)).result.current.sections, id)).toMatchObject({ kind: 'kv', title });
  });
});

describe('the clock', () => {
  it('judges the certificate by the instant the page holds, and again when it turns', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      // The certificate of the facts ends at the start of 2125; the page is looked at 90 seconds before.
      vi.setSystemTime(Date.UTC(2125, 0, 1) - 90_000);
      fake.serve('object', { data: tls(), state: dataState('ready') });
      const { result } = mount(tls());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const status = () => rowOf(result.current.sections, 'certificate', 'status');
      expect(status()).toMatchObject({ label: 'Expires soon', tip: 'Expires in 1 minute' });
      // One look for each of the page's own timers: it sets the next when it has drawn.
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(status()).toMatchObject({ label: 'Expires soon', tip: 'Expires in less than a minute' });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(status()).toMatchObject({ label: 'Expired' });
    } finally {
      vi.useRealTimers();
    }
  });
});
