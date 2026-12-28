import { describe, expect, it } from 'vitest';

import { FOLDER_LIMITS } from './folders';
import { translated, WHY } from './legacyRules';
import { evaluate, factsOf, type Rule } from './rules';

// What a folder's rules in the previous version come to here (`legacyRules.ts`): the whole table of its fields and operators, a folder gets ALL of its rules or none, and what comes across matches exactly the connections the previous version's own evaluator matched.

type OldRule = { readonly id: string; readonly field: string; readonly operator: string; readonly value: string };
const rule = (field: string, operator: string, value: string): OldRule => ({ id: 'r', field, operator, value });
const holds = (name: boolean, tag = true) => ({ name: () => name, tag: () => tag });
const yes = holds(true);
const of = (field: Rule['field'], op: Rule['op'], value: string): Rule => ({ field, op, value });

describe('the rules of a folder of the previous version', () => {
  it('come across as the one rule that matches the same connections, or are refused with their label: every field and operator there was, and the limits of a value, which must be what the import leaves of it once cleaned', () => {
    const table: ReadonlyArray<readonly [string, string, string, Rule | string]> = [
      ['tag', 'equals', 'Prod', of('tag', 'equals', 'Prod')], ['tag', 'contains', 'od', of('tag', 'contains', 'od')], ['tag', 'equals', 'x'.repeat(64), of('tag', 'equals', 'x'.repeat(64))],
      ['tag', 'not_equals', 'x', WHY.tag], ['tag', 'not_contains', 'x', WHY.tag],
      ['tag', 'exists', '', WHY.operator], ['tag', 'not_exists', '', WHY.operator], ['tag', 'matches_regex', '^p', WHY.operator], ['tag', 'toString', 'x', WHY.operator],
      ['isConnected', 'equals', 'true', of('status', 'equals', 'connected')], ['isConnected', 'equals', 'FALSE', of('status', 'equals', 'not connected')],
      ['isConnected', 'not_equals', 'True', of('status', 'not-equals', 'connected')], ['isConnected', 'not_equals', 'false', of('status', 'not-equals', 'not connected')],
      ['isConnected', 'contains', 't', WHY.connected], ['isConnected', 'not_contains', 'true', WHY.connected], ['isConnected', 'equals', 'yes', WHY.connected], ['isConnected', 'equals', '', WHY.connected], ['isConnected', 'exists', '', WHY.connected],
      ['name', 'equals', 'prod', of('name', 'equals', 'prod')], ['name', 'not_equals', 'prod', of('name', 'not-equals', 'prod')], ['name', 'contains', 'p', of('name', 'contains', 'p')], ['name', 'not_contains', 'p', of('name', 'not-contains', 'p')],
      ['name', 'matches_regex', 'p.*', WHY.operator], ['name', 'not_exists', '', WHY.operator],
      ['provider', 'equals', 'eks', WHY.provider], ['id', 'equals', 'x', WHY.field], ['label:region', 'contains', 'eu', WHY.field], ['metadata:kubernetes.server_url', 'equals', 'x', WHY.field], ['data:server_url', 'exists', '', WHY.field],
      ['tag', 'equals', '', WHY.value], ['tag', 'contains', 'x'.repeat(65), WHY.value], ['name', 'equals', '', WHY.value], ['Tag', 'equals', 'x', WHY.unreadable], ['', 'equals', 'x', WHY.unreadable],
      ['tag', 'equals', 'e\u0301', WHY.value], ['tag', 'equals', '\u00e9', of('tag', 'equals', '\u00e9')], ['tag', 'contains', 'pro\u200Bd', WHY.value], ['tag', 'equals', 'a  b', WHY.value], ['tag', 'equals', 'a\tb', WHY.value], ['tag', 'equals', ' x', WHY.value], ['name', 'contains', 'x ', WHY.value], ['tag', 'equals', 'a b', of('tag', 'equals', 'a b')],
    ];
    for (const [field, operator, value, want] of table) {
      expect([field, operator, value, translated('and', [rule(field, operator, value)], yes)]).toEqual([field, operator, value, typeof want === 'string' ? want : [want]]);
    }

    // The names are asked about only for a `name` rule and the tags only for a `tag` rule: a name rule is refused when the names differ, a tag rule when a limit cut a tag.
    const [named, cut] = [holds(false), holds(true, false)];
    expect([translated('and', [rule('name', 'equals', 'x')], named), translated('and', [rule('tag', 'equals', 'x'), rule('isConnected', 'equals', 'true')], named), translated('and', [rule('tag', 'contains', 'x')], cut), translated('and', [rule('name', 'equals', 'x'), rule('isConnected', 'equals', 'true')], cut)]).toEqual([WHY.name, [of('tag', 'equals', 'x'), of('status', 'equals', 'connected')], WHY.cut, [of('name', 'equals', 'x'), of('status', 'equals', 'connected')]]);
  });

  it('are refused when they cannot be read: a rule set that is no list, a rule that is no object or has a member that is no text; and never throw', () => {
    const odd: unknown[] = [null, 7, 'x', [], {}, { field: 7, operator: 'equals', value: 'x' }, { field: 'tag', operator: ['equals'], value: 'x' }, { field: 'tag', operator: 'equals', value: 7 }, { field: 'tag', operator: 'equals' }];
    for (const one of odd) {
      expect([one, translated('and', [one], yes)]).toEqual([one, WHY.unreadable]);
    }

    expect(translated('and', undefined, yes)).toBe(WHY.unreadable);
  });

  it('keep the logic: `and` is every rule, any other logic was "or" there (one rule reads the same either way), none have nothing to bring, and nine rules are too many whatever the logic', () => {
    const two = [rule('tag', 'equals', 'a'), rule('tag', 'equals', 'b')];
    expect(['and', 'or', 'AND', undefined, 7].map((logic) => translated(logic, two, yes))).toEqual([[of('tag', 'equals', 'a'), of('tag', 'equals', 'b')], WHY.or, WHY.or, WHY.or, WHY.or]);
    expect(['and', 'or', undefined].map((logic) => translated(logic, two.slice(0, 1), yes))).toEqual(Array.from({ length: 3 }, () => [of('tag', 'equals', 'a')]));
    expect(translated('or', [], yes)).toEqual([]);
    const many = (count: number) => Array.from({ length: count }, (_, at) => rule('tag', 'equals', `t${String(at)}`));
    expect([translated('and', many(FOLDER_LIMITS.rules), yes), translated('and', many(FOLDER_LIMITS.rules + 1), yes), translated('or', many(FOLDER_LIMITS.rules + 1), yes)]).toEqual([many(FOLDER_LIMITS.rules).map(({ value }) => of('tag', 'equals', value)), WHY.count, WHY.count]);
  });

  it('are all brought or none, never some: of every set of up to three rules from a pool that mixes what comes across with what does not, under either logic, the result is every rule at its place or a sentence, and one rule that is refused refuses the folder', () => {
    const pool = [rule('tag', 'equals', 'prod'), rule('isConnected', 'equals', 'false'), rule('name', 'contains', 'a'), rule('tag', 'not_equals', 'x'), rule('provider', 'equals', 'eks'), rule('label:a', 'equals', 'b'), rule('id', 'equals', 'c'), rule('tag', 'matches_regex', 'p'), rule('tag', 'exists', ''), rule('tag', 'equals', '')];
    const sets = pool.flatMap((a) => [[a], ...pool.flatMap((b) => [[a, b], ...pool.map((c) => [a, b, c])])]);
    const alone = pool.map((one) => translated('and', [one], yes));
    expect(alone.filter((got) => typeof got !== 'string')).toHaveLength(3);
    for (const logic of ['and', 'or']) {
      for (const set of sets) {
        const [got, each] = [translated(logic, set, yes), set.map((one) => alone[pool.indexOf(one)])];
        // A folder is brought when every one of its rules is (and the logic can be written), and then it has every one of them, in order.
        expect([logic, set, typeof got !== 'string']).toEqual([logic, set, each.every((one) => typeof one !== 'string') && (logic === 'and' || set.length === 1)]);
        if (typeof got === 'string') {
          expect(Object.values(WHY)).toContain(got);
        } else {
          expect(got).toEqual(each.flat());
        }
      }
    }
  });

  it('match exactly the connections the previous version\'s evaluator matched, whichever tags, state and name a connection has: every rule that comes across, alone and in pairs', () => {
    const test = (value: string, operator: string, target: string): boolean => {
      const [have, want] = [value.toLowerCase(), target.toLowerCase()];
      return operator === 'equals' ? have === want : operator === 'not_equals' ? have !== want : operator === 'contains' ? have.includes(want) : !have.includes(want);
    };
    /** `utils/folderRules.ts` of the previous version: a tag rule holds when ANY tag does, whatever the operator. */
    const before = ({ field, operator, value }: OldRule, on: { tags: string[]; connected: boolean; name: string }): boolean =>
      field === 'tag' ? on.tags.some((tag) => test(tag, operator, value)) : test(field === 'name' ? on.name : String(on.connected), operator, value);
    const pool = [
      ...['equals', 'contains'].flatMap((operator) => ['prod', 'PROD', 'od', 'dev', 'x'].map((value) => rule('tag', operator, value))),
      ...['equals', 'not_equals'].flatMap((operator) => ['true', 'false', 'TRUE', 'False'].map((value) => rule('isConnected', operator, value))),
      ...['equals', 'not_equals', 'contains', 'not_contains'].flatMap((operator) => ['dev', 'Prod-EU', 'e'].map((value) => rule('name', operator, value))),
    ];
    const sets = pool.flatMap((a) => [[a], ...pool.map((b) => [a, b])]);
    const world = ['prod-eu', 'Dev', 'kind-dev'].flatMap((name) => [[], ['prod'], ['Prod', 'dev'], ['production', 'x'], ['DEV']].flatMap((tags) => [true, false].map((connected) => ({ tags, connected, name }))));
    for (const set of sets) {
      const items = translated('and', set, yes);
      expect(typeof items).not.toBe('string');
      for (const on of world) {
        const facts = factsOf({ platform: undefined, region: undefined, name: on.name, state: on.connected ? 'connected' : 'stopped', tags: on.tags });
        expect([set, on, evaluate(facts, items as readonly Rule[])]).toEqual([set, on, set.every((one) => before(one, on))]);
      }
    }
  });
});
