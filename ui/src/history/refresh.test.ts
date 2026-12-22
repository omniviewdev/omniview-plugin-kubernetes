import { parseInstant } from '@omniviewdev/kit';
import { sameNeighbourhood, settledMillis } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { COVERAGE, DEPLOYMENT_REFERENCE, POD_REFERENCE, REPLICA_SET, at, neighbourhoodOf, referenceOf } from './testing';

const SET = referenceOf(REPLICA_SET, 'web-7d');
const POD_NODE = { reference: POD_REFERENCE, depth: 0 } as const;
const SET_NODE = { reference: SET, depth: -1 } as const;
const REMOVED_SET_NODE = { reference: SET, depth: -1, state: 'removed' } as const;
const OWNS = { source: 1, target: 0, type: 'owns' } as const;

describe('whether a read says what the last said', () => {
  it('does for the same answer, and for one that differs only in the instant it is complete up to, which moves with every read', () => {
    const first = neighbourhoodOf([POD_NODE, SET_NODE], [OWNS], { settled: at('2026-12-05T00:00:00Z') });
    const second = neighbourhoodOf([POD_NODE, SET_NODE], [OWNS], { settled: at('2026-12-05T00:00:30Z') });

    expect(sameNeighbourhood(first, first)).toBe(true);
    expect(sameNeighbourhood(first, second)).toBe(true);
    expect(sameNeighbourhood(neighbourhoodOf([POD_NODE, SET_NODE], [OWNS]), second)).toBe(true);
  });

  it.each([
    ['a resource more', neighbourhoodOf([POD_NODE, SET_NODE, { reference: DEPLOYMENT_REFERENCE, depth: -2 }], [OWNS])],
    ['a resource in another state', neighbourhoodOf([POD_NODE, REMOVED_SET_NODE], [OWNS])],
    ['a relationship less', neighbourhoodOf([POD_NODE, SET_NODE], [])],
    ['a relationship that has ended', neighbourhoodOf([POD_NODE, SET_NODE], [{ ...OWNS, to: at('2026-12-05T00:00:00Z') }])],
    ['a stretch that was not observed', neighbourhoodOf([POD_NODE, SET_NODE], [OWNS], { coverage: { ...COVERAGE, partial: true } })],
    ['a cut', neighbourhoodOf([POD_NODE, SET_NODE], [OWNS], { truncation: { truncated: true, causes: [] } })],
  ])('does not for an answer with %s', (_, other) => {
    expect(sameNeighbourhood(neighbourhoodOf([POD_NODE, SET_NODE], [OWNS]), other)).toBe(false);
  });
});

describe('what an answer is complete up to', () => {
  it('is the instant it names, in milliseconds', () => {
    expect(settledMillis(neighbourhoodOf([POD_NODE], [], { settled: at('2026-12-05T00:00:30Z') }), { parseInstant })).toBe(Date.parse('2026-12-05T00:00:30Z'));
    expect(settledMillis({ settled: '1796428500123456' }, { parseInstant })).toBe(1_796_428_500_123);
  });

  it('is nothing when the host names none, and is never the clock', () => {
    expect(settledMillis(neighbourhoodOf([POD_NODE]), { parseInstant })).toBeUndefined();
    expect(settledMillis(neighbourhoodOf([POD_NODE], [], { settled: '' }), { parseInstant })).toBeUndefined();
  });
});
