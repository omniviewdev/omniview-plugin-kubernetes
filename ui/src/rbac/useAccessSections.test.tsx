import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { useBoundSections } from './useAccessSections';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// The Bound to card is bound to and drawn from `record`, the object the page is authorized to read at its current version, and never from `shown`, the display data the page keeps while it reads again.

const binding = vi.mocked(runtime.useBinding);
const role = hostRecord({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'read', namespace: 'team', uid: 'u1' } }, 'row:read', 'k8s:rbac.authorization.k8s.io/roles');
const idle = { phase: 'idle', freshness: 'stale', coverage: 'unknown', source: { owner: 'graph', key: 'k' } } as runtime.DataState;

beforeEach(() => {
  binding.mockReset();
  binding.mockReturnValue({ data: undefined, state: idle, generation: 0, refresh: vi.fn(async () => undefined) } as never);
});
afterEach(cleanup);

describe('the Bound to card of a role', () => {
  it('binds the graph to the record the page may read, and draws nothing from the shown record alone', () => {
    const { result } = renderHook(() => useBoundSections({ history: undefined, pluginID: 'kubernetes', shown: role, record: undefined, target: undefined }));

    expect(binding).toHaveBeenLastCalledWith(undefined);
    expect(result.current.sections).toEqual([]);
  });

  it('is drawn, and bound, once the page holds the record', () => {
    const { result } = renderHook(() => useBoundSections({ history: undefined, pluginID: 'kubernetes', shown: role, record: role, target: undefined }));

    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'graph', read: 'neighbourhood', request: expect.objectContaining({ target: expect.objectContaining({ reference: role.record.reference }) }) }));
    expect(result.current.sections).toHaveLength(1);
  });
});
