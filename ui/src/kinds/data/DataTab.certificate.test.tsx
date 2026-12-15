import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wireOf } from '../../certs/testing';

import { DataTab } from './DataTab';
import { configMapData, secretData } from './entries';
import { configMapRecord, secretRecord } from './records';
import type { DataSpec } from './spec';
import { createDraftStore } from './store';

// What a key that holds a certificate, a request or a key can be opened in: the Data tab asks the backend what the keys hold once, when a key reads as PEM, and a key it found something in has a control that opens the viewer on it. A key that holds nothing of the
// sort has none, and the tab asks nothing of an object that has no such key. The viewer itself is tested on its own (`certs/CertificateSheet.test.tsx`).

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn() }));

const call = vi.mocked(runtime.callAction);
const SECRET: DataSpec = { noun: 'Secret', covered: true, dataOf: secretData };
const CONFIGMAP: DataSpec = { noun: 'ConfigMap', covered: false, dataOf: configMapData };

const inspections = () => call.mock.calls.map(([options]) => options.request).filter((request) => request.action === 'kubernetes.data-inspect.v1');

let served: { inspect?: unknown } = {};

beforeEach(() => {
  served = {};
  call.mockReset();
  call.mockImplementation(async ({ request }) => {
    switch (request.action) {
      case 'kubernetes.data-access.v1':
        return runtime.jsonToValue({ update: true });
      case 'kubernetes.data-inspect.v1':
        if (served.inspect instanceof Error) {
          throw served.inspect;
        }

        return runtime.jsonToValue(served.inspect ?? wireOf('tls-pair'));
      default:
        throw new Error(`unexpected ${request.action}`);
    }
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

  it('asks once, for the object the page shows and with no input, and opens a key that holds a certificate in the viewer, from the card of that key', async () => {
    open(SECRET, tls());
    const control = await within(card('tls.crt')).findByRole('button', { name: 'View certificate' });
    expect(inspections()).toHaveLength(1);
    expect(inspections()[0]).toMatchObject({ route: { connection: 'kind-a' }, reference: { incarnation: 'uid-credentials' }, input: runtime.jsonToValue({}) });

    fireEvent.click(control);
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

  it('closes the viewer and leaves the tab as it was', async () => {
    open(SECRET, tls());
    fireEvent.click(await within(card('tls.crt')).findByRole('button', { name: 'View certificate' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('list', { name: 'Keys' })).toBeInTheDocument();
  });

  it('asks again when the cluster\'s version of the Secret changes, and the open viewer shows the new certificate', async () => {
    const view = open(SECRET, tls());
    fireEvent.click(await within(card('tls.crt')).findByRole('button', { name: 'View certificate' }));
    expect(within(screen.getByRole('dialog')).getAllByText('pair.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);

    served.inspect = wireOf('tls-expired');
    view.rerender(<DataTab pluginID="kubernetes" spec={SECRET} record={secretRecord({ sizes: { 'tls.crt': 1209, 'tls.key': 119, note: 4 }, type: 'kubernetes.io/tls', name: 'web-tls', version: '8' })} store={createDraftStore()} />);

    await waitFor(() => { expect(within(screen.getByRole('dialog')).getAllByText('expired.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0); });
    expect(inspections()).toHaveLength(2);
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
  it('leaves the tab as it is: no control, and nothing that says it failed over the keys', async () => {
    served.inspect = Object.assign(new Error('x'), { type: 'omniview:resource/error', code: 'FORBIDDEN', status: 403, title: 'Forbidden', detail: 'x' });
    open(SECRET, secretRecord({ sizes: { 'tls.crt': 1209 }, type: 'kubernetes.io/tls', name: 'web-tls' }));
    await waitFor(() => { expect(inspections()).toHaveLength(1); });
    await act(async () => Promise.resolve());
    expect(screen.queryByRole('button', { name: /^View / })).toBeNull();
    expect(screen.getByRole('list', { name: 'Keys' })).toBeInTheDocument();
  });
});

describe('a ConfigMap that holds a CA bundle', () => {
  it('is asked about because a key reads as PEM from its value, and each key it found something in has the control', async () => {
    served.inspect = wireOf('config-bundle');
    open(CONFIGMAP, configMapRecord({ data: { 'ca-bundle.crt': '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n', 'leaf.der': 'x', note: 'hello' }, name: 'bundle' }));
    expect(await within(card('ca-bundle.crt')).findByRole('button', { name: 'View certificate' })).toBeInTheDocument();
    expect(within(card('note')).queryByRole('button', { name: /^View / })).toBeNull();
  });
});
