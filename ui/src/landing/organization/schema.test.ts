import { describe, expect, it } from 'vitest';

import { admit, documentOf, EMPTY, LIMITS, pin, UNREADABLE, unpin, type Operation, type OrganizationV1 } from './schema';

// What a stored value is allowed to be before anything draws it or writes over it, and what the operations make of an organization: no page, no host.

const ready = (value: unknown): OrganizationV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.organization;
};
const unreadable = (value: unknown) => {
  const admitted = admit(value);
  return admitted.kind === 'unreadable' ? admitted.why : 'ready';
};
const made = (operation: Operation, current: OrganizationV1): OrganizationV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};

describe('admission of what the store holds', () => {
  it('reads nothing stored as an empty organization that may be written, and a document of this version as it says: the pins once each, in their order, with the members it does not know carried', () => {
    expect(admit(undefined)).toEqual({ kind: 'ready', organization: EMPTY });
    expect(ready({ version: 1 })).toEqual({ version: 1, pins: [], carried: {} });
    const folders = [{ id: 'f1', name: 'Production', members: ['a'] }];
    expect(ready({ version: 1, pins: ['b', 'a', 'b'], folders, home: { sections: [] } })).toEqual({ version: 1, pins: ['b', 'a'], carried: { folders, home: { sections: [] } } });
  });

  it('fails closed on a version after this one, whatever else the document says, and on whatever is not exactly what this version writes', () => {
    // A later version is not interpreted, even when it looks like this one.
    expect(unreadable({ version: 2, pins: ['a'] })).toBe('newer');
    expect(unreadable({ version: 99, pins: 'garbage' })).toBe('newer');
    // Not a document, not this version, or pins that are not a list of keys.
    for (const value of [null, [], 'text', 7, true, {}, { pins: ['a'] }, { version: '1', pins: [] }, { version: 0, pins: [] }, { version: -1 }, { version: 1.5 }, { version: null }]) {
      expect(unreadable(value)).toBe('malformed');
    }
    for (const pins of [null, 'a', {}, [1], [null], [''], [['a']]]) {
      expect(unreadable({ version: 1, pins })).toBe('malformed');
    }
    // Each reason has its one sentence.
    expect(Object.keys(UNREADABLE).sort()).toEqual(['malformed', 'newer']);
  });

  it('holds to the limits: 1,024 pins of keys of 128 characters are read, one pin more or one character more is not', () => {
    const keys = Array.from({ length: LIMITS.pins }, (_, index) => `connection-${String(index)}`);
    expect(ready({ version: 1, pins: keys }).pins).toHaveLength(LIMITS.pins);
    expect(unreadable({ version: 1, pins: [...keys, 'one-more'] })).toBe('malformed');
    expect(ready({ version: 1, pins: ['k'.repeat(LIMITS.key)] }).pins).toHaveLength(1);
    expect(unreadable({ version: 1, pins: ['k'.repeat(LIMITS.key + 1)] })).toBe('malformed');
  });
});

describe('the operations', () => {
  it('pin puts a connection after the ones pinned, once; unpin takes it away; neither changes what it was given, and neither does anything to what is not theirs to change', () => {
    const none = ready(undefined);
    const north = made(pin('north'), none);
    const both = made(pin('south'), north);
    expect(both.pins).toEqual(['north', 'south']);
    expect(none.pins).toEqual([]);
    // Pinned already, or not pinned: the organization itself comes back, which is how a caller knows there is nothing to write.
    expect(pin('north')(both)).toBe(both);
    expect(unpin('west')(both)).toBe(both);
    expect(made(unpin('north'), both).pins).toEqual(['south']);
  });

  it('carries what it has no meaning for, so that pinning with this build loses no folder and no tag of a later one', () => {
    const later = { version: 1, pins: ['a'], folders: [{ id: 'f' }], identities: { a: { tags: ['prod'] } } };
    const next = made(pin('b'), ready(later));
    expect(documentOf(next)).toEqual({ ...later, pins: ['a', 'b'] });
    expect(documentOf(made(unpin('a'), ready(later)))).toEqual({ ...later, pins: [] });
  });

  it('never makes a document that admission would refuse: a key it cannot read back, or a pin past the limit, is a sentence and not a write', () => {
    const full = ready({ version: 1, pins: Array.from({ length: LIMITS.pins }, (_, index) => `c${String(index)}`) });
    expect(pin('')(EMPTY)).toBe('That connection cannot be pinned.');
    expect(pin('k'.repeat(LIMITS.key + 1))(EMPTY)).toBe('That connection cannot be pinned.');
    expect(pin('one-more')(full)).toBe('You can pin at most 1,024 connections.');
    // What it does make is read back as it was made.
    expect(ready(documentOf(made(pin('k'.repeat(LIMITS.key)), EMPTY))).pins).toEqual(['k'.repeat(LIMITS.key)]);
  });
});
