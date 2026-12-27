import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useWorkloadObjects } from './useWorkloadObjects';

// What a workload's page can tell of its Pods: every list it needs has to have answered, and one that is refused is named.

const lists = vi.hoisted(() => ({ phases: {} as Record<string, string>, held: {} as Record<string, { readonly data: readonly unknown[]; readonly generation: number; readonly coverage?: string }> }));
vi.mock('../useKindRows', () => ({
  useKindSource: (kind: { readonly type: string }, { connectionID }: { readonly connectionID: string | undefined }) => {
    const phase = connectionID === undefined ? 'idle' : lists.phases[kind.type] ?? 'ready';
    const held = lists.held[kind.type];
    return { collection: { data: phase === 'ready' ? [] : undefined, state: { phase, coverage: held?.coverage ?? 'unknown' }, generation: phase === 'ready' ? 1 : 0, ...held } };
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

  it('keeps the rows of the last answer while a list is read again, and shows none of a first read that is under way', () => {
    lists.phases = { [PODS]: 'loading', [SETS]: 'loading' };
    const pods = [{ key: 'pod' }];
    lists.held = { [PODS]: { data: pods, generation: 2 }, [SETS]: { data: [{ key: 'set' }], generation: 2 } };
    expect(read()).toMatchObject({ phase: 'ready', pods });

    // The first rows of a snapshot that is still read are no answer yet: there may be more of them.
    lists.held = { [PODS]: { data: pods, generation: 0 }, [SETS]: { data: pods, generation: 0 } };
    expect(read()).toMatchObject({ phase: 'reading' });

    // A connection that was replaced answers again with the generation it had, and its first rows are a part of them.
    lists.held = { [PODS]: { data: pods, generation: 2, coverage: 'partial' }, [SETS]: { data: pods, generation: 2 } };
    expect(read()).toMatchObject({ phase: 'reading' });

    // A list that was empty, or whose rows were withdrawn, is not said to have none while it is read again.
    lists.held = { [PODS]: { data: [], generation: 2 }, [SETS]: { data: pods, generation: 2 } };
    expect(read()).toMatchObject({ phase: 'reading' });
    lists.held = {};
  });
});
