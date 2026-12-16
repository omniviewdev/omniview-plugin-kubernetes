import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useResourceSchema } from './useResourceSchema';

// A host that predates `useBinding` hands the bundle an entry without the name.
vi.mock('@omniviewdev/runtime/ui/v2', async (importOriginal) => ({ ...await importOriginal<typeof runtime>(), useBinding: undefined }));

const target: runtime.ResolvedResourceTarget = {
  targetId: 'target-1',
  target: { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:test', type: 'k8s:/pods', representation: 'kubernetes.object.v1/v1', scope: [] },
  authority: { continuity: 'connectionLocal', limitations: [] },
  catalogRevision: 'catalog-1',
};

it('offers no schema assistance on a host without useBinding, and says so only to an editor that asked for one', () => {
  expect(renderHook(() => useResourceSchema('kubernetes', target)).result.current).toEqual({ kind: 'unavailable' });
  expect(renderHook(() => useResourceSchema('kubernetes', undefined)).result.current).toEqual({ kind: 'idle' });
});
