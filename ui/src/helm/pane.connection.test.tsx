import type { PaneContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { helmPane } from './pane';

// Which connection the pane reads, with the plugin's own choice of it (`pane.test.tsx` stands in for that choice).
vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({
  ...await original<typeof runtime>(),
  useConnections: vi.fn(),
  useBinding: vi.fn(() => ({ data: undefined, generation: 0, state: { phase: 'idle' } })),
}));

afterEach(cleanup);

it('reads the releases of no other connection where the route names one that is not in the kubeconfig any more', () => {
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: 'dev-54c660ecd1', name: 'dev' }], isPending: false } } as never);
  const context = { plugin: 'kubernetes', route: { page: 'pods', connection: 'prod-0123456789', params: {} }, open: ['helm-cluster'], pane: 'helm' } as unknown as PaneContextV1;
  renderHook(() => helmPane.useTree!(context));
  expect(vi.mocked(runtime.useBinding).mock.calls.filter(([binding]) => binding !== undefined)).toEqual([]);
});
