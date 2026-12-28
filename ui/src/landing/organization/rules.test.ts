import { describe, expect, it } from 'vitest';

import { evaluate, factsOf, FIELDS, holds, OPS, ruleOf, type Op, type Rule } from './rules';

// What a folder's rules say of a connection: true, false or not known (`undefined`), for each field and operator, together (AND) and by what is stored. No page.

const rule = (op: Op, value: string, field: Rule['field'] = 'platform'): Rule => ({ field, op, value });
const ROW = { platform: 'EKS', region: undefined, name: 'Alpha', state: 'connected', tags: ['Prod', 'eu'] };
const EKS = factsOf(ROW);
const yes = rule('equals', 'EKS');
const no = rule('equals', 'GKE');
const unknown = rule('not-equals', 'us-east-1', 'region');

describe('one rule', () => {
  it('answers true or false of a fact that is known, for each of the four operators (a whole value for equals, any part of the fact for contains), folding case and the way an accent is spelled', () => {
    const table: ReadonlyArray<readonly [Op, string, boolean]> = [['equals', 'eks', true], ['equals', 'gke', false], ['equals', 'ek', false], ['not-equals', 'gke', true], ['not-equals', 'EKS', false], ['contains', 'ks', true], ['contains', 'x', false], ['not-contains', 'x', true], ['not-contains', 'EK', false]];
    expect(table.map(([op, value]) => holds(rule(op, value), EKS))).toEqual(table.map(([, , want]) => want));
    expect(Object.keys(OPS)).toEqual(['equals', 'not-equals', 'contains', 'not-contains']);
    const cafe = factsOf({ ...ROW, name: 'Cafe\u0301' });
    expect([holds(rule('equals', 'CAFÉ', 'name'), cafe), holds(rule('contains', 'afé', 'name'), cafe)]).toEqual([true, true]);
  });

  it('is NOT KNOWN of a fact that is not known (a region nothing says, tags not read yet), for every operator: a negative rule never takes such a connection in, and a positive one never leaves it out as a mismatch', () => {
    const unread = factsOf({ ...ROW, tags: undefined });
    expect((Object.keys(OPS) as Op[]).flatMap((op) => [holds(rule(op, 'x', 'region'), EKS), holds(rule(op, 'x', 'tag'), unread)])).toEqual(Array.from({ length: 8 }, () => undefined));
  });

  it('reads the tags as a list: a positive operator wants one tag to say it and a negative one wants no tag to, so that a connection with no tag is in a negative rule and in no positive one; Status is connected or not connected, a closed choice', () => {
    const table: ReadonlyArray<readonly [Op, string, boolean, boolean]> = [['contains', 'ro', true, false], ['equals', 'EU', true, false], ['equals', 'ro', false, false], ['not-contains', 'ro', false, true], ['not-equals', 'eu', false, true], ['not-contains', 'x', true, true]];
    expect(table.map(([op, value]) => [holds(rule(op, value, 'tag'), EKS), holds(rule(op, value, 'tag'), factsOf({ ...ROW, tags: [] }))])).toEqual(table.map(([op, , some, none]) => [some, op.startsWith('not-') ? none : false]));
    expect([holds(rule('equals', 'connected', 'status'), EKS), holds(rule('equals', 'not connected', 'status'), factsOf({ ...ROW, state: 'connecting' }))]).toEqual([true, true]);
    expect([FIELDS.status.ops, FIELDS.status.values]).toEqual([['equals', 'not-equals'], ['connected', 'not connected']]);
  });

  it('reads the environment as a closed choice the person made: true or false of one of the ids, and NOT KNOWN of none set, of an id of a later build and of a key not read, for both operators; a rule that names an id this build does not know is unavailable', () => {
    const at = (environment?: string) => factsOf({ ...ROW, environment });
    const rules = [rule('equals', 'production', 'environment'), rule('not-equals', 'production', 'environment')];
    expect([at('production'), at('staging'), at(), at('preproduction')].map((facts) => rules.map((one) => holds(one, facts)))).toEqual([[true, false], [false, true], [undefined, undefined], [undefined, undefined]]);
    expect([FIELDS.environment.ops, FIELDS.environment.values]).toEqual([['equals', 'not-equals'], ['production', 'staging', 'development', 'testing']]);
    expect([rule('equals', 'preproduction', 'environment'), rule('contains', 'prod', 'environment')].map((one) => ruleOf(one))).toEqual([undefined, undefined]);
  });
});

describe('all the rules of a folder', () => {
  it('is true only when every rule is true, false as soon as one is false (whatever else is not known, in any order), not known when none is false and one is not known; no rule matches nothing, and where `rules` is unavailable as a whole (`undefined`) nothing is known', () => {
    expect([evaluate(EKS, [yes, yes]), evaluate(EKS, [yes, no]), evaluate(EKS, [no, yes]), evaluate(EKS, [yes, unknown]), evaluate(EKS, [unknown, no]), evaluate(EKS, [no, unknown]), evaluate(EKS, [unknown])]).toEqual([true, false, false, undefined, false, false, undefined]);
    expect([evaluate(EKS, []), evaluate(factsOf({ ...ROW, platform: undefined }), []), evaluate(EKS, undefined)]).toEqual([false, false, undefined]);
  });

  it('reads by shape and never evaluates what it cannot read (a label key, a field, an operator or a value of a later build, no text, an empty value, a key beyond field, operator and value, no object): such an item is not known, so it never adds a connection and never hides a false one', () => {
    const items = [{ field: 'label.team', op: 'equals', value: 'x' }, { field: 'version', op: 'equals', value: 'x' }, { field: 'platform', op: 'matches', value: 'x' }, { field: 'platform', op: 'equals', value: 7 }, { field: 'platform', op: 'equals' }, { ...yes, value: '' }, { ...yes, caseSensitive: true }, { ...yes, id: 'r1' }, { field: 'status', op: 'contains', value: 'connected' }, { field: 'status', op: 'equals', value: 'up' }, 'rule', null, [yes]];
    expect(items.map((item) => ruleOf(item))).toEqual(items.map(() => undefined));
    expect(items.map((item) => [evaluate(EKS, [item]), evaluate(EKS, [yes, item]), evaluate(EKS, [no, item])])).toEqual(items.map(() => [undefined, undefined, false]));
    expect([ruleOf(yes), ruleOf({ ...yes, value: '' }, true)]).toEqual([yes, { ...yes, value: '' }]);
  });
});
