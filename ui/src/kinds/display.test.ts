import { describe, expect, it } from 'vitest';

import { refCell, stateCell } from './display';

describe('stateCell', () => {
  it('draws Pending work with the clock and work under way with the loader', () => {
    expect(stateCell({ word: 'Pending', role: 'progress' }, 'No state')).toEqual({ kind: 'status', label: 'Pending', role: 'progress', queued: true });
    expect(stateCell({ word: 'ContainerCreating', role: 'progress', tip: 'pulling' }, 'No state')).toEqual({ kind: 'status', label: 'ContainerCreating', role: 'progress', tip: 'pulling' });
  });

  it('is a dash that says why with no state', () => {
    expect(stateCell(undefined, 'No state')).toEqual({ kind: 'none', reason: 'No state' });
  });
});

describe('refCell', () => {
  const ref = { kind: 'ReplicaSet', name: 'web', namespace: 'shop' };

  it('carries where the reference goes, and is plain text where the plugin has no page', () => {
    expect(refCell(ref, 'web', 'none', () => ({ page: 'replicaset', params: { name: 'web' } }))).toEqual({ kind: 'ref', text: 'web', to: { page: 'replicaset', params: { name: 'web' } } });
    expect(refCell(ref, 'web', 'none', () => undefined)).toEqual({ kind: 'ref', text: 'web' });
    expect(refCell(undefined, undefined, 'none', undefined)).toEqual({ kind: 'none', reason: 'none' });
  });
});
