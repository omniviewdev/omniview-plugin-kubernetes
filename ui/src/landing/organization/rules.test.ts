import { describe, expect, it } from 'vitest';

import { evaluate, FIELDS, holds, OPS, ruleOf, type Facts, type Op, type Rule } from './rules';

// What a folder's rules say of a connection: true, false or not known (`undefined`), for each operator, together (AND) and by what is stored. No page.

const rule = (op: Op, value: string, field: Rule['field'] = 'platform'): Rule => ({ field, op, value });
const EKS: Facts = { platform: 'EKS', region: undefined };

describe('one rule', () => {
  it('answers true or false of a fact that is known, case aside, for each of the four operators', () => {
    const table: ReadonlyArray<readonly [Op, string, boolean]> = [
      ['equals', 'eks', true],
      ['equals', 'gke', false],
      ['not-equals', 'gke', true],
      ['not-equals', 'EKS', false],
      ['contains', 'ek', true],
      ['contains', 'x', false],
      ['not-contains', 'x', true],
      ['not-contains', 'EK', false],
    ];
    expect(table.map(([op, value]) => holds(rule(op, value), EKS))).toEqual(table.map(([, , want]) => want));
    expect(Object.keys(OPS)).toEqual(['equals', 'not-equals', 'contains', 'not-contains']);
  });

  it('is NOT KNOWN of a fact that is not known, for every operator: a negative rule never takes such a connection in, and a positive one never leaves it out as a mismatch', () => {
    for (const op of Object.keys(OPS) as Op[]) {
      expect(holds(rule(op, 'us-east-1', 'region'), EKS)).toBeUndefined();
    }
  });
});

describe('all the rules of a folder', () => {
  const yes = rule('equals', 'EKS');
  const no = rule('equals', 'GKE');
  const unknown = rule('not-equals', 'us-east-1', 'region');

  it('is true only when every rule is true, false as soon as one is false (whatever else is not known, in any order), and not known when none is false and one is not known', () => {
    expect([evaluate(EKS, [yes, yes]), evaluate(EKS, [yes, no]), evaluate(EKS, [no, yes]), evaluate(EKS, [yes, unknown]), evaluate(EKS, [unknown, no]), evaluate(EKS, [no, unknown]), evaluate(EKS, [unknown])]).toEqual([true, false, false, undefined, false, false, undefined]);
  });

  it('matches nothing without a rule: not true, and not "not known" either', () => {
    expect([evaluate(EKS, []), evaluate(EKS), evaluate({ platform: undefined, region: undefined }, [])]).toEqual([false, false, false]);
  });

  it('reads by shape and never evaluates what it cannot read: a field or an operator it has not (a label key, a name, a later build\'s), no text value, no object; such an item is not known, so it never adds a connection and never hides a false one', () => {
    const items = [{ field: 'label.team', op: 'equals', value: 'x' }, { field: 'name', op: 'equals', value: 'x' }, { field: 'platform', op: 'matches', value: 'x' }, { field: 'platform', op: 'equals', value: 7 }, { field: 'platform', op: 'equals' }, 'rule', null, [yes]];
    expect(Object.keys(FIELDS)).toEqual(['platform', 'region']);
    expect(items.map(ruleOf)).toEqual(items.map(() => undefined));
    for (const item of items) {
      expect([evaluate(EKS, [item]), evaluate(EKS, [yes, item]), evaluate(EKS, [no, item])]).toEqual([undefined, undefined, false]);
    }

    // A member it does not know of a rule it reads does not matter; an empty value is a value (a writer refuses it).
    expect(ruleOf({ field: 'region', op: 'contains', value: 'eu', caseSensitive: true, id: 'r1' })).toEqual({ field: 'region', op: 'contains', value: 'eu' });
    expect(ruleOf({ field: 'platform', op: 'equals', value: '' })).toEqual({ field: 'platform', op: 'equals', value: '' });
  });
});
