import { describe, expect, it } from 'vitest';

import { evaluate, FIELDS, holds, OPS, ruleOf, type Facts, type Op, type Rule } from './rules';

// What a folder's rules say of a connection: true, false or not known (`undefined`), for each operator, together (AND) and by what is stored. No page.

const rule = (op: Op, value: string, field: Rule['field'] = 'platform'): Rule => ({ field, op, value });
const EKS: Facts = { platform: 'EKS', region: undefined };
const yes = rule('equals', 'EKS');
const no = rule('equals', 'GKE');
const unknown = rule('not-equals', 'us-east-1', 'region');

describe('one rule', () => {
  it('answers true or false of a fact that is known, case aside, for each of the four operators (a whole value for equals, any part of the fact for contains)', () => {
    const table: ReadonlyArray<readonly [Op, string, boolean]> = [['equals', 'eks', true], ['equals', 'gke', false], ['equals', 'ek', false], ['not-equals', 'gke', true], ['not-equals', 'EKS', false], ['contains', 'ks', true], ['contains', 'x', false], ['not-contains', 'x', true], ['not-contains', 'EK', false]];
    expect(table.map(([op, value]) => holds(rule(op, value), EKS))).toEqual(table.map(([, , want]) => want));
    expect(Object.keys(OPS)).toEqual(['equals', 'not-equals', 'contains', 'not-contains']);
  });

  it('is NOT KNOWN of a fact that is not known, for every operator: a negative rule never takes such a connection in, and a positive one never leaves it out as a mismatch', () => {
    expect((Object.keys(OPS) as Op[]).map((op) => holds(rule(op, 'us-east-1', 'region'), EKS))).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('all the rules of a folder', () => {
  it('is true only when every rule is true, false as soon as one is false (whatever else is not known, in any order), not known when none is false and one is not known; no rule matches nothing', () => {
    expect([evaluate(EKS, [yes, yes]), evaluate(EKS, [yes, no]), evaluate(EKS, [no, yes]), evaluate(EKS, [yes, unknown]), evaluate(EKS, [unknown, no]), evaluate(EKS, [no, unknown]), evaluate(EKS, [unknown])]).toEqual([true, false, false, undefined, false, false, undefined]);
    expect([evaluate(EKS, []), evaluate(EKS), evaluate({ platform: undefined, region: undefined }, [])]).toEqual([false, false, false]);
  });

  it('reads by shape and never evaluates what it cannot read (a label key, a name, a later build\'s field or operator, no text value, no object): such an item is not known, so it never adds a connection and never hides a false one; a member it does not know does not matter', () => {
    const items = [{ field: 'label.team', op: 'equals', value: 'x' }, { field: 'name', op: 'equals', value: 'x' }, { field: 'platform', op: 'matches', value: 'x' }, { field: 'platform', op: 'equals', value: 7 }, { field: 'platform', op: 'equals' }, 'rule', null, [yes]];
    expect([Object.keys(FIELDS), items.map(ruleOf)]).toEqual([['platform', 'region'], items.map(() => undefined)]);
    expect(items.map((item) => [evaluate(EKS, [item]), evaluate(EKS, [yes, item]), evaluate(EKS, [no, item])])).toEqual(items.map(() => [undefined, undefined, false]));
    expect(ruleOf({ field: 'region', op: 'contains', value: 'eu', caseSensitive: true, id: 'r1' })).toEqual({ field: 'region', op: 'contains', value: 'eu' });
    expect(ruleOf({ field: 'platform', op: 'equals', value: '' })).toEqual({ field: 'platform', op: 'equals', value: '' });
  });
});
