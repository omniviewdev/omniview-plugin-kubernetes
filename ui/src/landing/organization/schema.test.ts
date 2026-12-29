import { describe, expect, it } from 'vitest';

import { bytesOf } from '../../saved/document';

import { admit, collapseConnections, documentOf, EMPTY, LIMITS, movedPast, operations, pin, pinAll, refusal, REFUSED, UNREADABLE, unpin, type Operation, type OrganizationV1 } from './schema';

// What a stored value is allowed to be before anything draws it or writes over it (its SHAPE), what the operations make of an organization, and what binds the writer (the LIMITS): no page, no host.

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
const keys = (count: number): string[] => Array.from({ length: count }, (_, index) => `connection-${String(index)}`);
/** A document of these pins and a member this build does not know, which is as long as makes the whole JSON text `bytes` bytes. */
const sized = (pins: readonly string[], bytes: number): OrganizationV1 => {
  const bare = bytesOf(documentOf(ready({ version: 1, pins, filler: '' })));
  return ready({ version: 1, pins, filler: 'x'.repeat(bytes - bare) });
};

describe('admission of what the store holds', () => {
  it('reads nothing stored as an empty organization that may be written, and a document of this version as it says: the pins once each in their order, what it does not know carried, an item that is not a key kept and not shown', () => {
    expect(admit(undefined)).toEqual({ kind: 'ready', organization: EMPTY });
    expect(ready({ version: 1 })).toMatchObject({ version: 1, pins: [], items: [], carried: {} });

    const folders = [{ id: 'f1', name: 'Production', members: ['a'] }];
    const read = ready({ version: 1, pins: ['b', 'a', 'b'], folders, home: { sections: [] } });
    expect(read.pins).toEqual(['b', 'a']);
    expect(read.items).toEqual(['b', 'a', 'b']);
    expect(read.carried).toEqual({ folders, home: { sections: [] } });

    // An item that is not a key (a number, a null, an object, an empty text, a list, a boolean) is no pin, and is kept as it was, where it was.
    const odd = [7, null, { x: ['deep'] }, '', ['n'], true];
    const withOdd = ready({ version: 1, pins: ['a', ...odd, 'b'] });
    expect(withOdd.pins).toEqual(['a', 'b']);
    expect(documentOf(withOdd)).toEqual({ version: 1, pins: ['a', ...odd, 'b'] });
  });

  it('fails closed on a version after this one, whatever else the document says, and on a document that is not the shape of this version', () => {
    // A later version is not interpreted, even when it looks like this one or is broken.
    expect(unreadable({ version: 2, pins: ['a'] })).toBe('newer');
    expect(unreadable({ version: 99, pins: 'garbage' })).toBe('newer');
    // Not a document, not this version, or a `pins` that is there and is no list.
    for (const value of [null, [], 'text', 7, true, {}, { pins: ['a'] }, { version: '1', pins: [] }, { version: 0, pins: [] }, { version: -1 }, { version: 1.5 }, { version: null }]) {
      expect(unreadable(value)).toBe('malformed');
    }
    for (const pins of [null, 'a', {}, 7, true]) {
      expect(unreadable({ version: 1, pins })).toBe('malformed');
    }
    // Each reason has its one sentence.
    expect(Object.keys(UNREADABLE).sort()).toEqual(['malformed', 'newer']);
  });

  it('checks the shape and not the limits: a count, a key and a size past what a writer may write are read as they are, and shown', () => {
    expect(ready({ version: 1, pins: keys(LIMITS.pins + 500) }).pins).toHaveLength(LIMITS.pins + 500);
    expect(ready({ version: 1, pins: ['k'.repeat(LIMITS.key * 3)] }).pins).toEqual(['k'.repeat(LIMITS.key * 3)]);
    expect(ready({ version: 1, pins: ['a'], filler: 'x'.repeat(LIMITS.bytes * 2) }).pins).toEqual(['a']);
  });
});

describe('the operations', () => {
  it('pin puts a connection after the ones pinned, once; unpin takes every copy of it away; neither changes what it was given, and neither does anything to what is not theirs to change', () => {
    const none = ready(undefined);
    const north = made(pin('north'), none);
    const both = made(pin('south'), north);
    expect(both.pins).toEqual(['north', 'south']);
    expect(none.pins).toEqual([]);
    // Pinned already, or not pinned: the organization itself comes back, which is how a caller knows there is nothing to write.
    expect(pin('north')(both)).toBe(both);
    expect(unpin('west')(both)).toBe(both);
    expect(made(unpin('north'), both).pins).toEqual(['south']);
    expect(made(unpin('a'), ready({ version: 1, pins: ['a', 'b', 'a'] })).items).toEqual(['b']);
  });

  it('pinAll pins what it is given after the ones pinned, in its order and once each, in one change; one pinned already keeps its place, and a key a writer may not write refuses them all', () => {
    const start = ready({ version: 1, pins: ['b', 'a'] });
    expect(made(pinAll(['c', 'a', 'd', 'c']), start).items).toEqual(['b', 'a', 'c', 'd']);
    expect(pinAll(['a', 'b'])(start)).toBe(start);
    expect(pinAll(['x', ''])(start)).toBe(REFUSED.key);
  });

  it('collapses the Connections card by one member, `connectionsCollapsed`, and nothing else; any other value of it reads as open and stays until the person collapses', () => {
    const stored = { version: 1, pins: ['a', 7], later: { deep: [1] } };
    const start = ready(stored);
    const closed = made(collapseConnections(true), start);
    expect([start.collapsed, closed.collapsed, documentOf(closed)]).toEqual([false, true, { ...stored, connectionsCollapsed: true }]);
    expect([collapseConnections(true)(closed) === closed, collapseConnections(false)(start) === start]).toEqual([true, true]);
    expect(documentOf(made(collapseConnections(false), closed))).toEqual(stored);
    const odd = ready({ ...stored, connectionsCollapsed: 'yes' });
    expect([odd.collapsed, collapseConnections(false)(odd) === odd, documentOf(made(collapseConnections(true), odd)).connectionsCollapsed]).toEqual([false, true, true]);
  });

  it('moves an item without losing or adding any, whatever the list (readable items among what this build cannot read) and the move, and a move made twice is made once', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const bag = (list: readonly unknown[]) => list.map((item) => JSON.stringify(item)).sort();
    for (let round = 0; round < 300; round += 1) {
      const slots = Array.from({ length: 2 + random(7) }, (_, at) => (random(3) === 0 ? { stored: ['broken', null, 7][random(3)] } : { id: `i${String(at)}`, stored: { id: `i${String(at)}` } }));
      const [stored, items] = [slots.map((slot) => slot.stored), slots.flatMap((slot) => ('id' in slot ? [{ id: slot.id, stored: slot.stored }] : []))];
      const ids = [...items.map(({ id }) => id), 'gone'];
      const [id, way, next] = [ids[random(ids.length)] ?? '', random(2) === 0 ? 'up' : 'down', ids[random(ids.length)] ?? ''] as const;
      const once = movedPast(stored, items, id, way, next) ?? stored;
      expect([bag(once), movedPast(once, items, id, way, next)]).toEqual([bag(stored), undefined]);
    }
  });

  it('returns every member it does not know unchanged, at the depth it was found, and every item that is not a key where it was, through every operation there is', () => {
    const unknown = {
      folders: [{ id: 'f1', name: 'Production', members: ['a'], rules: { mode: 'all', items: [{ field: 'platform', value: null }] } }],
      identities: { a: { tags: ['prod', 'ünï€ode ☃'], note: 'say "hello" \\ back' } },
      home: { sections: [{ id: 'connections', collapsed: false }] },
      deep: [[[{ a: [1, 2, { b: null }] }]]],
      number: 1.5,
      flag: false,
      nothing: null,
    };
    const opaque = [7, null, { x: ['deep', { y: null }] }, '', ['n'], true];
    const stored = { version: 1, pins: ['a', ...opaque, 'b'], ...unknown };
    const cases: Record<string, ReadonlyArray<readonly [Operation, readonly unknown[], Record<string, unknown>?]>> = {
      pin: [
        [pin('new'), ['a', ...opaque, 'b', 'new']],
        [pin('a'), ['a', ...opaque, 'b']],
      ],
      pinAll: [[pinAll(['a', 'new', 'newer']), ['a', ...opaque, 'b', 'new', 'newer']]],
      unpin: [
        [unpin('a'), [...opaque, 'b']],
        [unpin('absent'), ['a', ...opaque, 'b']],
      ],
      collapseConnections: [[collapseConnections(true), ['a', ...opaque, 'b'], { connectionsCollapsed: true }]],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, pins, extra] of samples) {
        const written = JSON.parse(JSON.stringify(documentOf(made(operation, ready(stored))))) as unknown;
        expect(written).toStrictEqual({ version: 1, pins, ...unknown, ...extra });
      }
    }
  });

  it('writes only a key it could read back, whatever the text: its JSON text, without the quotes, is at most 96 bytes', () => {
    expect(pin('')(EMPTY)).toBe(REFUSED.key);
    // Each of these is exactly 94 to 96 bytes of JSON text: an escape is more than the character it stands for, a euro sign is three bytes and an emoji four.
    for (const text of ['k'.repeat(96), '€'.repeat(32), '\u0001'.repeat(16), '"'.repeat(48), '😀'.repeat(24)]) {
      expect(bytesOf(text) - 2).toBeLessThanOrEqual(LIMITS.key);
      expect(typeof pin(text)(EMPTY)).toBe('object');
    }

    // And one more of each is refused.
    for (const text of ['k'.repeat(97), '€'.repeat(33), '\u0001'.repeat(17), '"'.repeat(49), '😀'.repeat(25)]) {
      expect(pin(text)(EMPTY)).toBe(REFUSED.key);
    }

    // What it makes is read back as it was made.
    expect(ready(documentOf(made(pin('k'.repeat(96)), EMPTY))).pins).toEqual(['k'.repeat(96)]);
  });
});

describe('the limits bind the writer', () => {
  it('refuses a pin past 1,024 connections and allows the one that reaches it; the cap counts the connections pinned, each once, and not the items stored', () => {
    const almost = ready({ version: 1, pins: keys(LIMITS.pins - 1) });
    const full = made(pin('last'), almost);
    expect(full.pins).toHaveLength(LIMITS.pins);
    expect(refusal(almost, full)).toBeUndefined();
    expect(refusal(full, made(pin('one-more'), full))).toBe(REFUSED.pins);

    // 1,224 items of five connections are five pins: one more is allowed. 1,024 connections listed twice are 1,024 pins: one more is not.
    const repeated = ready({ version: 1, pins: Array.from({ length: LIMITS.pins + 200 }, (_, index) => `connection-${String(index % 5)}`) });
    expect(repeated.pins).toHaveLength(5);
    expect(refusal(repeated, made(pin('new'), repeated))).toBeUndefined();
    const twice = ready({ version: 1, pins: [...keys(LIMITS.pins), ...keys(LIMITS.pins)] });
    expect(refusal(twice, made(pin('new'), twice))).toBe(REFUSED.pins);
  });

  it('allows what leaves the count no larger than it was, past the cap already (a later build, an older one or another tool took it there): unpinning is how a person gets out; pinning more is not', () => {
    const past = ready({ version: 1, pins: keys(LIMITS.pins + 100) });
    expect(refusal(past, made(unpin('connection-0'), past))).toBeUndefined();
    expect(refusal(past, past)).toBeUndefined();
    expect(refusal(past, made(pin('more'), past))).toBe(REFUSED.pins);
  });

  it('refuses a write that passes 256 KiB of JSON text and allows one that reaches it: the size is in bytes, and not in characters', () => {
    // `pin('b')` adds `,"b"`: four bytes.
    const fits = sized(['a'], LIMITS.bytes - 4);
    expect(bytesOf(documentOf(made(pin('b'), fits)))).toBe(LIMITS.bytes);
    expect(refusal(fits, made(pin('b'), fits))).toBeUndefined();
    const tight = sized(['a'], LIMITS.bytes - 3);
    expect(bytesOf(documentOf(made(pin('b'), tight)))).toBe(LIMITS.bytes + 1);
    expect(refusal(tight, made(pin('b'), tight))).toBe(REFUSED.bytes);

    // 90,000 euro signs are 270,000 bytes of JSON text and fewer than 90,100 characters of it.
    const wide = ready({ version: 1, pins: ['a'], filler: '€'.repeat(90_000) });
    expect(JSON.stringify(documentOf(wide)).length).toBeLessThan(LIMITS.bytes);
    expect(bytesOf(documentOf(wide))).toBeGreaterThan(LIMITS.bytes);
    expect(refusal(wide, made(pin('b'), wide))).toBe(REFUSED.bytes);
  });

  it('allows what leaves the size no larger than it was, past the cap already: smaller, or as it is; larger is refused', () => {
    const big = sized(['a', 'b'], LIMITS.bytes + 1_000);
    expect(bytesOf(documentOf(big))).toBe(LIMITS.bytes + 1_000);
    expect(refusal(big, made(unpin('a'), big))).toBeUndefined();
    expect(refusal(big, big)).toBeUndefined();
    expect(refusal(big, made(pin('c'), big))).toBe(REFUSED.bytes);
  });

  it('keeps the document this build writes far under the cap, whatever the pins: the worst case, derived from the limits, fits', () => {
    // The most pins of the longest keys: each key is `LIMITS.key` bytes of JSON text, between two quotes, and a comma follows each but the last.
    const worst = ready({ version: 1, pins: Array.from({ length: LIMITS.pins }, (_, index) => String(index).padStart(LIMITS.key, 'k')) });
    const derived = bytesOf({ version: 1, pins: [] }) + LIMITS.pins * (LIMITS.key + 2) + (LIMITS.pins - 1);
    expect(bytesOf(documentOf(worst))).toBe(derived);
    expect(derived).toBeLessThanOrEqual(0.85 * LIMITS.bytes);
    // And no key a writer may write is dearer than that: a key of the longest text in any form (a euro sign, an escape, a quote, an emoji) is the same 96 bytes.
    for (const text of ['€'.repeat(31) + 'kkk', '\u0001'.repeat(15) + 'kkkkkk', '"'.repeat(48), '😀'.repeat(24)]) {
      expect(bytesOf(text) - 2).toBe(LIMITS.key);
    }
  });
});
