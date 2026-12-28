import { describe, expect, it } from 'vitest';

import { clearedOf, followedOf } from './recording';
import { CONFIG_MAP, DEPLOYMENT, POD, at, infoOf, recordedOf } from './testing';

// What the host says it records decides whether a tab is offered: a kind it follows, and no other.

describe('which kinds the host follows', () => {
  it.each(['recording', 'starting', 'interrupted'] as const)('follows a kind the host says is %s, and says how', (state) => {
    const info = infoOf([recordedOf(POD, { state, partial: true })]);

    expect(followedOf(info, POD)).toEqual({ state, details: 'recorded', partial: true, connected: true });
  });

  it.each(['stopped', 'noEnvironment', 'overLimit', 'unsupportedScope'] as const)('does not follow a kind the host says is %s', (state) => {
    expect(followedOf(infoOf([recordedOf(POD, { state })]), POD)).toBeUndefined();
  });

  it('does not follow a kind the host does not list, whatever it lists', () => {
    expect(followedOf(infoOf([recordedOf(POD)]), DEPLOYMENT)).toBeUndefined();
  });

  it('follows nothing when the history cannot serve the connection, or says nothing of what it records', () => {
    expect(followedOf(infoOf([recordedOf(POD)], { available: false, reason: 'file' }), POD)).toBeUndefined();
    expect(followedOf({ available: true, historyStart: '', neighbourhoodDepth: 2 }, POD)).toBeUndefined();
  });

  it('says a kind that records identity and relationships only is sensitive, and that the connection is not connected when it is not', () => {
    const info = infoOf([recordedOf(CONFIG_MAP, { details: 'sensitive' })], { recording: { connected: false, environment: true, types: [recordedOf(CONFIG_MAP, { details: 'sensitive' })], unrecordedRelationships: [] } });

    expect(followedOf(info, CONFIG_MAP)).toMatchObject({ details: 'sensitive', connected: false });
  });

  it('says a kind is being cleared whatever state the host lists it in while it says the connection\'s history is, and when the history was cleared', () => {
    const types = [recordedOf(POD, { state: 'starting' })];
    const cleared = at('2026-12-05T10:00:00Z');
    const clearing = infoOf(types, { recording: { connected: true, environment: false, cleared, clearing: true, types, unrecordedRelationships: [] } });

    expect(followedOf(clearing, POD)).toMatchObject({ state: 'clearing', connected: true });
    expect(clearedOf(clearing)).toBe(cleared);
    expect(followedOf(infoOf(types), POD)).toMatchObject({ state: 'starting' });
    expect(clearedOf(infoOf(types))).toBe('');
  });
});
