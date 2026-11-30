import { DATA_COLORS } from '@omniviewdev/kit';
import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v1';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  admit,
  all,
  change,
  cleaned,
  COLORS,
  documentOf,
  EMPTY,
  IDENTITY_LIMITS,
  operations,
  refusal,
  REFUSED,
  setColor,
  setNote,
  setTags,
  settle,
  UNREADABLE,
  useIdentities,
  withTag,
  type Color,
  type IdentitiesV1,
  type Operation,
} from './identities';
import { bytesOf, LIMITS } from './schema';
import { SENTENCES } from './store';
import { diskOf, type Disk } from './testing';

// The tags, notes and avatar colors the person gave their connections (`identities.v1`): what a stored value is allowed to be before anything draws it or writes over it (its SHAPE), what the three operations make of it and what they refuse, what binds the writer (the
// LIMITS), and how it is read and written over the host's saved data with two windows on it: no page.

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined, asked: [] as Array<{ pluginID: string; key: string }> }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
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
const tagsOf = (document: IdentitiesV1, key: string): readonly string[] | undefined => document.identities.get(key)?.tags;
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
  it('reads nothing stored as an empty document that may be written, and a document of this version as it says: each connection\'s tags in their order, its note and its color; what it does not know is carried at every depth, and so is an item that is no tag', () => {
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
    expect(ready({ version: 1 })).toEqual(EMPTY);

    // An item of a list of tags that is no text with something in it (a number, a null, an object, an empty text, white space, a list) is no tag and is kept where it is.
    const odd = [7, null, { name: 'prod' }, '', '  ', ['x']];
    const stored = {
      version: 1,
      folders: [{ id: 'f' }],
      entries: {
        north: { tags: ['Prod', ...odd, 'team-payments'], note: 'The payments cluster', color: 'purple', environment: 'production', later: { deep: [1, { x: null }] } },
        south: { note: '' },
      },
    };
    const read = ready(stored);
    expect(read.identities.get('north')).toEqual({ tags: ['Prod', 'team-payments'], note: 'The payments cluster', color: 'purple' });
    expect(read.identities.get('south')).toEqual({ tags: [], note: undefined, color: undefined });
    expect(read.carried).toEqual({ folders: [{ id: 'f' }] });
    expect(written(read)).toStrictEqual(stored);
  });

  it('carries an entry this build cannot read as it was and reads it as nothing: not an object, tags that are no list, a note or a color that is no text; a color it does not know is no color and is kept', () => {
    const bad = { a: 'text', b: 7, c: null, d: ['prod'], e: { tags: 'prod' }, f: { tags: null }, g: { tags: {} }, h: { note: 7 }, i: { note: null }, j: { color: 3 }, k: { color: null }, l: { tags: ['ok'], note: ['x'] } };
    const read = ready({ version: 1, entries: { ...bad, fine: { tags: ['prod'] } } });
    expect([...read.identities.keys()]).toEqual(['fine']);
    expect(documentOf(read).entries).toStrictEqual({ ...bad, fine: { tags: ['prod'] } });

    // A later build may have more colors: this one draws the default and writes the color back as it was while the person changes something else.
    const pink = ready({ version: 1, entries: { a: { color: 'pink', tags: ['x'] } } });
    expect(pink.identities.get('a')?.color).toBeUndefined();
    expect(written(made(setTags('a', ['x', 'y']), pink))).toStrictEqual({ version: 1, entries: { a: { color: 'pink', tags: ['x', 'y'] } } });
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

  it('checks the shape and not the limits: more tags, longer text, more connections and a larger size than a writer may write are read as they are', () => {
    const tags = Array.from({ length: IDENTITY_LIMITS.tags + 4 }, (_, index) => `tag-${String(index)}`);
    const long = 'k'.repeat(LIMITS.key * 3);
    const entries = { ...Object.fromEntries(Array.from({ length: IDENTITY_LIMITS.entries + 100 }, (_, index) => [`c${String(index)}`, { note: 'x' }])), a: { tags, note: 'n'.repeat(5_000) }, [long]: { tags: ['t'.repeat(300)] } };
    const read = ready({ version: 1, entries, filler: 'x'.repeat(IDENTITY_LIMITS.bytes * 2) });
    expect(read.identities.size).toBe(IDENTITY_LIMITS.entries + 102);
    expect(tagsOf(read, 'a')).toHaveLength(IDENTITY_LIMITS.tags + 4);
    expect(read.identities.get('a')?.note).toHaveLength(5_000);
    expect(tagsOf(read, long)).toEqual(['t'.repeat(300)]);
  });
});

describe('the operations', () => {
  it('set one field of one connection and nothing else, make an entry when there is none and take it out when nothing is left in it, and give back the document itself when there is nothing to change; none changes what it is given', () => {
    const tagged = made(setTags('north', ['Prod', 'team-payments']), none);
    expect(written(tagged)).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'] } } });
    const colored = made(setColor('north', 'purple'), made(setNote('north', 'The payments cluster'), tagged));
    expect(colored.identities.get('north')).toEqual({ tags: ['Prod', 'team-payments'], note: 'The payments cluster', color: 'purple' });
    expect(none.stored).toEqual({});
    expect(tagged.identities.get('north')?.note).toBeUndefined();

    // The same value, and a connection with nothing to take away: the document itself comes back, which is how a caller knows there is nothing to write.
    for (const same of [setTags('north', ['Prod', 'team-payments']), setNote('north', 'The payments cluster'), setColor('north', 'purple'), setTags('away', []), setNote('away', ''), setColor('away', undefined)]) {
      expect(same(colored)).toBe(colored);
    }

    // Each field goes on its own and the others stay.
    expect(written(made(setNote('north', ''), colored))).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'], color: 'purple' } } });
    expect(written(made(setTags('north', []), colored))).toStrictEqual({ version: 1, entries: { north: { note: 'The payments cluster', color: 'purple' } } });
    expect(written(made(setColor('north', undefined), colored))).toStrictEqual({ version: 1, entries: { north: { tags: ['Prod', 'team-payments'], note: 'The payments cluster' } } });

    // An entry with nothing left is taken out, and the others stay; one with a member this build does not know (the environment, to come) stays without the member that went.
    const two = made(setNote('south', 'x'), colored);
    const bare = made(setColor('north', undefined), made(setNote('north', ''), made(setTags('north', []), two)));
    expect(written(bare)).toStrictEqual({ version: 1, entries: { south: { note: 'x' } } });
    expect(written(made(setTags('north', []), ready({ version: 1, entries: { north: { tags: ['a'], environment: 'production' } } })))).toStrictEqual({ version: 1, entries: { north: { environment: 'production' } } });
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
    const stored = documentWith(entry());
    const cases: Record<string, ReadonlyArray<readonly [Operation, unknown]>> = {
      setTags: [
        [setTags('north', ['a', 'b', 'new']), documentWith(entry({ tags: ['a', ...opaque, 'b', 'new'] }))],
        [setTags('north', ['b']), documentWith(entry({ tags: ['b', ...opaque] }))],
        [setTags('north', []), documentWith(entry({ tags: opaque }))],
        [setTags('south', ['n']), documentWith(entry(), { ...around, south: { color: 'blue', tags: ['n'] } })],
        [setTags('fresh', ['n']), documentWith(entry(), { ...around, fresh: { tags: ['n'] } })],
      ],
      setNote: [
        [setNote('north', 'new'), documentWith(entry({ note: 'new' }))],
        [setNote('south', 'n'), documentWith(entry(), { ...around, south: { color: 'blue', note: 'n' } })],
        [setNote('north', ''), documentWith(Object.fromEntries(Object.entries(entry()).filter(([member]) => member !== 'note')))],
      ],
      setColor: [
        [setColor('north', 'green'), documentWith(entry({ color: 'green' }))],
        [setColor('south', undefined), documentWith(entry(), { away: around.away, 'ünï€': around['ünï€'] })],
        [setColor('fresh', 'cyan'), documentWith(entry(), { ...around, fresh: { color: 'cyan' } })],
      ],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, expected] of samples) {
        expect(written(made(operation, ready(stored)))).toStrictEqual(expected);
      }
    }
  });

  it('never writes over an entry it cannot read, and writes only for a key it could read back: its JSON text, without the quotes, is at most 128 bytes', () => {
    const opaque = ready({ version: 1, entries: { away: { tags: 'broken' }, fine: { tags: ['x'] } } });
    for (const operation of [setTags('away', ['n']), setNote('away', 'n'), setColor('away', 'red')]) {
      expect(operation(opaque)).toBe(REFUSED.entry);
    }

    expect(setNote('', 'n')(none)).toBe(REFUSED.key);
    for (const text of ['k'.repeat(128), '€'.repeat(42), '"'.repeat(64), '😀'.repeat(32)]) {
      expect(bytesOf(text) - 2).toBeLessThanOrEqual(LIMITS.key);
      expect(typeof setNote(text, 'n')(none)).toBe('object');
    }

    for (const text of ['k'.repeat(129), '€'.repeat(43), '"'.repeat(65), '😀'.repeat(33)]) {
      expect(setNote(text, 'n')(none)).toBe(REFUSED.key);
    }
  });

  it('makes several as one, each on what the one before made: the first sentence stops the rest, and when nothing changes it is the document itself', () => {
    const both = made(all(setTags('a', ['x']), setNote('a', 'n'), setColor('a', 'red')), none);
    expect(written(both)).toStrictEqual({ version: 1, entries: { a: { tags: ['x'], note: 'n', color: 'red' } } });
    expect(all()(none)).toBe(none);
    expect(all(setNote('a', ''), setTags('a', []))(none)).toBe(none);
    expect(all(setNote('a', 'n'), setColor('a', 'magenta' as Color), setTags('a', ['x']))(none)).toBe(REFUSED.color);
  });
});

describe('what a tag is', () => {
  it('is one line, trimmed, without control, bidirectional, zero-width or private-use characters or a lone surrogate, as the host cleans the text it shows', () => {
    expect(cleaned('  prod  ')).toBe('prod');
    expect(cleaned('team \t payments\n')).toBe('team payments');
    expect(cleaned('pro\u202Ed')).toBe('prod');
    expect(cleaned('a\u200Bb\u2066c\uFEFF')).toBe('abc');
    expect(cleaned('x\u0000y\u0007z\u007f')).toBe('xyz');
    expect(cleaned('a\uE000b\uD800c')).toBe('abc');
    expect(cleaned('Ünï€ode ☃ 😀')).toBe('Ünï€ode ☃ 😀');
  });

  it('is written as it is cleaned, with the case it was given, and a tag that differs from an earlier one only in case is left out (the first spelling stays); one that is empty then is left out too', () => {
    // What would be stored, not only what is read back: an empty tag is not written.
    const set = (tags: readonly string[]) => JSON.stringify(documentOf(made(setTags('a', tags), none)).entries);
    expect(set(['  Prod ', 'team \n payments', '', '   ', 'pro\u202Ed', '\u200B'])).toBe('{"a":{"tags":["Prod","team payments"]}}');
    expect(set(['prod', 'Prod', 'PROD', 'eu', 'EU'])).toBe('{"a":{"tags":["prod","eu"]}}');
    expect(set(['Prod'])).toBe('{"a":{"tags":["Prod"]}}');

    // The editor's own rule for one tag typed: the sentence of why not, the list itself when there is nothing to add.
    const tags = ['Prod'];
    expect(withTag(tags, '  eu ')).toEqual(['Prod', 'eu']);
    expect(withTag(tags, ' \n ')).toBe(tags);
    expect(withTag(tags, 'prod')).toBe(REFUSED.duplicate);
    expect(withTag(tags, 'x'.repeat(IDENTITY_LIMITS.tag + 1))).toBe(REFUSED.tag);
    expect(withTag(tags, 'x'.repeat(IDENTITY_LIMITS.tag))).toHaveLength(2);
    expect(withTag(sixteen, 'one-more')).toBe(REFUSED.tags);
  });

  it('is at most 64 characters when it is new, and a tag that is stored longer (a later build, another tool) is kept as it is while the others change', () => {
    expect(setTags('a', ['x'.repeat(IDENTITY_LIMITS.tag + 1)])(none)).toBe(REFUSED.tag);
    expect(typeof setTags('a', ['x'.repeat(IDENTITY_LIMITS.tag), '😀'.repeat(IDENTITY_LIMITS.tag / 2)])(none)).toBe('object');
    expect(setTags('a', ['😀'.repeat(IDENTITY_LIMITS.tag / 2 + 1)])(none)).toBe(REFUSED.tag);

    const long = 'x'.repeat(100);
    const past = ready({ version: 1, entries: { a: { tags: [long, 'b'] } } });
    expect(written(made(setTags('a', [long, 'c']), past))).toStrictEqual({ version: 1, entries: { a: { tags: [long, 'c'] } } });
    expect(setTags('a', [long, 'y'.repeat(101)])(past)).toBe(REFUSED.tag);
  });
});

describe('the avatar colors', () => {
  it('are the names of the kit\'s data palette and nothing else: a writer refuses free CSS, an unknown name and another case', () => {
    expect([...COLORS]).toEqual([...DATA_COLORS]);
    for (const color of COLORS) {
      expect(made(setColor('a', color), none).identities.get('a')?.color).toBe(color);
    }

    for (const free of ['#ff0000', 'red; background: url(//x)', 'rgb(0, 0, 0)', 'var(--ov-accent)', 'magenta', 'Blue', '']) {
      expect(setColor('a', free as Color)(none)).toBe(REFUSED.color);
    }
  });
});

describe('the limits bind the writer', () => {
  it('refuses a write that gives a connection more than 16 tags and allows the one that reaches 16; a connection already past it can take tags away and is only refused more; the count is of one connection', () => {
    const full = made(setTags('a', sixteen), none);
    expect(refusal(none, full)).toBeUndefined();
    expect(refusal(full, made(setTags('a', [...sixteen, 'one-more']), full))).toBe(REFUSED.tags);
    expect(refusal(full, made(setTags('b', sixteen), full))).toBeUndefined();

    const twenty = Array.from({ length: 20 }, (_, index) => `t${String(index)}`);
    const past = ready({ version: 1, entries: { a: { tags: twenty } } });
    expect(refusal(past, made(setTags('a', twenty.slice(1)), past))).toBeUndefined();
    expect(refusal(past, past)).toBeUndefined();
    expect(refusal(past, made(setTags('a', [...twenty, 'more']), past))).toBe(REFUSED.tags);
  });

  it('refuses a note of more than 512 characters (counted once cleaned) and allows one of 512', () => {
    expect(typeof setNote('a', 'n'.repeat(IDENTITY_LIMITS.note))(none)).toBe('object');
    expect(setNote('a', 'n'.repeat(IDENTITY_LIMITS.note + 1))(none)).toBe(REFUSED.note);
    expect(typeof setNote('a', `${'n  '.repeat(IDENTITY_LIMITS.note / 2)}\n`)(none)).toBe('object');
    expect(setNote('a', `${'n  '.repeat(IDENTITY_LIMITS.note)}`)(none)).toBe(REFUSED.note);
  });

  it('refuses a connection past 1,024 with an entry and allows the one that reaches it; a document past it can lose entries and change those it has, and is only refused more', () => {
    const entries = (count: number) => ready({ version: 1, entries: Object.fromEntries(Array.from({ length: count }, (_, index) => [`c${String(index)}`, { note: 'x' }])) });
    const full = entries(IDENTITY_LIMITS.entries);
    expect(refusal(entries(IDENTITY_LIMITS.entries - 1), full)).toBeUndefined();
    expect(refusal(full, made(setNote('new', 'x'), full))).toBe(REFUSED.entries);
    expect(refusal(full, made(setNote('c0', 'y'), full))).toBeUndefined();

    const past = entries(IDENTITY_LIMITS.entries + 76);
    expect(refusal(past, made(setNote('c0', ''), past))).toBeUndefined();
    expect(refusal(past, made(setNote('c1', 'y'), past))).toBeUndefined();
    expect(refusal(past, made(setNote('new', 'x'), past))).toBe(REFUSED.entries);
  });

  it('refuses a write that passes the size, in bytes of JSON text and not in characters, and allows one that reaches it; past it already, a write that makes it no larger is allowed and a larger one is refused', () => {
    const sized = (bytes: number): IdentitiesV1 => {
      const bare = bytesOf(documentOf(ready({ version: 1, entries: { a: { tags: ['t'] } }, filler: '' })));
      return ready({ version: 1, entries: { a: { tags: ['t'] } }, filler: 'x'.repeat(bytes - bare) });
    };
    // A note of one letter adds `,"note":"n"`: eleven bytes.
    const fits = sized(IDENTITY_LIMITS.bytes - 11);
    expect(bytesOf(documentOf(made(setNote('a', 'n'), fits)))).toBe(IDENTITY_LIMITS.bytes);
    expect(refusal(fits, made(setNote('a', 'n'), fits))).toBeUndefined();
    const tight = sized(IDENTITY_LIMITS.bytes - 10);
    expect(bytesOf(documentOf(made(setNote('a', 'n'), tight)))).toBe(IDENTITY_LIMITS.bytes + 1);
    expect(refusal(tight, made(setNote('a', 'n'), tight))).toBe(REFUSED.bytes);

    // 160,000 euro signs are 480,000 bytes of JSON text and fewer than 160,100 characters of it.
    const wide = ready({ version: 1, entries: { a: { tags: ['t'] } }, filler: '€'.repeat(160_000) });
    expect(JSON.stringify(documentOf(wide)).length).toBeLessThan(IDENTITY_LIMITS.bytes);
    expect(refusal(wide, made(setNote('a', 'n'), wide))).toBe(REFUSED.bytes);

    const big = sized(IDENTITY_LIMITS.bytes + 1_000);
    expect(refusal(big, made(setTags('a', []), big))).toBeUndefined();
    expect(refusal(big, big)).toBeUndefined();
    expect(refusal(big, made(setNote('a', 'n'), big))).toBe(REFUSED.bytes);
  });

  it('keeps under what the host accepts and tells what that allows: the largest entry, derived from the limits, is measured; as many of them as fit are allowed and one more is refused; a person\'s ordinary use (every connection with a few short tags and a note) fits', () => {
    // The cap is under what the host's accessor refuses (512 KiB), so that the sentence the person reads is this plugin's.
    // The numbers the plan and the mock give (16 tags, 64 and 512 characters, 1,024 connections), and a cap under the 512 KiB the host accepts.
    expect(IDENTITY_LIMITS).toEqual({ entries: 1_024, tags: 16, tag: 64, note: 512, bytes: 448 * 1_024 });
    expect(IDENTITY_LIMITS.bytes).toBeLessThan(512 * 1_024);

    // The most an entry may hold, in the bytes the most expensive text costs: a character of three bytes (an euro sign or a Chinese character) in a key of 128 bytes of JSON text, 16 tags of 64 characters, a note of 512 and the longest color.
    const key = (index: number) => `${String(index).padStart(2, '0')}${'€'.repeat(42)}`;
    const tag = (index: number) => `${String.fromCodePoint(0x4e00 + index)}${'€'.repeat(IDENTITY_LIMITS.tag - 1)}`;
    const worst = { tags: Array.from({ length: IDENTITY_LIMITS.tags }, (_, index) => tag(index)), note: '€'.repeat(IDENTITY_LIMITS.note), color: 'purple' };
    const tagBytes = IDENTITY_LIMITS.tag * 3 + 2;
    const entryBytes = '{"tags":['.length + IDENTITY_LIMITS.tags * tagBytes + (IDENTITY_LIMITS.tags - 1) + '],"note":"'.length + IDENTITY_LIMITS.note * 3 + '","color":"purple"}'.length;
    expect(bytesOf(worst)).toBe(entryBytes);
    expect(bytesOf(key(0)) - 2).toBe(LIMITS.key);

    const documentOfN = (count: number) => ready({ version: 1, entries: Object.fromEntries(Array.from({ length: count }, (_, index) => [key(index), worst])) });
    const perEntry = entryBytes + LIMITS.key + 3 + 1;
    const fit = Math.floor((IDENTITY_LIMITS.bytes - bytesOf({ version: 1, entries: {} })) / perEntry);
    expect(fit).toBeGreaterThan(50);
    const atCap = documentOfN(fit);
    expect(bytesOf(documentOf(atCap))).toBeLessThanOrEqual(IDENTITY_LIMITS.bytes);
    expect(refusal(documentOfN(fit - 1), atCap)).toBeUndefined();
    expect(refusal(atCap, documentOfN(fit + 1))).toBe(REFUSED.bytes);

    // The ordinary case: 1,024 connections, each with four short tags, a note of 128 characters and a color, under the keys this plugin makes (at most 59 ASCII characters).
    const ordinary = ready({
      version: 1,
      entries: Object.fromEntries(Array.from({ length: IDENTITY_LIMITS.entries }, (_, index) => [`${'c'.repeat(48)}-${String(index).padStart(10, '0')}`, { tags: ['prod', 'team-payments', 'eu', 'payments'], note: 'n'.repeat(128), color: 'purple' }])),
    });
    expect(ordinary.identities.size).toBe(IDENTITY_LIMITS.entries);
    expect(refusal(none, ordinary)).toBeUndefined();
  });
});

describe('over the host\'s saved data', () => {
  it('ends with both when two windows tag different connections at the same moment; and when they change two fields of one connection the later save of each field wins it, so that the tags of one and the note of the other are both kept', async () => {
    const disk = diskOf({ version: 1, entries: { north: { tags: ['old'], note: 'first note' } }, later: [{ id: 'f' }] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, setTags('south', ['eu'])), change(b, setTags('west', ['us']))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['old'], note: 'first note' }, south: { tags: ['eu'] }, west: { tags: ['us'] } }, later: [{ id: 'f' }] });
    expect(disk.conflicts()).toBe(1);

    const [c, d] = await twoWindows(disk);
    expect(await Promise.all([change(c, setTags('north', ['new', 'eu'])), change(d, setNote('north', 'second note'))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toMatchObject({ entries: { north: { tags: ['new', 'eu'], note: 'second note' } } });

    // The same field: the later write wins it, from what it finds.
    const [e, f] = await twoWindows(disk);
    expect(await Promise.all([change(e, setTags('north', ['from-e'])), change(f, setTags('north', ['from-f']))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toMatchObject({ entries: { north: { tags: ['from-f'], note: 'second note' } } });
  });

  it('never writes over a document it cannot read or an entry it cannot read, and says why: a later version, a document that is not the shape of this version, an entry that is no entry; and says the sentence of a limit', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, entries: {}, later: true }, UNREADABLE.newer],
      [{ version: 1, entries: [] }, UNREADABLE.malformed],
      [null, UNREADABLE.malformed],
    ] as const) {
      const disk = diskOf(stored);
      const [window] = await twoWindows(disk);
      expect(await change(window, setTags('north', ['a']))).toBe(sentence);
      expect(disk.stored()).toEqual(stored);
      expect(disk.writes()).toBe(0);
    }

    const entry = diskOf({ version: 1, entries: { north: { tags: 'broken' } } });
    const [window] = await twoWindows(entry);
    expect(await change(window, setNote('north', 'n'))).toBe(REFUSED.entry);
    expect(await change(window, setTags('north', sixteen.slice(0, 3)))).toBe(REFUSED.entry);
    expect(entry.writes()).toBe(0);

    const full = diskOf({ version: 1, entries: { north: { tags: sixteen } } });
    const [other] = await twoWindows(full);
    expect(await change(other, setTags('north', [...sixteen, 'one-more']))).toBe(REFUSED.tags);
    expect(full.writes()).toBe(0);
  });
});

describe('useIdentities', () => {
  it('answers nothing where the host has no `pluginData`, so that the pages draw no control of them, and nothing for a page that does not read the key', () => {
    host.store = undefined;
    expect(renderHook(() => useIdentities('kubernetes')).result.current).toBeUndefined();
    host.store = diskOf().window();
    expect(renderHook(() => useIdentities('kubernetes', false)).result.current).toBeUndefined();
  });

  it('answers what is stored under `identities.v1` of the plugin the page is of, follows what another window writes, says one sentence for a document it cannot read, and reads one connection\'s entry in what the store holds now', async () => {
    const disk = diskOf({ version: 1, entries: { north: { tags: ['prod'], color: 'red' }, away: { note: 7 } } });
    host.store = disk.window();
    host.asked = [];
    const { result } = renderHook(() => useIdentities('the-plugin-id'));
    expect(host.asked.at(-1)).toEqual({ pluginID: 'the-plugin-id', key: 'identities.v1' });
    expect(result.current).toMatchObject({ sentence: undefined, locked: false });
    expect(result.current?.entries.size).toBe(0);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current?.entries.get('north')).toEqual({ tags: ['prod'], note: undefined, color: 'red' });
    // The page may not have drawn what the store holds yet: `read` asks the store, which is what the editor starts from.
    expect(result.current?.read('north')).toEqual({ tags: ['prod'], note: undefined, color: 'red' });
    expect(result.current?.read('away')).toBeUndefined();
    expect(result.current?.read('absent')).toBeUndefined();

    await act(async () => {
      expect(await result.current?.change(setTags('north', ['prod', 'eu']))).toBeUndefined();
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
    expect(result.current).toMatchObject({ sentence: UNREADABLE.newer, locked: true });
    expect(result.current?.entries.size).toBe(0);
  });

  it('settles a store that has not answered, or whose last read failed, by reading it once more, and says why when it still cannot be relied on; a store that is ready is not read again', async () => {
    const ok = { phase: 'ready', value: undefined, revision: '' } as const;
    const store = (first: PluginDataSnapshot, after: PluginDataSnapshot) => {
      let snapshot = first;
      const refresh = vi.fn<PluginData['refresh']>(() => {
        snapshot = after;
        return Promise.resolve();
      });
      const held: PluginData = { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh, swap: () => Promise.resolve({ kind: 'swapped' }) };
      return { held, refresh };
    };
    const loading = { phase: 'loading', value: undefined, revision: '' } as const;
    const error = { phase: 'error', value: undefined, revision: '' } as const;

    for (const first of [loading, error]) {
      const answered = store(first, ok);
      expect(await settle(answered.held)).toBeUndefined();
      expect(answered.refresh).toHaveBeenCalledTimes(1);
    }

    const failed = store(error, error);
    expect(await settle(failed.held)).toBe(SENTENCES.unread);
    expect(failed.refresh).toHaveBeenCalledTimes(1);
    expect(await settle(store(loading, loading).held)).toBe(SENTENCES.reading);

    const settled = store(ok, ok);
    expect(await settle(settled.held)).toBeUndefined();
    expect(settled.refresh).not.toHaveBeenCalled();
  });
});
