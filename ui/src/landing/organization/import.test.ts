import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it, vi } from 'vitest';

import type { Nameable } from '../../connection';
import { isObject } from '../../kinds/object';
import { SENTENCES } from '../../saved/store';

import { admit as admitFolders, change as changeFolders, deleteFolder, editFolder } from './folders';
import { admit as admitIdentities, fill, IDENTITY_LIMITS, refusal } from './identities';
import { legacy, legacyFolders, legacyIds, planOf, run, type Held, type Old } from './import';
import { WHY } from './legacyRules';
import { admit, type MigrationV1 } from './migration';
import { admit as admitRecent, RECENT_LIMITS } from './recent';
import { admit as admitPins, LIMITS } from './schema';
import { change } from './store';
import { diskOf } from './testing';

// The import (`import.ts`): how the previous version's keys are read, how an old id is matched to a connection, what a plan keeps and leaves out of each kind, and what a run writes and in what order. The host's saved data is a stand-in with the host's own rules (`testing.ts`).

const NOW = Date.UTC(2026, 11, 1);
const conn = (id: string, context: unknown) => ({ id, name: id, data: context === undefined ? undefined : { context } });
const LISTED = [conn('use1-1', 'prod-use1'), conn('apse2-1', 'prod-apse2'), conn('apse2-2', 'prod-apse2'), conn('dev-1', 'kind-dev'), conn('none-1', undefined), conn('num-1', 7), conn('case-1', 'Prod-Eu'), conn('proto-1', '__proto__'), conn('cafe-1', 'caf\u00e9')];
const IDS = ['prod-use1', 'kind-dev', 'gone'];
const record = (stored?: unknown): MigrationV1 => {
  const admitted = admit(stored);
  if (admitted.kind !== 'ready') {
    throw new Error('the record was not read');
  }

  return admitted.document;
};
/** What the host holds now: nothing stored is an empty document. */
const held = (pins: readonly string[] = [], identities?: unknown, recent?: unknown, folders?: unknown): Held => {
  const [tags, log, filed] = [admitIdentities(identities), admitRecent(recent), admitFolders(folders)];
  if (tags.kind !== 'ready' || log.kind !== 'ready' || filed.kind !== 'ready') {
    throw new Error('a document was not read');
  }

  return { pins, identities: tags.document, recent: log.document, folders: filed.document };
};
/** The plan for what the previous version said of one context (`prod-use1`, by default), over what is held. */
const given = (said: { tags?: unknown; description?: unknown; avatarColor?: unknown }, now = held(), id = 'prod-use1') => planOf(legacy([], { [id]: said }, undefined, NOW), LISTED, now, record());
const keys = (found: readonly { readonly key: string }[]) => found.map(({ key }) => key);

describe('the previous version\'s keys', () => {
  it('are read for the old ids of the pins: each once and in order; what is not stored, not JSON (the store then holds no value), or not a list of text holds none, and never throws', () => {
    expect(legacyIds(['b', 'a', 'b', '', 7, null, { a: 1 }, 'c'])).toEqual(['b', 'a', 'c']);
    expect([undefined, null, 'a', 7, true, {}, { 0: 'a' }].flatMap((value) => legacyIds(value))).toEqual([]);
  });

  it('give an override\'s display name (for the `name` rules of a folder), tags, description and avatar color and a recent entry\'s time and nothing else: the avatar image, the metric, node shell and debug settings and the access count are never read (reading one throws), and nothing is cleaned', () => {
    const row = (over: object = {}) => {
      const made: Record<string, unknown> = { displayName: 'Prod US', tags: ['prod', 'team-a'], description: 'Primary US cluster\nowner: platform', avatarColor: '#2196F3', ...over };
      for (const member of ['avatar', 'metricConfig', 'nodeShellConfig', 'debugDefaultTemplateId']) {
        Object.defineProperty(made, member, { enumerable: true, get: () => { throw new Error(`${member} was read`); } });
      }

      return made;
    };
    const seen = (lastAccessed: number) => Object.defineProperty({ lastAccessed }, 'accessCount', { enumerable: true, get: () => { throw new Error('accessCount was read'); } });
    const old = legacy(['b'], { 'prod-use1': row(), 'kind-dev': row({ displayName: '', tags: ['dev'], description: '', avatarColor: '' }), 'only-a-name': row({ displayName: 'Only a name', tags: [], description: undefined, avatarColor: undefined }) }, { 'prod-use1': seen(NOW - 5), 'kind-dev': seen(NOW) }, NOW);
    expect(old).toEqual({
      pins: ['b'],
      tags: [['prod-use1', ['prod', 'team-a']], ['kind-dev', ['dev']]],
      notes: [['prod-use1', 'Primary US cluster\nowner: platform']],
      colors: [['prod-use1', '#2196F3']],
      recent: [['prod-use1', NOW - 5], ['kind-dev', NOW]],
      names: [['prod-use1', 'Prod US'], ['only-a-name', 'Only a name']],
      folders: [],
      // What the settings hold is not read; that a connection has them is what the sheet lists as not imported.
      lost: [['prod-use1', 'Prod US'], ['kind-dev', 'kind-dev'], ['only-a-name', 'Only a name']].flatMap(([id, title]) => [{ id: `metricConfig:${id}`, title, detail: 'Prometheus settings' }, { id: `nodeShellConfig:${id}`, title, detail: 'Node shell settings · Set them again in the connection\'s settings' }]),
    });
  });

  it('are total: a value that is not the shape of its key, a row that is no object, an override with every member cleared (`{}`, what the edit page leaves), a member of another type, an empty id, and a time that is no time (not a number, before 2015, which is seconds taken for milliseconds, in the future) say nothing, and an id that is an object\'s own name is an id like another', () => {
    const nothing = legacy(undefined, undefined, undefined, NOW);
    expect([null, 7, 'x', true, [], [{}]].map((value) => legacy(value, value, value, NOW))).toEqual(Array.from({ length: 6 }, () => nothing));
    const rows = { '': { tags: ['x'] }, a: null, b: [], c: 'x', d: 7, e: { tags: 'prod', description: 7, avatarColor: {} }, f: { tags: [7, null, {}], description: '', avatarColor: '' }, g: {} };
    expect(legacy([], rows, rows, NOW)).toEqual(nothing);
    const times = Object.fromEntries([['str', String(NOW - 1_000)], ['nan', Number.NaN], ['inf', Infinity], ['neg', -1], ['zero', 0], ['seconds', 1_764_500_000], ['before', Date.UTC(2014, 11, 31, 23, 59, 59, 999)], ['future', NOW + 1], ['obj', {}], ['since', Date.UTC(2015, 0, 1)], ['now', NOW]].map(([id, lastAccessed]) => [id, { lastAccessed }]));
    expect(legacy([], undefined, times, NOW).recent).toEqual([['since', Date.UTC(2015, 0, 1)], ['now', NOW]]);
    expect(legacy([], { a: { tags: [7, 'x', null, 'y'] } }, undefined, NOW).tags).toEqual([['a', ['x', 'y']]]);
    const named: unknown = JSON.parse('{"__proto__":{"tags":["x"],"description":"d","avatarColor":"#2196F3"},"constructor":{"lastAccessed":1577836800000}}');
    expect(legacy([], named, named, NOW)).toMatchObject({ tags: [['__proto__', ['x']]], notes: [['__proto__', 'd']], recent: [['constructor', 1_577_836_800_000]] });
  });
});

describe('the old ids', () => {
  it('are applied to the one connection whose `data.context` is exactly the id, and to none otherwise: no match is not found, two are applied to neither, and nothing is folded, trimmed, normalized or taken from a prototype', () => {
    const ids = ['prod-use1', 'prod-apse2', 'gone', 'PROD-EU', ' kind-dev', 'kind-dev', '__proto__', 'constructor', 'toString', 'none-1', '7', 'caf\u00e9', 'cafe\u0301'];
    const plan = planOf(legacy(ids), LISTED, held(), record());
    expect(keys(plan.pin.add)).toEqual(['use1-1', 'dev-1', 'proto-1', 'cafe-1']);
    expect([plan.none, plan.many, plan.read]).toEqual([['gone', 'PROD-EU', ' kind-dev', 'constructor', 'toString', 'none-1', '7', 'cafe\u0301'], [['prod-apse2', ['pin']]], 13]);
  });

  it('are left out of a plan that the record holds the mark of the kind for, and the others of the same id are still offered; pins are kept when pinned already (at the limit too) and counted against the limit: what does not fit is left out whole, in order', () => {
    const marked = record({ version: 1, imported: { connections: { 'prod-use1': ['pin'], 'kind-dev': ['tags'] } } });
    const both = planOf(legacy(['prod-use1', 'kind-dev', '__proto__'], { 'kind-dev': { tags: ['dev'] }, 'prod-use1': { tags: ['prod'] } }, undefined, NOW), LISTED, held(['proto-1']), marked);
    expect([keys(both.pin.add), keys(both.pin.kept), keys(both.tags.add), both.none, both.read]).toEqual([['dev-1'], ['proto-1'], ['use1-1'], [], 3]);
    const fill = (...more: string[]) => [...Array.from({ length: LIMITS.pins - 1 }, (_, at) => `k${String(at)}`), ...more];
    const [near, full] = [planOf(legacy(IDS.concat('__proto__')), LISTED, held(fill()), record()), planOf(legacy(IDS.concat('__proto__')), LISTED, held(fill('use1-1')), record())];
    expect([keys(near.pin.add), keys(near.pin.left)]).toEqual([['use1-1'], ['dev-1', 'proto-1']]);
    expect([keys(full.pin.add), keys(full.pin.kept), keys(full.pin.left)]).toEqual([[], ['use1-1'], ['dev-1', 'proto-1']]);
  });
});

describe('what a plan makes of tags, notes and colors', () => {
  const one = { id: 'prod-use1', key: 'use1-1', name: 'use1-1' };

  it('cleans each tag as the pages do and keeps them whole and in order: of two that differ only in case the first spelling stays; an empty one, one over 64 characters and the ones past 16 are left out and counted, and never cut', () => {
    const [long, edge] = ['x'.repeat(IDENTITY_LIMITS.tag + 1), 'y'.repeat(IDENTITY_LIMITS.tag)];
    const later = Array.from({ length: 20 }, (_, at) => `t${String(at)}`);
    const { tags } = given({ tags: [' prod ', 'Prod', 'team\t a\n', '\u200B', '   ', long, edge, ...later] });
    const kept = ['prod', 'team a', edge, ...later.slice(0, 13)];
    expect(tags).toEqual({ add: [{ ...one, value: kept, text: kept.join(', ') }], kept: [], left: [{ ...one, text: '2 empty, 1 too long, 7 over the limit' }] });
    expect(given({ tags: ['', '  '] }).tags.add).toEqual([]);
    expect(given({ tags: ['a', 'A', 'á', 'a\u0301'] }).tags.add[0]?.value).toEqual(['a', 'á']);
  });

  it('writes a note on one line, and leaves one out whole when it is over 512 characters once cleaned: the row says how long it is and nothing of what it says; a note with nothing in it is none', () => {
    expect(given({ description: 'Primary US\ncluster \u200B owner:  platform' }).note.add).toEqual([{ ...one, value: 'Primary US cluster owner: platform', text: 'Primary US cluster owner: platform' }]);
    expect(given({ description: 'a'.repeat(IDENTITY_LIMITS.note) }).note.add).toHaveLength(1);
    const over = given({ description: `${'a'.repeat(IDENTITY_LIMITS.note)}\n b` }).note;
    expect([over.add, over.left]).toEqual([[], [{ ...one, text: 'Too long' }]]);
    expect(given({ description: '  \u200B ' }).note).toEqual({ add: [], kept: [], left: [] });
  });

  it('maps the ten swatches of the previous version to the palette here: four by name, four to the closest colour (the row says so), and pink, brown and any other value to none, which are listed; the hex is read in any case', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['#2196F3', 'blue', 'Blue'], ['#4CAF50', 'green', 'Green'], ['#F44336', 'red', 'Red'], ['#9c27b0', 'purple', 'Purple'],
      ['#FF9800', 'amber', 'Closest: Amber'], ['#FFC107', 'amber', 'Closest: Amber'], ['#009688', 'cyan', 'Closest: Cyan'], ['#607D8B', 'gray', 'Closest: Gray'],
    ];
    for (const [hex, value, text] of cases) {
      expect([hex, given({ avatarColor: hex }).color]).toEqual([hex, { add: [{ ...one, value, text }], kept: [], left: [] }]);
    }

    for (const [hex, word] of [['#E91E63', 'Pink'], ['#795548', 'Brown'], ['#326CE5', 'Other'], ['constructor', 'Other'], ['__proto__', 'Other']]) {
      expect([hex, given({ avatarColor: hex }).color]).toEqual([hex, { add: [], kept: [], left: [{ ...one, text: `No match: ${word}` }] }]);
    }
  });

  it('keeps what a connection has, field by field: tags kept beside a note and a color that are added, a note kept beside tags and a color, a color of a later build kept too; an entry that cannot be read is never written over, and is listed under its own reason and not as what the person has', () => {
    const old = legacy([], Object.fromEntries(['prod-use1', 'kind-dev', '__proto__', 'Prod-Eu'].map((id) => [id, { tags: ['t'], description: 'n', avatarColor: '#F44336' }])), undefined, NOW);
    const identities = { version: 1, entries: { 'use1-1': { tags: ['mine'] }, 'dev-1': { note: 'mine' }, 'proto-1': { color: 'teal' }, 'case-1': { tags: 'broken' } } };
    const plan = planOf(old, LISTED, held([], identities), record());
    expect([plan.tags, plan.note, plan.color].map((part) => [keys(part.add), keys(part.kept), keys(part.left)])).toEqual([
      [['dev-1', 'proto-1'], ['use1-1'], ['case-1']],
      [['use1-1', 'proto-1'], ['dev-1'], ['case-1']],
      [['use1-1', 'dev-1'], ['proto-1'], ['case-1']],
    ]);
    expect(plan.tags.left).toEqual([{ id: 'Prod-Eu', key: 'case-1', name: 'case-1', text: 'Not readable' }]);
  });

  it('gives a connection with no entry a place of the 1,024 when it is given its first field, whether the entries that are there can be read or not, and leaves the later ones out whole, with the sentence of the limit; one that has an entry already needs no place; what is planned is never refused when it is written', () => {
    const entries = { ...Object.fromEntries(Array.from({ length: IDENTITY_LIMITS.entries - 2 }, (_, at) => [`e${String(at)}`, at < 22 ? { tags: 'broken' } : { tags: ['x'] }])), 'proto-1': { environment: 'production' } };
    const said = { tags: ['t'], description: 'n', avatarColor: '#F44336' };
    const old = legacy([], { 'prod-use1': said, 'kind-dev': said, ['__proto__']: said, 'Prod-Eu': said }, undefined, NOW);
    const now = held([], { version: 1, entries });
    const plan = planOf(old, LISTED, now, record());
    expect([plan.tags, plan.note, plan.color].map((part) => [keys(part.add), keys(part.left)])).toEqual(Array.from({ length: 3 }, () => [['use1-1', 'proto-1'], ['dev-1', 'case-1']]));
    expect(plan.note.left.map(({ text }) => text)).toEqual(['Over the limit', 'Over the limit']);
    const written = fill(new Map(plan.tags.add.map(({ key, value }) => [key, { tags: value }])))(now.identities);
    expect(typeof written === 'string' ? written : refusal(now.identities, written)).toBeUndefined();
  });

  it('fills only the free places of the log of recent connections, the newest offered first, and never pushes out what is held: a full log takes none and the rest are listed; what the log has is kept, and what the record holds is not offered', () => {
    const log = (more: number) => ({ version: 1, entries: [...Array.from({ length: more }, (_, at) => ({ key: `k${String(at)}`, at: NOW - 9_000_000 + at })), { key: 'use1-1', at: NOW - 5_000_000 }] });
    const old = legacy([], undefined, { 'prod-use1': { lastAccessed: NOW }, 'kind-dev': { lastAccessed: NOW - 500_000 }, ['__proto__']: { lastAccessed: NOW - 3_000_000 }, 'Prod-Eu': { lastAccessed: NOW - 2_000_000 } }, NOW);
    const [full, two] = [log(RECENT_LIMITS.entries - 1), log(RECENT_LIMITS.entries - 3)].map((entries) => planOf(old, LISTED, held([], undefined, entries), record()).recent);
    expect([keys(full.kept), keys(full.add), keys(full.left)]).toEqual([['use1-1'], [], ['dev-1', 'case-1', 'proto-1']]);
    expect([two.add.map(({ key, value }) => [key, value]), keys(two.left)]).toEqual([[['dev-1', NOW - 500_000], ['case-1', NOW - 2_000_000]], ['proto-1']]);
    expect(full.left[0]?.text).toBe('Log is full');
    const done = record({ version: 1, imported: { connections: { 'kind-dev': ['recent'] } } });
    expect(keys(planOf(old, LISTED, held([], undefined, log(RECENT_LIMITS.entries - 3)), done).recent.add)).toEqual(['case-1', 'proto-1']);
  });
});

type Listed = ReadonlyArray<Nameable & { readonly id: string }>;
const named = (context: string, more: object = {}) => ({ id: `${context}-id`, name: context, data: { context }, ...more });
/** A folder of the previous version, and a rule set of it: its logic and its rules (`[field, operator, value]`). */
const group = (id: string, name: string, connectionIds: readonly unknown[] = [], more: object = {}) => ({ id, name, connectionIds, ...more });
const rules = (logic: string, ...found: ReadonlyArray<readonly [string, string, string]>) => ({ ruleSet: { logic, rules: found.map(([field, operator, value]) => ({ id: 'r', field, operator, value })) } });
const TAG = { field: 'tag', op: 'equals', value: 'prod' } as const;
const AWAY = { field: 'status', op: 'equals', value: 'not connected' } as const;
const GROUPS = [group('g-prod', ' Production ', ['prod-use1', 'kind-dev'], { color: '#FF9800', icon: 'LuShield', ...rules('and', ['tag', 'equals', 'prod'], ['isConnected', 'equals', 'false']) }), group('g-misc', 'Misc', [], { icon: 'LuStar', ...rules('or', ['provider', 'equals', 'eks'], ['id', 'contains', 'x']) })];
const SECTIONS = [{ type: 'connected', collapsed: false }, { type: 'group:g-misc', collapsed: true }, { type: 'group:g-prod', collapsed: false }];
/** The folders of a plan for these groups (and the cards of Home), over what is held, the record and the connections listed. */
const filed = (groups: unknown, sections?: unknown, now = held(), marks?: unknown, listed: Listed = LISTED) => planOf(legacy([], undefined, undefined, NOW, groups, sections), listed, now, record(marks)).folder;
const names = (found: ReadonlyArray<{ readonly name: string }>) => found.map(({ name }) => name);

describe('the folders of the previous version', () => {
  it('are read in the order its navigator showed them: by the place of `group:<id>` among the sections, the folders it has none for after them, each in the order of its list; a card is collapsed when the first section of its group says so; the image of a folder is never read', () => {
    const imaged = (made: object) => Object.defineProperties({ ...made }, { customImage: { enumerable: true, get: () => { throw new Error('customImage was read'); } }, iconAssetId: { enumerable: true, get: () => { throw new Error('iconAssetId was read'); } } });
    const groups = [group('a', 'A'), group('b', 'B'), group('c', 'C', ['x', 'x', 7, '', 'y']), group('d', 'D')].map(imaged);
    const sections = [{ type: 'connected', collapsed: true }, { type: 'group:d', collapsed: true }, null, 'x', { type: 'group:b' }, { type: 'group:d', collapsed: false }, { type: 'group:gone', collapsed: true }, { type: 'group:a', collapsed: 'yes' }];
    expect(legacyFolders(groups, sections).map(({ id, collapsed, members }) => [id, collapsed, members])).toEqual([['d', true, []], ['b', false, []], ['a', false, []], ['c', false, ['x', 'y']]]);
    expect(legacyFolders(groups, undefined).map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('are total: what is no list gives none, a group with no text for an id or a name is none, a repeated id counts once, and a rule set is read as it is (none, no list, a list)', () => {
    const odd = [null, 7, 'x', [], {}, { id: '', name: 'n' }, { id: 'a' }, { id: 7, name: 'n' }, group('ok', 'First'), group('ok', 'Second'), { ...group('__proto__', 'Proto', ['__proto__']), color: 7, icon: {} }];
    expect(legacyFolders(odd, odd).map(({ id, name, members, color, icon }) => [id, name, members, color, icon])).toEqual([['ok', 'First', [], undefined, undefined], ['__proto__', 'Proto', ['__proto__'], undefined, undefined]]);
    expect([undefined, null, 'x', 7, {}, true].map((value) => legacyFolders(value, value))).toEqual(Array.from({ length: 6 }, () => []));
    const sets = [undefined, null, { logic: 'and', rules: [] }, { logic: 'or', rules: [1] }, 7, 'x', [], { logic: 'and' }, { rules: 'x' }];
    expect(sets.map((ruleSet) => legacyFolders([{ id: 'a', name: 'A', ruleSet }], undefined)[0]?.rules)).toEqual([[], [], [], [1], undefined, undefined, undefined, undefined, undefined]);
  });

  it('are named as the pages name a folder, cleaned: one that has the name of a folder here (without regard to case, and an earlier one of the plan counts) is kept as it is and gets nothing, not its members either; a name that is nothing or over 80 characters is left out; what the record holds is not planned', () => {
    const mine = { version: 1, folders: [{ id: 'mine', name: 'PRODUCTION', members: ['other'], rules: { mode: 'all', items: [{ field: 'tag', op: 'equals', value: 'x' }] } }] };
    const groups = [group('g1', '  Prod\u202Euction ', ['prod-use1']), group('g2', ' Dev \t Team ', ['kind-dev']), group('g3', 'dev team', ['prod-use1']), group('g4', ' \u200B '), group('g5', 'x'.repeat(81)), group('g6', 'x'.repeat(80)), group('g7', 'Done')];
    const plan = filed(groups, undefined, held([], undefined, undefined, mine), { version: 1, imported: { connections: { g7: ['folder'] } } });
    expect([names(plan.add), names(plan.kept), plan.left.map(({ id, text }) => [id, text])]).toEqual([['Dev Team', 'x'.repeat(80)], ['Production', 'dev team'], [['g4', 'Name not allowed'], ['g5', 'Name not allowed']]]);
  });

  it('come only when every member names exactly one connection: a folder with one that names none, or two, is left out with its label and not recorded, and a later import brings it once they are found', () => {
    const plan = filed([group('g', 'G', ['prod-use1', 'kind-dev']), group('h', 'H', ['prod-use1', 'gone']), group('i', 'I', ['prod-apse2']), group('j', 'J', ['none-1', 'gone']), group('k', 'K')]);
    expect([plan.add.map(({ value, text }) => [value.members, text]), plan.left.map(({ name, text }) => [name, text])]).toEqual([[[['use1-1', 'dev-1'], '2 connections'], [[], '0 connections']], [['H', 'Members not found'], ['I', 'Members in two kubeconfigs'], ['J', 'Members not found']]]);
    expect(filed([group('h', 'H', ['prod-use1', 'gone'])], undefined, held(), undefined, [...LISTED, conn('gone-1', 'gone')]).add.map(({ value }) => value.members)).toEqual([['use1-1', 'gone-1']]);
  });

  it('wait while no connection is listed: nothing is planned, kept or left out, not even a folder with no members and a `name` rule, and once they are listed the folders are planned', () => {
    const groups = [group('g', 'G', [], rules('and', ['name', 'contains', 'prod'])), group('h', 'H')];
    const now = held([], undefined, undefined, { version: 1, folders: [{ id: 'x', name: 'h', members: [] }] });
    expect([[], LISTED].map((listed) => {
      const { add, kept, left } = filed(groups, undefined, now, undefined, listed);
      return [add.length, kept.length, left.length];
    })).toEqual([[0, 0, 0], [1, 1, 0]]);
  });

  it('bring a tag rule only while no tag of a listed connection was cut by a limit (one too long, or past 16): else the folder comes with its members and no rules, labelled', () => {
    const tagged = group('t', 'T', ['kind-dev'], rules('and', ['tag', 'contains', 'prod']));
    const built = (tags: readonly string[], id = 'prod-use1') => planOf(legacy([], { [id]: { tags } }, undefined, NOW, [tagged]), LISTED, held(), record()).folder.add[0].value;
    expect([built(['prod']).rules.length, built(['x'.repeat(65), 'prod']).refused, built(Array.from({ length: 17 }, (_, at) => `t${String(at)}`)).refused, built(['', ' ']).refused, built(['x'.repeat(65)], 'gone').refused]).toEqual([1, WHY.cut, WHY.cut, undefined, undefined]);
  });

  it('stop at the limits, whole and in the old order: the first folder that does not fit under 32 folders, or whose members would take all the folders past 1,024 connections, is left out with every later one that would add a folder (what is held counts); a folder that is only kept is kept', () => {
    const wide = Array.from({ length: 100 }, (_, at) => conn(`k${String(at)}`, `ctx${String(at)}`));
    const [ids, big] = [(from: number, count: number) => Array.from({ length: count }, (_, at) => `ctx${String(from + at)}`), { version: 1, folders: [{ id: 'big', name: 'Big', members: Array.from({ length: 1_000 }, (_, at) => `m${String(at)}`) }] }];
    const members = filed([group('a', 'A', ids(0, 20)), group('b', 'B', ids(20, 20)), group('c', 'C', ids(40, 4)), group('d', 'big', ids(50, 5))], undefined, held([], undefined, undefined, big), undefined, wide);
    expect([names(members.add), members.left.map(({ name, text }) => [name, text]), names(members.kept)]).toEqual([['A'], [['B', 'Over the limit'], ['C', 'Over the limit']], ['big']]);
    expect(names(filed([group('a', 'A', ids(0, 24))], undefined, held([], undefined, undefined, big), undefined, wide).add)).toEqual(['A']);
    const full = { version: 1, folders: Array.from({ length: 31 }, (_, at) => ({ id: `f${String(at)}`, name: `Mine ${String(at)}`, members: [] })) };
    const next = filed([group('a', 'A'), group('b', 'B'), group('c', 'C'), group('d', 'mine 3')], undefined, held([], undefined, undefined, full));
    expect([names(next.add), next.left.map(({ text }) => text), names(next.kept)]).toEqual([['A'], ['Over the limit', 'Over the limit'], ['mine 3']]);
  });

  it('take the color and icon of the previous version that have a match here (four colors by name, orange and yellow as amber, teal as cyan, slate as gray; the seven icons that have a preset) and the default for the rest, however odd a value is', () => {
    const looks = [['#2196F3', 'LuFolder'], ['#ff9800', 'LuTestTube'], ['#FFC107', 'LuBox'], ['#009688', 'LuServer'], ['#607D8B', 'LuShield'], ['#4CAF50', 'LuGlobe'], ['#F44336', 'LuWrench'], ['#9C27B0', 'LuStar'], ['#E91E63', 'LuCloud'], ['#795548', 'constructor'], ['#123456', '__proto__'], [undefined, undefined]] as const;
    const plan = filed(looks.map(([color, icon], at) => group(`g${String(at)}`, `G${String(at)}`, [], { color, icon })));
    expect(plan.add.map(({ value }) => [value.color, value.icon])).toEqual([['blue', 'folder'], ['amber', 'flask-conical'], ['amber', 'boxes'], ['cyan', 'server'], ['gray', 'shield'], ['green', 'globe'], ['red', 'wrench'], ['purple', undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  });

  it('bring the rules of a folder whole or not at all, and say why: one rule that cannot come across leaves the folder its connections and no rules; the `name` rules come across only while every connection is called here what the previous version called it', () => {
    const [tag, away] = [['tag', 'equals', 'prod'], ['isConnected', 'equals', 'false']] as const;
    const plan = filed([group('a', 'A', ['kind-dev'], rules('and', tag, away)), group('b', 'B', ['kind-dev'], rules('and', tag, ['provider', 'equals', 'eks'])), group('c', 'C', [], rules('or', tag, away)), group('d', 'D', [], { ruleSet: { logic: 'and', rules: [] } }), group('e', 'E', ['kind-dev'])]);
    expect(plan.add.map(({ value }) => [value.members, value.rules, value.refused])).toEqual([[['dev-1'], [TAG, { field: 'status', op: 'equals', value: 'not connected' }], undefined], [['dev-1'], [], WHY.provider], [[], [], WHY.or], [[], [], undefined], [['dev-1'], [], undefined]]);

    const [listed, called, labelled] = [[named('prod-use1'), named('kind-dev')], group('n', 'N', [], rules('and', ['name', 'contains', 'prod'])), (path: string) => ({ labels: { 'kubeconfig.path': path } })];
    const got = (list: Listed, overrides?: unknown) => {
      const { refused, rules: items } = planOf(legacy([], overrides, undefined, NOW, [called]), list, held(), record()).folder.add[0].value;
      return refused ?? items.length;
    };
    expect([
      got(listed), got(listed, { 'prod-use1': { displayName: 'prod-use1' } }), got(listed, { 'prod-use1': { displayName: 7 } }),
      got(listed, { 'prod-use1': { displayName: 'Prod US' } }), got([...listed, { id: 'eks', name: 'prod-euw1', data: { context: 'arn:aws:eks:eu-west-1:1:cluster/prod-euw1' } }]), got([...listed, { id: 'bare', name: 'bare' }]),
      got([named('prod-use1', labelled('/a/config')), { ...named('prod-use1', labelled('/b/other')), id: 'second' }]),
    ]).toEqual([1, 1, 1, WHY.name, WHY.name, WHY.name, WHY.name]);
  });
});

describe('the names of the previous version', () => {
  const OVERRIDES = { 'prod-use1': { displayName: 'Production East' }, 'prod-apse2': { displayName: ' Sydney ' }, 'kind-dev': { displayName: 'kind-dev' }, gone: { displayName: 'Gone' } };
  const renaming = (named: readonly string[] = []): Held => ({ ...held(), renaming: { named: new Set(named) } });
  const said = (now: Held, stored?: unknown) => planOf(legacy([], OVERRIDES, undefined, NOW), LISTED, now, record(stored));
  const rows = (part: ReturnType<typeof said>['name']) => [part.add.map(({ key, value }) => [key, value]), keys(part.kept), part.left.map(({ key, text }) => [key, text])];

  it('go to the connections of their context, to both where two contexts have the same name', () => {
    const plan = said(renaming());
    expect(rows(plan.name)).toEqual([[['use1-1', 'Production East'], ['apse2-1', 'Sydney'], ['apse2-2', 'Sydney']], [], []]);
    expect([plan.none, plan.many]).toEqual([['gone'], []]);
  });

  it('leave a name the person gave here, and are not offered again once recorded', () => {
    expect(rows(said(renaming(['use1-1'])).name)).toEqual([[['apse2-1', 'Sydney'], ['apse2-2', 'Sydney']], ['use1-1'], []]);
    expect(rows(said(renaming(), { version: 1, imported: { connections: { 'prod-apse2': ['name'] } } }).name)).toEqual([[['use1-1', 'Production East']], [], []]);
  });

  it('are listed as left out where the host cannot rename', () => {
    expect(rows(said(held()).name)).toEqual([[], [], [['use1-1', 'Cannot be renamed here'], ['apse2-1', 'Cannot be renamed here'], ['apse2-2', 'Cannot be renamed here']]]);
  });

  it('are given through the host before anything is recorded, and a refusal stops the import with its sentence', async () => {
    const { stores, disks, log } = rig();
    const rename = vi.fn<NonNullable<ConnectionsHostV1['rename']>>(() => Promise.resolve({ ok: true }));
    const go = () => run({ ...stores, organization: { change: (operation) => change(stores.organization, operation) }, rename }, said(renaming()));
    rename.mockResolvedValueOnce({ ok: false, reason: 'The plugin is restarting.' });
    expect([await go(), log]).toEqual(['The plugin is restarting.', []]);
    rename.mockClear();
    expect(await go()).toEqual([3, 0, 0, 0, 0, 0, 0]);
    expect(rename.mock.calls).toEqual([['use1-1', 'Production East'], ['apse2-1', 'Sydney'], ['apse2-2', 'Sydney']]);
    expect(disks.migration.stored()).toMatchObject({ imported: { connections: { 'prod-use1': ['name'], 'prod-apse2': ['name'] } } });
  });
});

/** The host's five documents as a run writes them, each over a disk of its own: every swap is logged by key, and the one numbered `failing.at` (from 0, over all of them) is refused. */
function rig(first: { pins?: readonly string[]; identities?: unknown; recent?: unknown; folders?: unknown } = {}) {
  const disks = { organization: diskOf({ version: 1, pins: first.pins ?? ['keep'] }), identities: diskOf(first.identities), recent: diskOf(first.recent), folders: diskOf(first.folders), migration: diskOf() };
  const log: string[] = [];
  const failing = { at: -1 };
  const store = (key: keyof typeof disks): PluginData => {
    const window = disks[key].window();
    return {
      ...window,
      swap: (revision, value) => {
        log.push(key);
        return log.length - 1 === failing.at ? Promise.resolve({ kind: 'failed', error: new Error('disk') }) : window.swap(revision, value);
      },
    };
  };
  const stores = { organization: store('organization'), identities: store('identities'), recent: store('recent'), folders: store('folders'), record: store('migration') };
  const heldNow = (): Held => {
    const pins = admitPins(disks.organization.stored());
    return held(pins.kind === 'ready' ? pins.organization.pins : [], disks.identities.stored(), disks.recent.stored(), disks.folders.stored());
  };
  const plan = (old: Old) => planOf(old, LISTED, heldNow(), record(disks.migration.stored()));
  const go = (old: Old, made = plan(old)) => run({ ...stores, organization: { change: (operation) => change(stores.organization, operation) } }, made);
  /** What every document says, but when the record was written and what ids the folders were given. */
  const settled = () => {
    const [written, filed] = [disks.migration.stored(), disks.folders.stored()];
    return { pins: disks.organization.stored(), identities: disks.identities.stored(), recent: disks.recent.stored(), folders: isObject(filed) && Array.isArray(filed.folders) ? { ...filed, folders: filed.folders.map((one: unknown) => (isObject(one) ? { ...one, id: typeof one.id } : one)) } : filed, record: isObject(written) ? { ...written, at: typeof written.at } : written };
  };
  return { disks, stores, log, failing, plan, go, settled };
}

describe('a run', () => {
  const ALL = legacy(IDS, { 'prod-use1': { tags: ['prod', 'Team A'], description: 'Primary', avatarColor: '#FF9800' }, 'kind-dev': { tags: ['dev'] }, ['__proto__']: { avatarColor: '#E91E63' } }, { 'prod-use1': { lastAccessed: NOW - 1_000 }, 'kind-dev': { lastAccessed: NOW } }, NOW, GROUPS, SECTIONS);

  it('writes the pins, then the identities (the tags, notes and colors of every connection, in one write), then the recent connections, then the folders (in one write, after the ones there, in the old order) and THEN the record with the marks of every kind, each key whole by one swap, and what was there stays; a second run with nothing new writes nothing', async () => {
    const mine = { id: 'mine', name: 'Mine', members: ['keep'] };
    const { disks, log, go } = rig({ pins: ['dev-1', 'keep'], identities: { version: 1, entries: { 'dev-1': { note: 'mine' } } }, recent: { version: 1, entries: [{ key: 'old', at: 1 }] }, folders: { version: 1, folders: [mine] } });
    expect(await go(ALL)).toEqual([0, 1, 2, 1, 1, 2, 2]);
    expect(log).toEqual(['organization', 'identities', 'recent', 'folders', 'migration']);
    expect(disks.organization.stored()).toEqual({ version: 1, pins: ['dev-1', 'keep', 'use1-1'] });
    expect(disks.identities.stored()).toEqual({ version: 1, entries: { 'dev-1': { note: 'mine', tags: ['dev'] }, 'use1-1': { tags: ['prod', 'Team A'], note: 'Primary', color: 'amber' } } });
    expect(disks.recent.stored()).toEqual({ version: 1, entries: [{ key: 'dev-1', at: NOW }, { key: 'use1-1', at: NOW - 1_000 }, { key: 'old', at: 1 }] });
    expect(disks.folders.stored()).toEqual({
      version: 1,
      folders: [mine, { id: expect.any(String), name: 'Misc', members: [], collapsed: true }, { id: expect.any(String), name: 'Production', members: ['use1-1', 'dev-1'], color: 'amber', icon: 'shield', rules: { mode: 'all', items: [TAG, AWAY] } }],
    });
    expect(disks.migration.stored()).toEqual({
      version: 1,
      at: expect.any(Number),
      imported: { connections: { 'prod-use1': ['pin', 'tags', 'note', 'color', 'recent'], 'kind-dev': ['pin', 'tags', 'recent'], 'g-prod': ['folder'], 'g-misc': ['folder'] } },
    });
    log.length = 0;
    expect([await go(ALL), log]).toEqual([[0, 0, 0, 0, 0, 0, 0], []]);
  });

  it('records a mark for every old folder, so that Import again makes neither a folder the person deleted or renamed nor puts back a member they removed; a folder named like one that is here is kept as it is, and recorded', async () => {
    const mine = { id: 'mine', name: 'MISC', members: ['keep'], color: 'red', rules: { mode: 'all', items: [{ field: 'region', op: 'equals', value: 'eu' }] } };
    const { disks, stores, log, plan, go } = rig({ folders: { version: 1, folders: [mine] } });
    const read = () => {
      const admitted = admitFolders(disks.folders.stored());
      return admitted.kind === 'ready' ? admitted.document.folders : [];
    };
    expect(await go(ALL)).toEqual([0, 2, 2, 1, 1, 2, 1]);
    expect([disks.folders.stored(), record(disks.migration.stored()).marks.get('g-misc')]).toEqual([{ version: 1, folders: [mine, expect.objectContaining({ name: 'Production', members: ['use1-1', 'dev-1'] })] }, ['folder']]);
    // The person renames the imported folder and takes a member out, and Import again changes neither; then they delete it, and it does not come back.
    const { id } = read()[1];
    await changeFolders(stores.folders, editFolder(id, { name: 'Prod 2', remove: ['use1-1'] }));
    log.length = 0;
    expect([plan(ALL).folder, await go(ALL), log]).toEqual([{ add: [], kept: [], left: [] }, [0, 0, 0, 0, 0, 0, 0], []]);
    expect(read().map(({ name, members }) => [name, [...members]])).toEqual([['MISC', ['keep']], ['Prod 2', ['dev-1']]]);
    await changeFolders(stores.folders, deleteFolder(id));
    log.length = 0;
    expect([await go(ALL), log, disks.folders.stored()]).toEqual([[0, 0, 0, 0, 0, 0, 0], [], { version: 1, folders: [mine] }]);
  });

  it('writes what the plan names and no more: the record never holds what a limit left out (a later run retries it), and a pin that was there when the plan was made and is gone now is not pinned again', async () => {
    const full = rig({ pins: Array.from({ length: LIMITS.pins - 1 }, (_, at) => `k${String(at)}`) });
    expect(await full.go(legacy(IDS))).toEqual([0, 1, 0, 0, 0, 0, 0]);
    expect([[...record(full.disks.migration.stored()).marks.keys()], keys(full.plan(legacy(IDS)).pin.left)]).toEqual([['prod-use1'], ['dev-1']]);

    const stale = rig({ pins: ['keep', 'use1-1'] });
    const made = stale.plan(legacy(IDS));
    stale.disks.organization.plant({ version: 1, pins: ['keep'] });
    expect(await stale.go(legacy(IDS), made)).toEqual([0, 1, 0, 0, 0, 0, 0]);
    expect([stale.disks.organization.stored(), [...record(stale.disks.migration.stored()).marks.keys()]]).toEqual([{ version: 1, pins: ['keep', 'dev-1'] }, ['kind-dev', 'prod-use1']]);
  });

  it('says what it WROTE and not what the plan said: what another window wrote first is not counted, and a log that has filled up since takes no more', async () => {
    const { disks, plan, go } = rig();
    const made = plan(ALL);
    disks.organization.plant({ version: 1, pins: ['keep', 'use1-1', 'dev-1'] });
    disks.identities.plant({ version: 1, entries: { 'use1-1': { tags: ['theirs'] } } });
    disks.recent.plant({ version: 1, entries: Array.from({ length: RECENT_LIMITS.entries }, (_, at) => ({ key: `k${String(at)}`, at: at + 1 })) });
    disks.folders.plant({ version: 1, folders: [{ id: 'theirs', name: 'production', members: [] }] });
    expect(await go(ALL, made)).toEqual([0, 0, 1, 1, 1, 0, 1]);
    expect(disks.identities.stored()).toEqual({ version: 1, entries: { 'use1-1': { tags: ['theirs'], note: 'Primary', color: 'amber' }, 'dev-1': { tags: ['dev'] } } });
  });

  it('is restartable at every write: a failure at any one of the five leaves what was written whole and nothing recorded past it, and a run again completes into the very documents a clean run makes, adds nothing twice, and then writes nothing', async () => {
    const clean = rig();
    expect(await clean.go(ALL)).toEqual([0, 2, 2, 1, 1, 2, 2]);
    const [want, rest] = [clean.settled(), [[0, 2, 2, 1, 1, 2, 2], [0, 0, 2, 1, 1, 2, 2], [0, 0, 0, 0, 0, 2, 2], [0, 0, 0, 0, 0, 0, 2], [0, 0, 0, 0, 0, 0, 0]]];
    expect(clean.log).toHaveLength(5);
    for (let at = 0; at < clean.log.length; at += 1) {
      const { disks, log, failing, go, settled } = rig();
      failing.at = at;
      expect([at, await go(ALL), log]).toEqual([at, SENTENCES.unsaved, clean.log.slice(0, at + 1)]);
      expect([at, disks.migration.writes()]).toEqual([at, 0]);
      failing.at = -1;
      log.length = 0;
      expect([at, await go(ALL), settled()]).toEqual([at, rest[at], want]);
      log.length = 0;
      expect([at, await go(ALL), log]).toEqual([at, [0, 0, 0, 0, 0, 0, 0], []]);
    }
  });
});
