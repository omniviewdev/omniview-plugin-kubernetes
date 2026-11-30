import { describe, expect, it } from 'vitest';

import { admit, bytesOf, createFolder, documentOf, EMPTY, LIMITS, operations, pin, refusal, REFUSED, setMember, UNREADABLE, unpin, type Operation, type OrganizationV1 } from './schema';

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
    expect(read.carried).toEqual({ home: { sections: [] } });

    // An item that is not a key (a number, a null, an object, an empty text, a list, a boolean) is no pin, and is kept as it was, where it was.
    const odd = [7, null, { x: ['deep'] }, '', ['n'], true];
    const withOdd = ready({ version: 1, pins: ['a', ...odd, 'b'] });
    expect(withOdd.pins).toEqual(['a', 'b']);
    expect(documentOf(withOdd)).toEqual({ version: 1, pins: ['a', ...odd, 'b'] });
  });

  it('reads the folders it can in their order (the name as it is shown, the keys among the members once each) and keeps every item it cannot read where it was: no object, no id, a name with no text, no list of members, a second folder of one id; a `folders` that is no list is not the shape of this version', () => {
    const unread = ['broken', null, { id: 'x', name: 'No members' }, { id: '', name: 'No id', members: [] }, { id: 'y', name: ' \u202E ', members: [] }, { id: 'a', name: 'Same id', members: ['k3'] }];
    const stored = [{ id: 'a', name: '  Prod\u202Euction ', members: ['k1', 7, 'k1', 'k2'], color: 'blue' }, ...unread];
    const read = ready({ version: 1, folders: stored });
    expect(read.folders.map(({ id, name, members }) => [id, name, [...members]])).toEqual([['a', 'Production', ['k1', 'k2']]]);
    expect(documentOf(read)).toEqual({ version: 1, pins: [], folders: stored });
    // No folders stored is no `folders` written.
    expect(documentOf(ready({ version: 1, pins: ['a'] }))).toEqual({ version: 1, pins: ['a'] });
    for (const folders of [null, 'a', {}, 7]) {
      expect(unreadable({ version: 1, folders })).toBe('malformed');
    }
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

  it('returns every member it does not know unchanged, at the depth it was found, and every item that is not a key where it was, through every operation there is', () => {
    const first = { id: 'f1', name: 'Production', members: ['a', 7, null], color: 'blue', rules: { mode: 'all', items: [{ field: 'platform', value: null }] } };
    const unknown = {
      folders: [first, 'broken', { id: 'f2' }],
      identities: { a: { tags: ['prod', 'ünï€ode ☃'], note: 'say "hello" \\ back' } },
      home: { sections: [{ id: 'connections', collapsed: false }] },
      deep: [[[{ a: [1, 2, { b: null }] }]]],
      number: 1.5,
      flag: false,
      nothing: null,
    };
    const opaque = [7, null, { x: ['deep', { y: null }] }, '', ['n'], true];
    const stored = { version: 1, pins: ['a', ...opaque, 'b'], ...unknown };
    const kept = ['a', ...opaque, 'b'];
    const cases: Record<string, ReadonlyArray<readonly [Operation, readonly unknown[], readonly unknown[]?]>> = {
      pin: [
        [pin('new'), [...kept, 'new']],
        [pin('a'), kept],
      ],
      unpin: [
        [unpin('a'), [...opaque, 'b']],
        [unpin('absent'), kept],
      ],
      createFolder: [[createFolder('f3', 'New', 'b'), kept, [...unknown.folders, { id: 'f3', name: 'New', members: ['b'] }]]],
      setMember: [
        [setMember('f1', 'b', true), kept, [{ ...first, members: ['a', 7, null, 'b'] }, 'broken', { id: 'f2' }]],
        [setMember('f1', 'a', false), kept, [{ ...first, members: [7, null] }, 'broken', { id: 'f2' }]],
        [setMember('f1', 'a', true), kept],
      ],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, pins, folders = unknown.folders] of samples) {
        const written = JSON.parse(JSON.stringify(documentOf(made(operation, ready(stored))))) as unknown;
        expect(written).toStrictEqual({ version: 1, pins, ...unknown, folders });
      }
    }
  });

  it('creates a folder after the others, named as a tag is (one line, NFC, no control or bidirectional character, joiners kept) and holding the connection it is given, in one change; an empty name, one over 80 characters and one another folder has, whatever its case or how an accent is spelled, are refused', () => {
    const one = made(createFolder('f1', ' Pay\u202Ements \n team ', 'k1'), EMPTY);
    expect(documentOf(one)).toEqual({ version: 1, pins: [], folders: [{ id: 'f1', name: 'Payments team', members: ['k1'] }] });
    const two = made(createFolder('f2', 'Cafe\u0301 👩\u200D💻'), one);
    expect(two.folders.map(({ name, members }) => [name, members.size])).toEqual([['Payments team', 1], ['Caf\u00E9 👩\u200D💻', 0]]);
    for (const name of ['', ' \u200B ', 'x'.repeat(81)]) {
      expect(createFolder('f3', name)(two)).toBe(REFUSED.name);
    }
    expect(made(createFolder('f3', 'x'.repeat(80)), two).folders).toHaveLength(3);
    for (const name of ['PAYMENTS  team', 'CAFÉ 👩\u200D💻']) {
      expect(createFolder('f3', name)(two)).toBe(REFUSED.duplicate);
    }
    expect(createFolder('f3', 'Fine', '')(two)).toBe(REFUSED.key);
  });

  it('puts a connection in a folder after its members, or takes every copy of it out, changing that folder alone; it does nothing where it is so already and refuses a folder it does not read (not there, or failed admission) and a key a writer may not write', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1', 7, 'k2', 'k1'] }, { id: 'f2', name: 'B', members: [] }, { id: 'bad', name: 'Bad' }] });
    const after = (operation: Operation) => documentOf(made(operation, start));
    expect(after(setMember('f1', 'k3', true))).toMatchObject({ folders: [{ members: ['k1', 7, 'k2', 'k1', 'k3'] }, { members: [] }, { id: 'bad' }] });
    expect(after(setMember('f1', 'k1', false))).toMatchObject({ folders: [{ members: [7, 'k2'] }, { members: [] }, { id: 'bad' }] });
    expect(after(setMember('f2', 'k9', true))).toMatchObject({ folders: [{ members: ['k1', 7, 'k2', 'k1'] }, { members: ['k9'] }, { id: 'bad' }] });
    expect(setMember('f1', 'k2', true)(start)).toBe(start);
    expect(setMember('f2', 'k2', false)(start)).toBe(start);
    for (const id of ['nope', 'bad']) {
      expect(setMember(id, 'k1', true)(start)).toBe(REFUSED.folder);
    }
    expect(setMember('f2', '', true)(start)).toBe(REFUSED.key);
  });

  it('writes only a key it could read back, whatever the text: its JSON text, without the quotes, is at most 128 bytes', () => {
    expect(pin('')(EMPTY)).toBe(REFUSED.key);
    // Each of these is exactly 126 to 128 bytes of JSON text: an escape is more than the character it stands for, a euro sign is three bytes and an emoji four.
    for (const text of ['k'.repeat(128), '€'.repeat(42), '\u0001'.repeat(21), '"'.repeat(64), '😀'.repeat(32)]) {
      expect(bytesOf(text) - 2).toBeLessThanOrEqual(LIMITS.key);
      expect(typeof pin(text)(EMPTY)).toBe('object');
    }

    // And one more of each is refused.
    for (const text of ['k'.repeat(129), '€'.repeat(43), '\u0001'.repeat(22), '"'.repeat(65), '😀'.repeat(33)]) {
      expect(pin(text)(EMPTY)).toBe(REFUSED.key);
    }

    // What it makes is read back as it was made.
    expect(ready(documentOf(made(pin('k'.repeat(128)), EMPTY))).pins).toEqual(['k'.repeat(128)]);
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

  it('refuses a folder past 32 and a connection past 1,024 in one folder, and allows the one that reaches each; past a limit already (another tool took it there) what grows neither is allowed, so a pin or a membership elsewhere still works', () => {
    const folders = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `f${String(index)}`, name: `Folder ${String(index)}`, members: [] }));
    expect([LIMITS.folders, LIMITS.members]).toEqual([32, 1_024]);
    const almost = ready({ version: 1, folders: folders(LIMITS.folders - 1) });
    const full = made(createFolder('last', 'Last'), almost);
    expect(refusal(almost, full)).toBeUndefined();
    expect(refusal(full, made(createFolder('more', 'More'), full))).toBe(REFUSED.folders);
    const past = ready({ version: 1, folders: folders(LIMITS.folders + 5) });
    expect(refusal(past, made(pin('a'), past))).toBeUndefined();
    expect(refusal(past, made(setMember('f1', 'a', true), past))).toBeUndefined();
    expect(refusal(past, made(createFolder('more', 'More'), past))).toBe(REFUSED.folders);

    const keys = (count: number) => Array.from({ length: count }, (_, index) => `k${String(index)}`);
    const near = ready({ version: 1, folders: [{ id: 'a', name: 'A', members: keys(LIMITS.members - 1) }, { id: 'b', name: 'B', members: keys(LIMITS.members + 3) }] });
    const reached = made(setMember('a', 'last', true), near);
    expect(refusal(near, reached)).toBeUndefined();
    expect(refusal(reached, made(setMember('a', 'more', true), reached))).toBe(REFUSED.members);
    expect(refusal(near, made(setMember('b', 'k0', false), near))).toBeUndefined();
    expect(refusal(near, made(setMember('b', 'more', true), near))).toBe(REFUSED.members);
  });

  it('keeps the document this build writes far under the cap, whatever the pins: the worst case, derived from the limits, fits', () => {
    // The most pins of the longest keys: each key is `LIMITS.key` bytes of JSON text, between two quotes, and a comma follows each but the last.
    const worst = ready({ version: 1, pins: Array.from({ length: LIMITS.pins }, (_, index) => String(index).padStart(LIMITS.key, 'k')) });
    const derived = bytesOf({ version: 1, pins: [] }) + LIMITS.pins * (LIMITS.key + 2) + (LIMITS.pins - 1);
    expect(bytesOf(documentOf(worst))).toBe(derived);
    expect(derived).toBeLessThan(LIMITS.bytes);
    // And no key a writer may write is dearer than that: a key of the longest text in any form (a euro sign, an escape, a quote, an emoji) is the same 128 bytes.
    for (const text of ['€'.repeat(42) + 'kk', '\u0001'.repeat(21) + 'kk', '"'.repeat(64), '😀'.repeat(32)]) {
      expect(bytesOf(text) - 2).toBe(LIMITS.key);
    }
  });
});
