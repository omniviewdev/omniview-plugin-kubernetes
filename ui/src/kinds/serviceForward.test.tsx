import { act, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import * as read from './detail/useKindObject';
import { ServiceForward } from './serviceForward';
import { hostRecord } from './testing';

vi.mock('./detail/useKindObject', () => ({ useKindObject: vi.fn() }));
const useKindObject = vi.mocked(read.useKindObject), forward = vi.fn(), done = vi.fn();
afterEach(() => { vi.clearAllMocks(); });
const record = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { type: 'ClusterIP', selector: { app: 'web' }, ports: [{ port: 80, protocol: 'TCP' }, { port: 81, protocol: 'TCP' }] } }, undefined, 'k8s:/services');
const shows = (view: Partial<read.KindObjectView>) => { useKindObject.mockReturnValue({ state: { kind: 'loaded' }, currentRecord: undefined, ...view } as read.KindObjectView); };
const page = () => <StrictMode><ServiceForward plugin="kubernetes" connection="work" panel={{ logs: { open: vi.fn() }, ports: { forward } }} namespace="shop" name="web" port={81} done={done} /></StrictMode>;
const press = async (name: string) => { await act(async () => { screen.getByRole('button', { name }).click(); }); };

it('asks for the local port, forwards the port that was pressed, and is over', async () => {
  shows({ currentRecord: record });
  forward.mockResolvedValue({ sessionId: 's', localPort: 5000 });
  render(page());
  expect(forward).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  await press('Start forward');
  expect(forward).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resourceId: 'web', remotePort: 81 }));
  expect(done).toHaveBeenCalledWith();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('is over when the person closes it, and nothing was forwarded', async () => {
  shows({ currentRecord: record });
  render(page());
  await press('Cancel');
  expect(done).toHaveBeenCalledWith();
  expect(forward).not.toHaveBeenCalled();
});

it.each([
  ['the Service is gone', { state: { kind: 'empty' } } as const, 'Service web not found'],
  ['it finds no Pods by labels any more', { currentRecord: hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { ports: [{ port: 81 }] } }, undefined, 'k8s:/services') }, 'This Service has no selector labels to find its pods.'],
  ['it lost the port', { currentRecord: hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { selector: { app: 'web' }, ports: [{ port: 80 }] } }, undefined, 'k8s:/services') }, 'This Service declares no TCP port to forward.'],
])('says so when %s', (_, view, why) => {
  shows(view);
  render(page());
  expect(done).toHaveBeenCalledExactlyOnceWith(why);
});

it('looks at the record of the press, and forwards nothing of what is somebody else\'s', () => {
  shows({ currentRecord: record });
  render(<ServiceForward plugin="kubernetes" connection="work" panel={{ logs: { open: vi.fn() }, ports: { forward } }} namespace="shop" name="web" port={81} stranger={() => 'belongs to bank/payments'} done={done} />);
  expect(done).toHaveBeenCalledExactlyOnceWith('Service web belongs to bank/payments');
  expect(screen.queryByRole('dialog')).toBeNull();
});
