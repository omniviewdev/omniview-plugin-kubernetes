import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import * as read from './detail/useKindObject';
import { hostRecord } from './testing';
import { WorkloadTask, type WorkloadTaskProps } from './workloadTask';

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...await importActual<typeof runtime>(), runAction: vi.fn() }));
vi.mock('./detail/useKindObject', () => ({ useKindObject: vi.fn() }));
const runAction = vi.mocked(runtime.runAction), useKindObject = vi.mocked(read.useKindObject);
afterEach(() => { vi.clearAllMocks(); });

const record = { ...hostRecord({ metadata: { name: 'web', namespace: 'shop' }, status: { replicas: 1 } }, undefined, 'k8s:apps/deployments'), route: { connection: 'work' } };
const shows = (view: Partial<read.KindObjectView>) => { useKindObject.mockReturnValue({ state: { kind: 'loading' }, currentRecord: undefined, ...view } as read.KindObjectView); };
const open = vi.fn(), done = vi.fn();
const task = (more: Partial<WorkloadTaskProps>) => <StrictMode><WorkloadTask plugin="kubernetes" connection="work" scope="work" panel={{ logs: { open } }} task="logs" kind="Deployment" namespace="shop" name="web" done={done} {...more} /></StrictMode>;

it('waits for the workload, opens its logs once, and is over', () => {
  shows({});
  const { rerender } = render(task({}));
  expect(done).not.toHaveBeenCalled();
  shows({ currentRecord: record });
  rerender(task({}));
  rerender(task({}));
  expect(open).toHaveBeenCalledTimes(1);
  expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
});

it('asks the host for one restart of the object that is there now, and says why there was none', async () => {
  shows({ currentRecord: record });
  runAction.mockResolvedValue({ status: 'error', code: 'FORBIDDEN', message: 'No access.' });
  await act(async () => { render(task({ task: 'restart' })); });
  expect(runAction).toHaveBeenCalledTimes(1);
  expect(runAction.mock.calls[0]![0].request).toMatchObject({ action: 'restart', reference: record.record.reference, route: { connection: 'work' } });
  expect(done).toHaveBeenCalledExactlyOnceWith('Deployment web not restarted: No access');
});

// Of the two restarts that a workload has, this one follows its rollout, so that Activity says how it goes and how it ends.
it.each([['Deployment', 'k8s:apps/deployments'], ['StatefulSet', 'k8s:apps/statefulsets'], ['DaemonSet', 'k8s:apps/daemonsets']] as const)('has the host run and follow the restart of a %s, and is over when it began', async (kind, type) => {
  const found = { ...hostRecord({ metadata: { name: 'web', namespace: 'shop' } }, undefined, type), route: { connection: 'work' } };
  shows({ currentRecord: found });
  runAction.mockResolvedValue({ status: 'ok', value: runtime.jsonToValue(null), activityId: 'run-1' });
  await act(async () => { render(task({ task: 'restart', kind })); });
  expect(runAction.mock.calls.map(([{ request }]) => request)).toEqual([{ action: 'restart', reference: found.record.reference, route: { connection: 'work' }, input: runtime.jsonToValue({}) }]);
  expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
});

it('takes the no of a person for no failure', async () => {
  shows({ currentRecord: record });
  runAction.mockResolvedValue({ status: 'denied' });
  await act(async () => { render(task({ task: 'restart' })); });
  expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
});

it.each([['empty', 'Deployment web not found'], ['denied', 'No access to Deployment web'], ['failed', 'Deployment web could not be read']] as const)('ends when the read is %s, and does nothing', (kind, why) => {
  shows({ state: { kind } });
  render(task({ task: 'restart' }));
  expect(runAction).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledExactlyOnceWith(why);
});

it.each(['logs', 'restart'] as const)('looks at the record of the press again, and does no %s of what is somebody else\'s', (what) => {
  shows({ currentRecord: record });
  const stranger = vi.fn(() => 'belongs to bank/payments');
  render(task({ task: what, stranger }));
  expect(stranger).toHaveBeenCalledWith(record.record.body);
  expect(open).not.toHaveBeenCalled();
  expect(runAction).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledExactlyOnceWith('Deployment web belongs to bank/payments');
});

it('restarts no paused Deployment', () => {
  shows({ currentRecord: hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { paused: true } }, undefined, 'k8s:apps/deployments') });
  render(task({ task: 'restart' }));
  expect(runAction).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledExactlyOnceWith('Deployment web is paused');
});

it('ends when a read is refused beside an object that is kept, and when none ever ends', () => {
  shows({ state: { kind: 'loaded' }, failure: { kind: 'denied' } });
  const { unmount } = render(task({}));
  expect(done).toHaveBeenCalledExactlyOnceWith('Deployment web could not be read');
  unmount();
  done.mockClear();
  vi.useFakeTimers();
  shows({});
  render(task({}));
  act(() => { vi.runAllTimers(); });
  expect(done).toHaveBeenCalledExactlyOnceWith('Deployment web did not answer');
  vi.useRealTimers();
});
