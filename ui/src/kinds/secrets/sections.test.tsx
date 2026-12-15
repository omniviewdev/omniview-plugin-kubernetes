import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { isValidElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wireOf } from '../../certs/testing';
import type { OverviewSection } from '../detail/overview';
import { hostRecord } from '../testing';

import { useSecretSections } from './sections';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn() }));

// What a Secret's Overview asks of the backend and what it draws of the answer: the certificate of a TLS Secret, the registries of a pull Secret and the claims of a token are asked for; a Secret of any other type is not read at all.

const call = vi.mocked(runtime.callAction);

const secret = (type: string | undefined, uid = 'u1', version = '1'): HostRecord => {
  const record = hostRecord({ apiVersion: 'v1', kind: 'Secret', ...(type === undefined ? {} : { type }), metadata: { name: 'web', namespace: 'shop', uid, resourceVersion: version }, data: { 'tls.crt': 'x' } }, 'row:web', 'k8s:/secrets');
  return { ...record, record: { ...record.record, sourceRevision: version, reference: { ...record.record.reference, incarnation: uid } } };
};

const answer = (golden: string) => jsonToValue(wireOf(golden));

function mount(record: HostRecord | undefined) {
  return renderHook((input: { record: HostRecord | undefined }) => useSecretSections({ history: undefined, pluginID: 'kubernetes', record: input.record, target: undefined }), { initialProps: { record } });
}

const sectionIds = (sections: readonly OverviewSection[]) => sections.map(({ id }) => id);
const find = (sections: readonly OverviewSection[], id: string) => sections.find((section) => section.id === id);
/** Presses the control in the heading of a card. */
const select = (section: OverviewSection | undefined): void => {
  if (section?.kind === 'card') {
    section.action?.onSelect();
  }
};
/** The surface the card of a section holds, when it holds one. */
const layerOf = (sections: readonly OverviewSection[], id: string) => {
  const section = find(sections, id);
  return section?.kind === 'card' ? section.layer : undefined;
};

beforeEach(() => {
  call.mockReset();
});

afterEach(cleanup);

describe('which Secrets are asked about', () => {
  it.each([
    ['kubernetes.io/tls', 'tls-pair', ['certificate']],
    ['kubernetes.io/dockerconfigjson', 'pull', ['registries']],
    ['kubernetes.io/dockercfg', 'pull', ['registries']],
    ['kubernetes.io/service-account-token', 'token-bound', ['token']],
  ])('%s: asks, and draws what the backend answered', async (type, golden, ids) => {
    call.mockResolvedValue(answer(golden));
    const { result } = mount(secret(type));
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0].request).toMatchObject({ action: 'kubernetes.data-inspect.v1', input: jsonToValue({}) });
    await act(async () => Promise.resolve());
    expect(sectionIds(result.current)).toEqual(ids);
  });

  it.each(['Opaque', 'kubernetes.io/basic-auth', 'kubernetes.io/ssh-auth', undefined])('%s: is not read', (type) => {
    const { result } = mount(secret(type));
    expect(call).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);
  });

  it('asks nothing until the page holds the Secret', () => {
    const { result } = mount(undefined);
    expect(call).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);
  });

  it('draws nothing while the answer is on its way', () => {
    call.mockReturnValue(new Promise(() => undefined));
    const { result } = mount(secret('kubernetes.io/tls'));
    expect(result.current).toEqual([]);
  });
});

describe('the viewer a card opens', () => {
  it('is mounted with the card once the heading control is pressed, and gone when the viewer is closed', async () => {
    call.mockResolvedValue(answer('tls-pair'));
    const { result } = mount(secret('kubernetes.io/tls'));
    await act(async () => Promise.resolve());
    const card = find(result.current, 'certificate');
    expect(layerOf(result.current, 'certificate')).toBeUndefined();
    expect(card?.kind === 'card' && card.action?.label).toBe('View certificate');

    act(() => { select(card); });
    const layer = layerOf(result.current, 'certificate');
    if (!isValidElement<{ readonly onClose: () => void }>(layer)) {
      throw new Error('The card holds no viewer.');
    }

    act(() => { layer.props.onClose(); });
    expect(layerOf(result.current, 'certificate')).toBeUndefined();
  });

  it('is not open for the object that took its name: an object made again is another object', async () => {
    call.mockResolvedValue(answer('tls-pair'));
    const { result, rerender } = mount(secret('kubernetes.io/tls', 'u1'));
    await act(async () => Promise.resolve());
    const card = find(result.current, 'certificate');
    act(() => { select(card); });
    expect(layerOf(result.current, 'certificate')).toBeDefined();

    rerender({ record: secret('kubernetes.io/tls', 'u2') });
    await act(async () => Promise.resolve());
    expect(find(result.current, 'certificate')).toBeDefined();
    expect(layerOf(result.current, 'certificate')).toBeUndefined();
  });
});

describe('when the answer does not come', () => {
  const refusal = Object.assign(new Error('x'), { type: 'omniview:resource/error', code: 'FORBIDDEN', status: 403, title: 'Forbidden', detail: 'x' });

  it('says so in the card of what it would have said, with Retry that asks again', async () => {
    call.mockRejectedValueOnce(refusal).mockResolvedValueOnce(answer('tls-pair'));
    const { result } = mount(secret('kubernetes.io/tls'));
    await act(async () => Promise.resolve());
    const card = find(result.current, 'certificate');
    expect(card).toMatchObject({ kind: 'card', title: 'Certificate', rows: [{ label: 'Certificate', value: { kind: 'text', text: 'The cluster refused the read' } }] });

    act(() => { select(card); });
    await act(async () => Promise.resolve());
    expect(call).toHaveBeenCalledTimes(2);
    expect(find(result.current, 'certificate')).toMatchObject({ title: 'Certificate chain' });
  });

  it.each([
    ['kubernetes.io/dockerconfigjson', 'registries', 'Registries'],
    ['kubernetes.io/service-account-token', 'token', 'Token'],
  ])('%s says it under the title %s', async (type, id, title) => {
    call.mockRejectedValue(refusal);
    const { result } = mount(secret(type));
    await act(async () => Promise.resolve());
    expect(find(result.current, id)).toMatchObject({ kind: 'card', title });
  });
});

describe('the clock', () => {
  it('judges the certificate by the instant the page holds, and again when it turns', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      // The certificate of the golden ends at the start of 2125; the page is looked at 90 seconds before.
      vi.setSystemTime(Date.UTC(2125, 0, 1) - 90_000);
      call.mockResolvedValue(answer('tls-pair'));
      const { result } = mount(secret('kubernetes.io/tls'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const status = () => {
        const card = find(result.current, 'certificate');
        return card?.kind === 'card' ? card.rows.find(({ id }) => id === 'status')?.value : undefined;
      };
      expect(status()).toMatchObject({ word: 'Expires soon', tip: 'Expires in 1 minute' });
      // One look for each of the page's own timers: it sets the next when it has drawn.
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(status()).toMatchObject({ word: 'Expires soon', tip: 'Expires in less than a minute' });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(status()).toMatchObject({ word: 'Expired' });
    } finally {
      vi.useRealTimers();
    }
  });
});
