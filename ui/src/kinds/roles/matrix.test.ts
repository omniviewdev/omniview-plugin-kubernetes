import { describe, expect, it } from 'vitest';

import { resourceLabel, rulesMatrix, shownRules, SHOWN, VERBS } from './matrix';

const rule = (over: Record<string, unknown>) => ({ apiGroups: [''], resources: ['pods'], verbs: ['get'], ...over });
const rowsOf = (rules: unknown) => rulesMatrix(rules)?.rows ?? [];
const marks = (rules: unknown, label: string) => Object.fromEntries(Object.entries(rowsOf(rules).find((row) => row.label === label)?.marks ?? {}).map(([verb, mark]) => [verb, mark.kind]));

describe('the rules of a role as a matrix of resources against verbs', () => {
  it('has a column for the seven verbs the API reads and writes, and marks each verb a rule gives a resource', () => {
    expect(rulesMatrix([])?.columns.slice(1).map((column) => column.id)).toEqual(VERBS);
    expect(marks([rule({ verbs: ['get', 'list', 'watch'] })], 'pods')).toEqual({ get: 'all', list: 'all', watch: 'all' });
  });

  it('spells a resource of a group the way kubectl does, with the group after the resource and before its subresource', () => {
    expect(resourceLabel('', 'pods')).toBe('pods');
    expect(resourceLabel('apps', 'deployments')).toBe('deployments.apps');
    expect(resourceLabel('apps', 'deployments/scale')).toBe('deployments.apps/scale');
    expect(resourceLabel('', 'pods/log')).toBe('pods/log');
  });

  it('merges the verbs of every rule that names a resource, once, and a resource of two groups is two rows', () => {
    const rules = [rule({ verbs: ['get'] }), rule({ verbs: ['delete', 'get'] }), rule({ apiGroups: ['apps', ''], resources: ['deployments'], verbs: ['list'] })];
    expect(rowsOf(rules).map((row) => row.label)).toEqual(['deployments', 'deployments.apps', 'pods']);
    expect(marks(rules, 'pods')).toEqual({ get: 'all', delete: 'all' });
  });

  it('marks a verb that is limited to named objects as some, and names them in the tip; one rule for all of them wins over the names', () => {
    const named = [rule({ resourceNames: ['a'] }), rule({ resourceNames: ['b'] })];
    expect(marks(named, 'pods')).toEqual({ get: 'some' });
    expect(rowsOf(named)[0]?.marks.get?.tip).toBe('get pods: only a, b');
    expect(marks([...named, rule({})], 'pods')).toEqual({ get: 'all' });
  });

  it('marks every column for a `*` verb and says the `*` in words', () => {
    const [row] = rowsOf([rule({ verbs: ['*'] })]);
    expect(Object.keys(row?.marks ?? {})).toEqual([...VERBS]);
    expect(row?.other).toBe('*');
  });

  it('says a verb with no column in words, in the order the rules gave them', () => {
    expect(rowsOf([rule({ verbs: ['get', 'deletecollection', 'bind'] })])[0]).toMatchObject({ other: 'deletecollection, bind' });
    expect(rowsOf([rule({})])[0]?.other).toBeUndefined();
  });

  it('puts the wildcard first and the paths that are not resources last, each path a row of its own', () => {
    const rules = [rule({ resources: ['secrets'] }), { nonResourceURLs: ['/healthz', '/livez'], verbs: ['get'] }, rule({ apiGroups: ['*'], resources: ['*'], verbs: ['list'] })];
    expect(rowsOf(rules).map((row) => row.label)).toEqual(['*.*', 'secrets', '/healthz', '/livez']);
  });

  it('is no rows for a role without rules (null or absent) and says nothing for a field that is not a list', () => {
    expect(rulesMatrix(null)?.rows).toEqual([]);
    expect(rulesMatrix(undefined)?.rows).toEqual([]);
    expect(rulesMatrix({ verbs: [] })).toBeUndefined();
    expect(rulesMatrix('rules')).toBeUndefined();
  });

  it('skips an entry that is not a rule and a rule that names no resource, and keeps the rest', () => {
    expect(rowsOf([null, 7, rule({ resources: [] }), rule({ verbs: [] }), rule({ resources: ['nodes'] })]).map((row) => row.label)).toEqual(['nodes', 'pods']);
    expect(marks([rule({ verbs: [] })], 'pods')).toEqual({});
  });
});

describe('the rules shown a few at a time', () => {
  const many = Array.from({ length: SHOWN + 5 }, (_, index) => rule({ resources: [`r${String(index).padStart(2, '0')}`] }));
  const matrix = rulesMatrix(many);

  it('shows the first rows and offers all of them, and the heading counts all', () => {
    if (matrix === undefined) throw new Error('no matrix');
    const short = shownRules(matrix, false, () => undefined);
    expect(short.rows).toHaveLength(SHOWN);
    expect(short.count).toBe(SHOWN + 5);
    expect(short.action?.label).toBe(`View all ${SHOWN + 5}`);
    const all = shownRules(matrix, true, () => undefined);
    expect(all.rows).toHaveLength(SHOWN + 5);
    expect(all.action?.label).toBe('Show fewer');
  });

  it('has no command for a short matrix', () => {
    const short = rulesMatrix([rule({})]);
    if (short === undefined) throw new Error('no matrix');
    expect(shownRules(short, false, () => undefined).action).toBeUndefined();
  });
});
