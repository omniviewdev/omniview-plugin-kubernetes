import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState, fakeBindings, wireOf, type FakeBindings } from '../../certs/testing';

import { DataTab } from './DataTab';
import { configMapData, secretData } from './entries';
import { configMapRecord, secretRecord } from './records';
import type { DataSpec } from './spec';
import { createDraftStore } from './store';

// What a key that holds a certificate, a request or a key can be opened in: a key that reads as PEM, from its name or from the value the record holds, has a control that opens the viewer, and the tab asks the backend for nothing. The viewer asks
// (a `read` binding of the action that follows its object) only while it is open, and lets go when it closes. A key that is no PEM has no control. The viewer itself is tested on its own (`certs/CertificateSheet.test.tsx`).

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn(), useBinding: vi.fn() }));

const call = vi.mocked(runtime.callAction);
const useBinding = vi.mocked(runtime.useBinding);
const SECRET: DataSpec = { noun: 'Secret', covered: true, dataOf: secretData };
const CONFIGMAP: DataSpec = { noun: 'ConfigMap', covered: false, dataOf: configMapData };

let fake: FakeBindings;

/** The reads of the backend's description of the keys that the tab named: each distinct binding once, whatever the number of renders that asked for it. */
const inspections = () => [...new Set(fake.asked.filter(({ binding }) => binding.source === 'read').map(({ binding }) => JSON.stringify(binding)))].map((binding) => JSON.parse(binding) as runtime.ReadBinding);
const served = (name: string) => ({ data: runtime.jsonToValue(wireOf(name) as never), state: dataState('ready') });

beforeEach(() => {
  fake = fakeBindings();
  fake.serve('read', served('tls-pair'));
  useBinding.mockReset();
  useBinding.mockImplementation(fake.use as never);
  call.mockReset();
  call.mockImplementation(async ({ request }) => {
    if (request.action === 'kubernetes.data-access.v1') {
      return runtime.jsonToValue({ update: true });
    }

    throw new Error(`unexpected ${request.action}`);
  });
});

afterEach(cleanup);

const open = (spec: DataSpec, record: ReturnType<typeof secretRecord>) => render(<DataTab pluginID="kubernetes" spec={spec} record={record} store={createDraftStore()} />);
const card = (key: string): HTMLElement => {
  const found = within(screen.getByRole('list', { name: 'Keys' })).getAllByRole('listitem').find((item) => item.getAttribute('aria-label') === key);
  if (found === undefined) {
    throw new TypeError(`no card ${key}`);
  }

  return found;
};

describe('a Secret whose keys the backend read', () => {
  const tls = () => secretRecord({ sizes: { 'tls.crt': 1209, 'tls.key': 119, note: 4 }, type: 'kubernetes.io/tls', name: 'web-tls' });

  it('names no read until the viewer is opened, and then one, for the object the page shows and with an empty object as its input', async () => {
    open(SECRET, tls());
    const control = await within(card('tls.crt')).findByRole('button', { name: 'View certificate' });
    expect(inspections()).toHaveLength(0);

    fireEvent.click(control);
    expect(inspections()).toHaveLength(1);
    expect(inspections()[0]).toMatchObject({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.data-inspect.v1', target: { route: { connection: 'kind-a' }, reference: { incarnation: 'uid-credentials' } }, params: runtime.jsonToValue({}) });
    const sheet = screen.getByRole('dialog', { name: 'Certificate' });
    expect(within(sheet).getByText('tls.crt in web-tls')).toBeInTheDocument();
    expect(within(sheet).getAllByText('pair.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);
  });

  it('opens the private key on what identifies it, never the key: the Secret\'s own value is not read to say it', async () => {
    open(SECRET, tls());
    fireEvent.click(await within(card('tls.key')).findByRole('button', { name: 'View key details' }));
    const sheet = screen.getByRole('dialog', { name: 'Private key' });
    expect(within(sheet).getByText('pair.example.com (tls.crt)')).toBeInTheDocument();
    expect(call.mock.calls.map(([options]) => options.request.action)).not.toContain('kubernetes.secret-value.v1');
  });

  it('gives no control to a key that is no PEM, or that holds nothing the backend reads', async () => {
    open(SECRET, tls());
    await within(card('tls.crt')).findByRole('button', { name: 'View certificate' });
    expect(within(card('note')).queryByRole('button', { name: /^View / })).toBeNull();
  });

  it('closes the viewer and leaves the tab as it was, and the read is let go of with it: the tab names none after the viewer is gone', async () => {
    const view = open(SECRET, tls());
    fireEvent.click(await within(card('tls.crt')).findByRole('button', { name: 'View certificate' }));
    expect(inspections()).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('list', { name: 'Keys' })).toBeInTheDocument();

    fake.asked.length = 0;
    view.rerender(<DataTab pluginID="kubernetes" spec={SECRET} record={tls()} store={createDraftStore()} />);
    expect(fake.asked).toEqual([]);
  });

  it('shows the new certificate in the open viewer when the host tells a new answer for the same read, and names no other read for it', async () => {
    const view = open(SECRET, tls());
    fireEvent.click(await within(card('tls.crt')).findByRole('button', { name: 'View certificate' }));
    expect(within(screen.getByRole('dialog')).getAllByText('pair.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);

    // The action follows its object: the host runs it again for the new revision and tells the answer. The page asks nothing.
    fake.serve('read', served('tls-expired'));
    view.rerender(<DataTab pluginID="kubernetes" spec={SECRET} record={secretRecord({ sizes: { 'tls.crt': 1209, 'tls.key': 119, note: 4 }, type: 'kubernetes.io/tls', name: 'web-tls', version: '8' })} store={createDraftStore()} />);

    expect(within(screen.getByRole('dialog')).getAllByText('expired.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);
    expect(inspections()).toHaveLength(1);
    expect(fake.refresh).not.toHaveBeenCalled();
  });
});

describe('an object that has no key that reads as PEM', () => {
  it('is not asked about', async () => {
    open(SECRET, secretRecord({ sizes: { password: 24, username: 20 } }));
    await act(async () => Promise.resolve());
    expect(inspections()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /^View / })).toBeNull();
  });
});

describe('when the backend cannot say', () => {
  it('leaves the tab as it is, and the viewer says so when it is opened: the cluster refused the read', async () => {
    fake.serve('read', { data: undefined, state: dataState('denied', { freshness: 'stale', coverage: 'unknown' }) });
    open(SECRET, secretRecord({ sizes: { 'tls.crt': 1209 }, type: 'kubernetes.io/tls', name: 'web-tls' }));
    await act(async () => Promise.resolve());
    expect(inspections()).toHaveLength(0);
    expect(screen.getByRole('list', { name: 'Keys' })).toBeInTheDocument();

    fireEvent.click(within(card('tls.crt')).getByRole('button', { name: 'View certificate' }));
    expect(within(screen.getByRole('dialog')).getByText('The cluster refused the read')).toBeInTheDocument();
  });
});

describe('a ConfigMap that holds a CA bundle', () => {
  it('is asked about because a key reads as PEM from its value, and each key it found something in has the control', async () => {
    fake.serve('read', served('config-bundle'));
    open(CONFIGMAP, configMapRecord({ data: { 'ca-bundle.crt': '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n', 'leaf.der': 'x', note: 'hello' }, name: 'bundle' }));
    expect(await within(card('ca-bundle.crt')).findByRole('button', { name: 'View certificate' })).toBeInTheDocument();
    expect(within(card('note')).queryByRole('button', { name: /^View / })).toBeNull();
  });
});
