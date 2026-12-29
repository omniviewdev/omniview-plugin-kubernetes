import { DATA_COLORS } from '@omniviewdev/kit';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { bytesOf } from '../../saved/document';

import { admit, change, cleaned, COLORS, documentOf, edit, EMPTY, fill, holds, IDENTITY_LIMITS, offered, operations, refusal, REFUSED, UNREADABLE, useIdentities, withTag, type IdentitiesV1, type Operation } from './identities';
import { LIMITS } from './schema';
import { diskOf, type Disk } from './testing';

// The tags, notes and avatar colors the person gave their connections (`identities.v1`): what a stored value is allowed to be before anything draws it or writes over it (its SHAPE), what `edit` makes of it and refuses, what binds the writer (the LIMITS),
// and how it is read and written over the host's saved data with two windows on it: no page.

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined, asked: [] as Array<{ pluginID: string; key: string }> }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    // A host that predates `pluginData` leaves the name out of the entry.
    get pluginData() {
      return host.store === undefined
        ? undefined
        : (options: { pluginID: string; key: string }) => {
            host.asked.push(options);
            return host.store;
          };
    },
  };
});

const ready = (value: unknown): IdentitiesV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.document;
};
const why = (value: unknown) => {
  const admitted = admit(value);
  return admitted.kind === 'unreadable' ? admitted.why : 'ready';
};
const made = (operation: Operation, current: IdentitiesV1): IdentitiesV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};
/** What would be stored: the JSON of the document, as the host holds it. */
const written = (document: IdentitiesV1): unknown => JSON.parse(JSON.stringify(documentOf(document))) as unknown;
const sixteen = Array.from({ length: IDENTITY_LIMITS.tags }, (_, index) => `tag-${String(index)}`);
const none = ready(undefined);

/** Two windows over one disk, each having read it. */
async function twoWindows(disk: Disk) {
  const windows = [disk.window(), disk.window()] as const;
  for (const window of windows) {
    window.subscribe(() => undefined);
    await window.refresh();
  }

  return windows;
}

describe('admission of what the store holds', () => {
  it('reads nothing stored as an empty document that may be written, and a document of this version as it says: each connection\'s tags in their order, its note, its color and its environment; what it does not know is carried at every depth, and so is an item that is no tag', () => {
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
    expect(ready({ version: 1 })).toEqual(EMPTY);

    // An item of a list of tags that is no text with something in it (a number, a null, an object, an empty text, white space, a list) is no tag and is kept where it is.
    const odd = [7, null, { name: 'prod' }, '', '  ', ['x']];
    const stored = {
      version: 1,
      folders: [{ id: 'f' }],
      entries: {
        north: { tags: ['Prod', ...odd, 'team-payments'], note: 'The payments cluster', color: 'purple', environment: 'production', later: { deep: [1, { x: null }] } },
        south: { note: '', environment: '' },
        west: { environment: 'preproduction' },
      },
    };
    const read = ready(stored);
    expect(read.identities.get('north')).toEqual({ tags: ['Prod', 'team-payments'], note: 'The payments cluster', color: 'purple', environment: 'production' });
    expect(read.identities.get('south')).toEqual({ tags: [], note: undefined, color: undefined });
    // An id this build does not know (a later build's) is read as it was stored: the pages say it is unavailable.
    expect(read.identities.get('west')?.environment).toBe('preproduction');
    expect(read.carried).toEqual({ folders: [{ id: 'f' }] });
    expect(written(read)).toStrictEqual(stored);
  });

  it('carries an entry this build cannot read as it was and reads it as nothing: not an object, tags that are no list, a note, a color or an environment that is no text; a color it does not know is no color and is kept', () => {
    const bad = { a: 'text', b: 7, c: null, d: ['prod'], e: { tags: 'prod' }, f: { tags: null }, g: { tags: {} }, h: { note: 7 }, i: { note: null }, j: { color: 3 }, k: { color: null }, l: { tags: ['ok'], note: ['x'] }, m: { environment: 7 }, n: { environment: ['production'] } };
    const read = ready({ version: 1, entries: { ...bad, fine: { tags: ['prod'] } } });
    expect([...read.identities.keys()]).toEqual(['fine']);
    expect(documentOf(read).entries).toStrictEqual({ ...bad, fine: { tags: ['prod'] } });

    // A later build may have more colors: this one draws the default and writes the color back as it was while the person changes something else.
    const pink = ready({ version: 1, entries: { a: { color: 'pink', tags: ['x'] } } });
    expect(pink.identities.get('a')?.color).toBeUndefined();
    expect(written(made(edit('a', { tags: ['x', 'y'] }), pink))).toStrictEqual({ version: 1, entries: { a: { color: 'pink', tags: ['x', 'y'] } } });
  });

  it('fails closed on a version after this one, whatever else the document says, and on a document that is not the shape of this version', () => {
    expect(why({ version: 2, entries: {} })).toBe('newer');
    expect(why({ version: 99, entries: 'garbage' })).toBe('newer');
    for (const value of [null, [], 'text', 7, true, {}, { entries: {} }, { version: '1', entries: {} }, { version: 0 }, { version: -1 }, { version: 1.5 }, { version: null }]) {
      expect(why(value)).toBe('malformed');
    }

    // An `entries` that is there and is no record (a list, text, a null).
    for (const entries of [null, 'a', [], 7, true]) {
      expect(why({ version: 1, entries })).toBe('malformed');
    }

    expect(Object.keys(UNREADABLE).sort()).toEqual(['malformed', 'newer']);
  });
});

describe('edit', () => {
  it('writes the fields it names and no other: it makes an entry when there is none, takes it out when nothing is left in it (a member this build does not know keeps it), and gives back the document itself when there is nothing to change', () => {
    const tagged = made(edit('north', { tags: ['Prod', 'team-payments'] }), none);
    expect(written(tagged)).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'] } } });
    const full = made(edit('north', { note: 'The payments cluster', color: 'purple' }), tagged);
    expect(full.identities.get('north')).toEqual({ tags: ['Prod', 'team-payments'], note: 'The payments cluster', color: 'purple' });
    expect(none.stored).toEqual({});

    // The same values, and nothing to take away from a connection that has nothing: the document itself comes back, which is how a caller knows there is nothing to write.
    for (const same of [{ tags: ['Prod', 'team-payments'] }, { note: 'The payments cluster' }, { color: 'purple' as const }, {}]) {
      expect(edit('north', same)(full)).toBe(full);
    }

    expect(edit('away', { tags: [], note: '', color: null })(full)).toBe(full);

    // Each field goes on its own and the others stay.
    expect(written(made(edit('north', { note: '' }), full))).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'], color: 'purple' } } });
    expect(written(made(edit('north', { tags: [] }), full))).toStrictEqual({ version: 1, entries: { north: { note: 'The payments cluster', color: 'purple' } } });
    expect(written(made(edit('north', { color: null }), full))).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'], note: 'The payments cluster' } } });

    // An entry with nothing left is taken out and the others stay; one with a member this build does not know (a later build's) keeps it.
    const two = made(edit('south', { note: 'x' }), full);
    expect(written(made(edit('north', { tags: [], note: '', color: null }), two))).toStrictEqual({ version: 1, entries: { south: { note: 'x' } } });
    expect(written(made(edit('north', { tags: [] }), ready({ version: 1, entries: { north: { tags: ['a'], later: 'x' } } })))).toStrictEqual({ version: 1, entries: { north: { later: 'x' } } });
  });

  it('returns every member it does not know unchanged, at the depth it was found, and every item that is no tag where it was, through every operation there is', () => {
    const unknown = {
      folders: [{ id: 'f1', rules: { mode: 'all', items: [{ field: 'platform', value: null }] } }],
      deep: [[[{ a: [1, 2, { b: null }] }]]],
      number: 1.5,
      flag: false,
      nothing: null,
    };
    const opaque = [7, null, { x: ['deep', { y: null }] }, '', ['n']];
    const entry = (over: object = {}) => ({ tags: ['a', ...opaque, 'b'], note: 'old', color: 'red', environment: 'production', later: { deep: [{ a: null }] }, ...over });
    const around = { south: { color: 'blue' }, away: 'an entry that is no entry', 'ünï€': { tags: ['x'] } };
    const documentWith = (north: object, rest: object = around) => ({ version: 1, ...unknown, entries: { north, ...rest } });
    const cases: Record<string, ReadonlyArray<readonly [Operation, unknown]>> = {
      edit: [
        [edit('north', { tags: ['a', 'b', 'new'] }), documentWith(entry({ tags: ['a', ...opaque, 'b', 'new'] }))],
        [edit('north', { tags: ['b'] }), documentWith(entry({ tags: ['b', ...opaque] }))],
        [edit('north', { tags: [] }), documentWith(entry({ tags: opaque }))],
        [edit('north', { note: 'new' }), documentWith(entry({ note: 'new' }))],
        [edit('north', { note: '' }), documentWith(Object.fromEntries(Object.entries(entry()).filter(([member]) => member !== 'note')))],
        [edit('north', { color: 'green' }), documentWith(entry({ color: 'green' }))],
        [edit('north', { environment: 'staging' }), documentWith(entry({ environment: 'staging' }))],
        [edit('north', { environment: null }), documentWith(Object.fromEntries(Object.entries(entry()).filter(([member]) => member !== 'environment')))],
        [edit('south', { tags: ['n'], note: 'n', color: null }), documentWith(entry(), { ...around, south: { tags: ['n'], note: 'n' } })],
        [edit('south', { color: null }), documentWith(entry(), { away: around.away, 'ünï€': around['ünï€'] })],
        [edit('fresh', { tags: ['n'], color: 'cyan' }), documentWith(entry(), { ...around, fresh: { tags: ['n'], color: 'cyan' } })],
      ],
      offered: [
        [offered(new Map([['north', 'red'], ['south', 'blue'], ['away', 'red'], ['nobody', 'red']])), documentWith(entry({ offered: 'red' }), { ...around, south: { color: 'blue', offered: 'blue' } })],
        [offered(new Map([['north', 'green']])), documentWith(entry())],
      ],
      fill: [
        [fill(new Map([['south', { tags: ['n'], note: 'n', color: 'red' }]])), documentWith(entry(), { ...around, south: { color: 'blue', tags: ['n'], note: 'n' } })],
        [fill(new Map([['north', { tags: ['z'], note: 'z', color: 'red' }], ['away', { note: 'n' }]])), documentWith(entry())],
        [fill(new Map([['fresh', { tags: ['n'], color: 'cyan' }]])), documentWith(entry(), { ...around, fresh: { tags: ['n'], color: 'cyan' } })],
      ],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, expected] of samples) {
        expect(written(made(operation, ready(documentWith(entry()))))).toStrictEqual(expected);
      }
    }
  });

  it('never writes over an entry it cannot read, and writes only for a key it could read back: its JSON text, without the quotes, is at most 96 bytes', () => {
    const opaque = ready({ version: 1, entries: { away: { tags: 'broken' }, fine: { tags: ['x'] } } });
    for (const patch of [{ tags: ['n'] }, { note: 'n' }, { color: 'red' as const }]) {
      expect(edit('away', patch)(opaque)).toBe(REFUSED.entry);
    }

    expect(edit('', { note: 'n' })(none)).toBe(REFUSED.key);
    for (const text of ['k'.repeat(96), '€'.repeat(32), '"'.repeat(48), '😀'.repeat(24)]) {
      expect(bytesOf(text) - 2).toBeLessThanOrEqual(LIMITS.key);
      expect(typeof edit(text, { note: 'n' })(none)).toBe('object');
    }

    for (const text of ['k'.repeat(97), '€'.repeat(33), '"'.repeat(49), '😀'.repeat(25)]) {
      expect(edit(text, { note: 'n' })(none)).toBe(REFUSED.key);
    }
  });
});

describe('fill', () => {
  it('writes each field only where the entry holds none, whatever else it holds: tags beside a note, a note beside tags, a color of a later build and an entry it cannot read are never written over, and with nothing to write it is the document itself', () => {
    const stored = { tagged: { tags: ['mine'] }, noted: { note: 'mine' }, other: { color: 'teal' }, odd: { tags: 'broken' }, junk: { tags: [7] }, blank: { tags: [], note: '' } };
    const current = ready({ version: 1, entries: stored });
    const patch = { tags: ['a', 'b'], note: 'n', color: 'red' as const };
    const all = { tags: ['a', 'b'], note: 'n', color: 'red' };
    const next = made(fill(new Map(Object.keys({ ...stored, fresh: 0 }).map((key) => [key, patch]))), current);
    expect(written(next)).toEqual({
      version: 1,
      entries: { tagged: { tags: ['mine'], note: 'n', color: 'red' }, noted: { ...all, note: 'mine' }, other: { color: 'teal', tags: ['a', 'b'], note: 'n' }, odd: stored.odd, junk: { ...all, tags: [7, 'a', 'b'] }, blank: all, fresh: all },
    });
    expect(['tagged', 'noted', 'other', 'odd', 'junk', 'blank', 'fresh'].map((key) => Object.values(holds(current, key)).join())).toEqual(['true,false,false', 'false,true,false', 'false,false,true', 'true,true,true', 'false,false,false', 'false,false,false', 'false,false,false']);
    expect(fill(new Map([['tagged', { tags: ['x'] }], ['odd', patch]]))(current)).toBe(current);
  });
});

describe('what a tag is', () => {
  it('is one line, trimmed, in one form (NFC), without control, bidirectional, zero-width, private-use or lone-surrogate characters, as the host cleans the text it shows; the joiners that emoji and Persian are spelled with stay', () => {
    expect(cleaned('  prod  ')).toBe('prod');
    expect(cleaned('team \t pay\u00A0ments\n!')).toBe('team pay ments !');
    expect(cleaned('pro\u202Ed')).toBe('prod');
    expect(cleaned('a\u200Bb\u2066c\uFEFF')).toBe('abc');
    expect(cleaned('x\u0000y\u0007z\u007f')).toBe('xyz');
    expect(cleaned('a\uE000b\uD800c')).toBe('abc');
    expect(cleaned('Cafe\u0301')).toBe('Caf\u00E9');
    expect(cleaned('👩\u200D💻 می\u200Cخواهم')).toBe('👩\u200D💻 می\u200Cخواهم');
    expect(cleaned('Ünï€ode ☃ 😀')).toBe('Ünï€ode ☃ 😀');
  });

  it('is written as it is cleaned, with the case it was given; a tag that differs from an earlier one only in case or in how an accent is spelled is left out (the first spelling stays), and so is one that is empty once cleaned', () => {
    // What would be stored, not only what is read back: an empty tag is not written.
    const set = (tags: readonly string[]) => JSON.stringify(documentOf(made(edit('a', { tags }), none)).entries);
    expect(set(['  Prod ', 'team \n payments', '', '   ', 'pro\u202Ed', '\u200B'])).toBe('{"a":{"tags":["Prod","team payments"]}}');
    expect(set(['prod', 'Prod', 'PROD', 'eu', 'EU'])).toBe('{"a":{"tags":["prod","eu"]}}');
    expect(set(['Caf\u00E9', 'cafe\u0301', 'CAFÉ'])).toBe('{"a":{"tags":["Caf\u00E9"]}}');
    // A tag another tool stored with the accent in the other form (it stays as it is) is the same tag as one typed.
    const stored = ready({ version: 1, entries: { a: { tags: ['cafe\u0301'] } } });
    expect(written(made(edit('a', { tags: ['cafe\u0301', 'Caf\u00E9'] }), stored))).toStrictEqual({ version: 1, entries: { a: { tags: ['cafe\u0301'] } } });

    // The editor's own rule for a tag typed: the list itself when there is nothing to add, else the sentence of why not.
    const tags = ['Prod'];
    expect(withTag(tags, '  eu ')).toEqual(['Prod', 'eu']);
    expect(withTag(tags, ' \n ')).toBe(tags);
    expect(withTag(tags, 'prod')).toBe(REFUSED.duplicate);
    expect(withTag(sixteen, 'one-more')).toBe(REFUSED.tags);
  });

  it('is at most 64 characters when it is new, and a tag stored longer (a later build, another tool) stays while the others change', () => {
    expect(edit('a', { tags: ['x'.repeat(IDENTITY_LIMITS.tag + 1)] })(none)).toBe(REFUSED.tag);
    expect(typeof edit('a', { tags: ['x'.repeat(IDENTITY_LIMITS.tag), '😀'.repeat(IDENTITY_LIMITS.tag / 2)] })(none)).toBe('object');
    expect(edit('a', { tags: ['😀'.repeat(IDENTITY_LIMITS.tag / 2 + 1)] })(none)).toBe(REFUSED.tag);

    const long = 'x'.repeat(100);
    const past = ready({ version: 1, entries: { a: { tags: [long, 'b'] } } });
    expect(written(made(edit('a', { tags: [long, 'c'] }), past))).toStrictEqual({ version: 1, entries: { a: { tags: [long, 'c'] } } });
    expect(edit('a', { tags: [long, 'y'.repeat(101)] })(past)).toBe(REFUSED.tag);
  });
});

describe('the avatar colors', () => {
  it('are the names of the kit\'s data palette, and each is written and read back', () => {
    expect([...COLORS]).toEqual([...DATA_COLORS]);
    for (const color of COLORS) {
      expect(made(edit('a', { color }), none).identities.get('a')?.color).toBe(color);
    }
  });
});

describe('the environment', () => {
  it('is written and taken away on its own, from the closed choices, and an id this build does not know (a later build\'s) is kept by every other change and replaced only by a choice or by none', () => {
    const set = made(edit('a', { environment: 'staging', tags: ['x'] }), none);
    expect(written(set)).toStrictEqual({ version: 1, entries: { a: { tags: ['x'], environment: 'staging' } } });
    expect(edit('a', { environment: 'staging' })(set)).toBe(set);
    expect(edit('a', { environment: null })(none)).toBe(none);
    expect(written(made(edit('a', { environment: null }), set))).toStrictEqual({ version: 1, entries: { a: { tags: ['x'] } } });
    expect(written(made(edit('a', { environment: null }), made(edit('a', { environment: 'testing' }), none)))).toStrictEqual({ version: 1, entries: {} });

    const later = ready({ version: 1, entries: { a: { environment: 'preproduction', tags: ['x'] } } });
    expect(written(made(edit('a', { tags: ['y'], note: 'n' }), later))).toStrictEqual({ version: 1, entries: { a: { environment: 'preproduction', tags: ['y'], note: 'n' } } });
    expect(written(made(edit('a', { environment: 'testing' }), later))).toStrictEqual({ version: 1, entries: { a: { environment: 'testing', tags: ['x'] } } });
    expect(written(made(edit('a', { environment: null }), later))).toStrictEqual({ version: 1, entries: { a: { tags: ['x'] } } });
  });
});

describe('the limits bind the writer', () => {
  it('are the plan\'s and the mock\'s numbers: 16 tags of 64 characters, a note of 512, 1,024 connections (the size is the host\'s to refuse)', () => {
    expect(IDENTITY_LIMITS).toEqual({ entries: 1_024, tags: 16, tag: 64, note: 512 });
  });

  it('refuses a write that gives a connection more than 16 tags and allows the one that reaches 16; a connection already past it can take tags away and is only refused more', () => {
    const full = made(edit('a', { tags: sixteen }), none);
    expect(refusal(none, full)).toBeUndefined();
    expect(refusal(full, made(edit('a', { tags: [...sixteen, 'one-more'] }), full))).toBe(REFUSED.tags);
    expect(refusal(full, made(edit('b', { tags: sixteen }), full))).toBeUndefined();

    const twenty = Array.from({ length: 20 }, (_, index) => `t${String(index)}`);
    const past = ready({ version: 1, entries: { a: { tags: twenty } } });
    expect(refusal(past, made(edit('a', { tags: twenty.slice(1) }), past))).toBeUndefined();
    expect(refusal(past, past)).toBeUndefined();
    expect(refusal(past, made(edit('a', { tags: [...twenty, 'more'] }), past))).toBe(REFUSED.tags);
  });

  it('refuses a note of more than 512 characters (counted once cleaned) and allows one of 512', () => {
    expect(typeof edit('a', { note: 'n'.repeat(IDENTITY_LIMITS.note) })(none)).toBe('object');
    expect(edit('a', { note: 'n'.repeat(IDENTITY_LIMITS.note + 1) })(none)).toBe(REFUSED.note);
    expect(typeof edit('a', { note: `${'n  '.repeat(IDENTITY_LIMITS.note / 2)}\n` })(none)).toBe('object');
    expect(edit('a', { note: 'n  '.repeat(IDENTITY_LIMITS.note) })(none)).toBe(REFUSED.note);
  });

  it('refuses a connection past 1,024 with an entry and allows the one that reaches it; a document past it can lose entries and change those it has, and is only refused more', () => {
    const entries = (count: number) => ready({ version: 1, entries: Object.fromEntries(Array.from({ length: count }, (_, index) => [`c${String(index)}`, { note: 'x' }])) });
    const full = entries(IDENTITY_LIMITS.entries);
    expect(refusal(entries(IDENTITY_LIMITS.entries - 1), full)).toBeUndefined();
    expect(refusal(full, made(edit('new', { note: 'x' }), full))).toBe(REFUSED.entries);
    expect(refusal(full, made(edit('c0', { note: 'y' }), full))).toBeUndefined();

    const past = entries(IDENTITY_LIMITS.entries + 76);
    expect(refusal(past, made(edit('c0', { note: '' }), past))).toBeUndefined();
    expect(refusal(past, made(edit('c1', { note: 'y' }), past))).toBeUndefined();
    expect(refusal(past, made(edit('new', { note: 'x' }), past))).toBe(REFUSED.entries);
  });
});

describe('over the host\'s saved data', () => {
  it('ends with both when two windows tag different connections at the same moment; and when they change two fields of one connection both changes are kept, while the later save of one field wins it', async () => {
    const disk = diskOf({ version: 1, entries: { north: { tags: ['old'], note: 'first note' } }, later: [{ id: 'f' }] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, edit('south', { tags: ['eu'] })), change(b, edit('west', { tags: ['us'] }))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['old'], note: 'first note' }, south: { tags: ['eu'] }, west: { tags: ['us'] } }, later: [{ id: 'f' }] });
    expect(disk.conflicts()).toBe(1);

    const [c, d] = await twoWindows(disk);
    expect(await Promise.all([change(c, edit('north', { tags: ['new', 'eu'] })), change(d, edit('north', { note: 'second note' }))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toMatchObject({ entries: { north: { tags: ['new', 'eu'], note: 'second note' } } });

    const [e, f] = await twoWindows(disk);
    expect(await Promise.all([change(e, edit('north', { tags: ['from-e'] })), change(f, edit('north', { tags: ['from-f'] }))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toMatchObject({ entries: { north: { tags: ['from-f'], note: 'second note' } } });
  });

  it('never writes over a document it cannot read or an entry it cannot read, and says why; says the sentence of a limit, and what to do when the host says the document is full', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, entries: {}, later: true }, UNREADABLE.newer],
      [{ version: 1, entries: [] }, UNREADABLE.malformed],
      [null, UNREADABLE.malformed],
    ] as const) {
      const disk = diskOf(stored);
      const [window] = await twoWindows(disk);
      expect(await change(window, edit('north', { tags: ['a'] }))).toBe(sentence);
      expect(disk.stored()).toEqual(stored);
      expect(disk.writes()).toBe(0);
    }

    const entry = diskOf({ version: 1, entries: { north: { tags: 'broken' } } });
    const [window] = await twoWindows(entry);
    expect(await change(window, edit('north', { note: 'n' }))).toBe(REFUSED.entry);
    expect(entry.writes()).toBe(0);

    const full = diskOf({ version: 1, entries: { north: { tags: sixteen } } });
    const [other] = await twoWindows(full);
    expect(await change(other, edit('north', { tags: [...sixteen, 'one-more'] }))).toBe(REFUSED.tags);
    expect(full.writes()).toBe(0);

    // The host refuses a value over 512 KiB, and the answer says what to remove.
    const refusing: PluginData = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ phase: 'ready', value: undefined, revision: '' }),
      refresh: () => Promise.resolve(),
      swap: () => Promise.resolve({ kind: 'refused', reason: 'too-large' }),
    };
    expect(await change(refusing, edit('north', { note: 'n' }))).toBe(REFUSED.full);
    expect(REFUSED.full).toMatch(/Remove a note or tags/);
  });
});

describe('useIdentities', () => {
  it('answers nothing where the host has no `pluginData`, so that the pages draw no control of them, and nothing for a page that does not read the key', () => {
    host.store = undefined;
    expect(renderHook(() => useIdentities('kubernetes')).result.current).toBeUndefined();
    host.store = diskOf().window();
    expect(renderHook(() => useIdentities('kubernetes', false)).result.current).toBeUndefined();
  });

  it('answers what is stored under `identities.v1` of the plugin the page is of, follows what another window writes, and says why the tags of a connection cannot be edited: one sentence for a document it cannot read, another for an entry it cannot', async () => {
    const disk = diskOf({ version: 1, entries: { north: { tags: ['prod'], color: 'red' }, away: { note: 7 } } });
    host.store = disk.window();
    host.asked = [];
    const { result } = renderHook(() => useIdentities('the-plugin-id'));
    expect(host.asked.at(-1)).toEqual({ pluginID: 'the-plugin-id', key: 'identities.v1' });
    expect(result.current?.sentence).toBeUndefined();
    expect(result.current?.entries.size).toBe(0);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current?.entries.get('north')).toEqual({ tags: ['prod'], note: undefined, color: 'red' });
    expect([result.current?.unavailable('north'), result.current?.unavailable('away'), result.current?.unavailable('absent')]).toEqual([undefined, REFUSED.entry, undefined]);

    await act(async () => {
      expect(await result.current?.change(edit('north', { tags: ['prod', 'eu'] }))).toBeUndefined();
    });
    expect(result.current?.entries.get('north')?.tags).toEqual(['prod', 'eu']);
    const other = disk.window();
    other.subscribe(() => undefined);
    await act(async () => {
      await other.refresh();
      await other.swap(other.getSnapshot().revision, { version: 1, entries: { north: { tags: ['prod', 'eu'] }, south: { tags: ['us'] } } });
    });
    expect(result.current?.entries.get('south')?.tags).toEqual(['us']);

    await act(async () => {
      disk.plant({ version: 2, entries: {} });
      await Promise.resolve();
    });
    expect(result.current?.sentence).toBe(UNREADABLE.newer);
    expect(result.current?.unavailable('north')).toBe(UNREADABLE.newer);
    expect(result.current?.entries.size).toBe(0);
  });
});
