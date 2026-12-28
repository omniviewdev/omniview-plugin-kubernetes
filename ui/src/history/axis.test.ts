import { MICROS, observedBandsOf, parseInstant } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { stripOf, whereAt } from './axis';
import { POD, at } from './testing';

// What the Topology tab's time strip is drawn for, put together from the clock and the start of the history, and what its stretches say of one instant. The arithmetic itself is the kit's and is tested there.

const START = at('2026-12-01T00:00:00Z');
const NOW = at('2026-12-05T12:00:00Z');
const RANGE = { from: at('2026-12-02T00:00:00Z'), to: at('2026-12-04T00:00:00Z') };
const GAP = { from: at('2026-12-03T00:00:00Z'), to: at('2026-12-03T06:00:00Z') };
const count = (instant: string): bigint => parseInstant(instant) ?? 0n;

describe('what the strip is drawn for', () => {
  it('is the last day, in quarters of an hour, when the history is older than a day and the person chose a day, offering the day and all of it', () => {
    const strip = stripOf('24h', NOW, START);

    expect(strip.presets).toEqual(['24h', 'all']);
    expect(strip.preset).toBe('24h');
    expect(strip.range).toEqual({ from: String(count(NOW) - MICROS.day), to: NOW });
    expect(strip.bucketMinutes).toBe(15);
    expect(strip.start).toBe(count(START));
  });

  it('is all of the history, with a lead-in before it, when the preset chosen is longer than the history holds, and the choice is not lost: it is offered again when the history is older', () => {
    const young = stripOf('7d', NOW, START);
    const old = stripOf('7d', NOW, at('2026-11-01T00:00:00Z'));

    expect(young.preset).toBe('all');
    expect(count(young.range.from)).toBeLessThan(count(START));
    expect(young.range.to).toBe(NOW);
    expect(old.preset).toBe('7d');
    expect(old.range.from).toBe(String(count(NOW) - 7n * MICROS.day));
  });

  it('is a day when the start of the history is not known, with every preset offered', () => {
    const strip = stripOf('24h', NOW, '');

    expect(strip.presets).toEqual(['24h', '7d', 'all']);
    expect(strip.start).toBeUndefined();
    expect(strip.range.from).toBe(String(count(NOW) - MICROS.day));
  });
});

describe('what the stretches say of an instant', () => {
  const bands = observedBandsOf({ coverage: { populations: [{ population: { type: POD }, gaps: [GAP] }], truncation: { truncated: false } }, range: RANGE, recordStart: count(START), kindName: (type) => type });

  it('is the stretch it is in, and unknown for an instant no stretch covers or a strip that is not known', () => {
    expect(whereAt(bands, at('2026-12-03T03:00:00Z'))).toBe('not-observed');
    expect(whereAt(bands, at('2026-12-02T12:00:00Z'))).toBe('observed');
    expect(whereAt(bands, at('2026-12-09T00:00:00Z'))).toBe('unknown');
    expect(whereAt(undefined, at('2026-12-03T03:00:00Z'))).toBe('unknown');
    expect(whereAt(bands, 'not an instant')).toBe('unknown');
  });
});
