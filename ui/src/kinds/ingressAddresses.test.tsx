import { render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import * as read from './detail/useKindObject';
import { IngressPaths } from './ingressAddresses';
import { hostRecord } from './testing';

vi.mock('./detail/useKindObject', () => ({ useKindObject: vi.fn() }));
const useKindObject = vi.mocked(read.useKindObject), found = vi.fn(), done = vi.fn();
afterEach(() => { vi.clearAllMocks(); });
const path = (at: string, name: string, port: object) => ({ path: at, backend: { service: { name, port } } });
const record = hostRecord({ metadata: { name: 'front', namespace: 'shop' }, spec: { rules: [
  { host: 'a.example', http: { paths: [path('/one', 'web', { number: 80 }), path('/two', 'web', { number: 80 }), path('/admin', 'admin', { number: 80 }), path('/named', 'web', { name: 'http' })] } },
  { host: 'b.example', http: { paths: [path('/other', 'web', { number: 80 })] } },
] } }, undefined, 'k8s:networking.k8s.io/ingresses');
const ask = (view: Partial<read.KindObjectView>, at = { host: 'a.example', service: 'web', port: '80' }) => {
  useKindObject.mockReturnValue({ state: { kind: 'loaded' }, currentRecord: undefined, ...view } as read.KindObjectView);
  render(<StrictMode><IngressPaths plugin="kubernetes" connection="work" panel={undefined} namespace="shop" name="front" entry={at} found={found} done={done} /></StrictMode>);
};

it('hands over the paths of the entry that was pressed, and of no other', () => {
  ask({ currentRecord: record });
  expect(found).toHaveBeenCalledExactlyOnceWith(['/one', '/two']);
  expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
});

it('says that the Ingress has changed, or that it cannot be read, and names no path', () => {
  ask({ currentRecord: record }, { host: 'gone.example', service: 'web', port: '80' });
  ask({ state: { kind: 'denied' } });
  expect(done.mock.calls).toEqual([['Ingress front has changed'], ['No access to Ingress front']]);
  expect(found).not.toHaveBeenCalled();
});
