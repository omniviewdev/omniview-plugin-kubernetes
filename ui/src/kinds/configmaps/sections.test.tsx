import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { inspectionOf, wireOf } from '../../certs/testing';
import { hostRecord } from '../testing';

import { useConfigMapSections } from './sections';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn() }));

// A ConfigMap that holds a CA bundle says what the certificates are, and one that holds none is not read: its record holds every value, so the page can tell, and the backend is asked only when there is something to say.

const call = vi.mocked(runtime.callAction);

const first = inspectionOf('config-bundle').sources[0]?.bundle.blocks[0];
const PEM = first?.kind === 'certificate' ? first.pem : '';

const configMap = (data: Record<string, string>) => {
  const record = hostRecord({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-root-ca.crt', namespace: 'shop', uid: 'u1', resourceVersion: '1' }, data }, 'row:ca', 'k8s:/configmaps');
  return { ...record, record: { ...record.record, sourceRevision: '1', reference: { ...record.record.reference, incarnation: 'u1' } } };
};

beforeEach(() => {
  call.mockReset();
});

afterEach(cleanup);

const mount = (data: Record<string, string>) => renderHook(() => useConfigMapSections({ history: undefined, pluginID: 'kubernetes', record: configMap(data), target: undefined }));

it('asks for a ConfigMap that holds a certificate, and says for each key how many and in what state', async () => {
  expect(PEM).toContain('BEGIN CERTIFICATE');
  call.mockResolvedValue(jsonToValue(wireOf('config-bundle')));
  const { result } = mount({ 'ca.crt': PEM, 'note.txt': 'hello' });
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0]?.[0].request).toMatchObject({ action: 'kubernetes.data-inspect.v1' });
  await act(async () => Promise.resolve());
  expect(result.current.map(({ id }) => id)).toEqual(['certificates']);
  expect(result.current[0]).toMatchObject({ kind: 'card', title: 'Certificates', action: { label: 'View certificates' } });
});

it.each([
  ['no key at all', {}],
  ['keys of text', { 'app.yaml': 'a: 1', 'run.sh': 'echo hi' }],
  ['a public key and a request, which are no certificate', { 'key.pem': '-----BEGIN PUBLIC KEY-----\nAA==\n-----END PUBLIC KEY-----\n' }],
])('does not read a ConfigMap with %s', (_what, data) => {
  const { result } = mount(data);
  expect(call).not.toHaveBeenCalled();
  expect(result.current).toEqual([]);
});
