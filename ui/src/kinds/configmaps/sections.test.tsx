import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { dataState, fakeBindings, inspectionOf, wireOf, type FakeBindings } from '../../certs/testing';
import { hostRecord } from '../testing';

import { useConfigMapSections } from './sections';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// A ConfigMap that holds a CA bundle says what the certificates are, and one that holds none is not read: its record holds every value, so the page can tell, and the backend is asked (a `read` binding of the action that follows its object) only when there is
// something to say.

const useBinding = vi.mocked(runtime.useBinding);
let fake: FakeBindings;

const first = inspectionOf('config-bundle').sources[0]?.bundle.blocks[0];
const PEM = first?.kind === 'certificate' ? first.pem : '';

const configMap = (data: Record<string, string>) => {
  const record = hostRecord({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-root-ca.crt', namespace: 'shop', uid: 'u1', resourceVersion: '1' }, data }, 'row:ca', 'k8s:/configmaps');
  return { ...record, record: { ...record.record, sourceRevision: '1', reference: { ...record.record.reference, incarnation: 'u1' } } };
};

beforeEach(() => {
  fake = fakeBindings();
  useBinding.mockReset();
  useBinding.mockImplementation(fake.use as never);
});

afterEach(cleanup);

const mount = (data: Record<string, string>) => renderHook(() => useConfigMapSections({ history: undefined, pluginID: 'kubernetes', record: configMap(data), target: undefined }));

it('asks for a ConfigMap that holds a certificate, and says for each key how many and in what state', () => {
  expect(PEM).toContain('BEGIN CERTIFICATE');
  fake.serve('read', { data: jsonToValue(wireOf('config-bundle') as never), state: dataState('ready') });
  const { result } = mount({ 'ca.crt': PEM, 'note.txt': 'hello' });
  const asked = fake.asked.map(({ binding }) => binding);
  expect(asked[0]).toMatchObject({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.data-inspect.v1', target: { route: { connection: 'kind-test' }, reference: { incarnation: 'u1' } }, params: jsonToValue({}) });
  expect(asked.every((binding) => binding.source === 'read')).toBe(true);
  expect(result.current.sections.map(({ id }) => id)).toEqual(['certificates']);
  expect(result.current.sections[0]).toMatchObject({ kind: 'kv', title: 'Certificates', action: { label: 'View certificates' } });
});

it.each([
  ['no key at all', {}],
  ['keys of text', { 'app.yaml': 'a: 1', 'run.sh': 'echo hi' }],
  ['a public key and a request, which are no certificate', { 'key.pem': '-----BEGIN PUBLIC KEY-----\nAA==\n-----END PUBLIC KEY-----\n' }],
])('does not read a ConfigMap with %s', (_what, data) => {
  const { result } = mount(data);
  expect(fake.asked).toEqual([]);
  expect(result.current.sections).toEqual([]);
});
