import type * as Runtime from '@omniviewdev/runtime/ui/v1';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { CustomPageContextV1 } from '../contract/v1';
import { hostOf, viewOf } from '../landing/testing';

import { DISCOVERED_PAGE } from './catalog';
import { discoveredPage } from './page';

const native = vi.hoisted(() => ({
  phase: 'disconnected' as Runtime.ConnectionReadinessPhase,
  catalogError: null as Error | null,
  connect: vi.fn(async () => {}),
  refetch: vi.fn(async () => {}),
}));

vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => ({
  ...await importActual<typeof Runtime>(),
  useConnections: () => ({ connections: { data: [{ id: 'test-connection', name: 'Test' }], isPending: false } }),
  useConnectionReadiness: () => ({ phase: native.phase, connect: native.connect, retry: native.connect }),
  useResourceTypes: () => ({ resourceTypes: { error: native.catalogError, refetch: native.refetch } }),
}));

it('starts the connection before the custom type can be discovered and offers retry on a catalog failure', () => {
  const { Body } = discoveredPage;
  const context = {
    plugin: 'kubernetes',
    route: { page: DISCOVERED_PAGE, connection: 'test-connection', params: { type: 'k8s:monitoring.coreos.com/prometheuses', name: 'monitor' } },
    connections: hostOf(viewOf()).connections,
    setParams: vi.fn(),
  } satisfies CustomPageContextV1;
  const view = render(<Body context={context} />);
  expect(screen.getByRole('status', { name: 'Loading Custom resources' })).toBeInTheDocument();
  expect(native.connect).toHaveBeenCalledOnce();

  native.phase = 'connected';
  native.catalogError = new Error('catalog failed');
  view.rerender(<Body context={{ ...context }} />);
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load Custom resources");
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(native.refetch).toHaveBeenCalledOnce();
});
