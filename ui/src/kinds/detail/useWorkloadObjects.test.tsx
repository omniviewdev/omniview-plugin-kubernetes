import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useWorkloadObjects } from './useWorkloadObjects';

// What a workload's page can tell of its Pods: every list it needs has to have answered, and one that is refused is named.

const lists = vi.hoisted(() => ({ phases: {} as Record<string, string> }));
vi.mock('../useKindRows', () => ({
  useKindSource: (kind: { readonly type: string }, { connectionID }: { readonly connectionID: string | undefined }) => {
    const phase = connectionID === undefined ? 'idle' : lists.phases[kind.type] ?? 'ready';
    return { collection: { data: phase === 'ready' ? [] : undefined, state: { phase } } };
  },
}));

const PODS = 'k8s:/pods';
const SETS = 'k8s:apps/replicasets';
const read = (withSets = true) => renderHook(() => useWorkloadObjects('kubernetes', 'kind-test', 'shop', withSets)).result.current;

describe('the lists a workload page reads', () => {
  it('names the list it may not read, a Deployment\'s ReplicaSets among them', () => {
    lists.phases = { [SETS]: 'denied' };
    expect(read()).toMatchObject({ phase: 'denied', untold: 'ReplicaSets' });
    expect(read(false)).toMatchObject({ phase: 'ready' });

    lists.phases = { [PODS]: 'failed' };
    expect(read()).toMatchObject({ phase: 'failed', untold: 'Pods' });
  });

  it('waits for each of them', () => {
    lists.phases = { [SETS]: 'loading' };
    expect(read()).toMatchObject({ phase: 'reading' });
    expect(read(false)).toMatchObject({ phase: 'ready' });
  });
});
