import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Kustomization, Problem, Role, Step } from './facts';
import { entrySaid, factsOf, liveSaid, standingsOf, usersWord, verdictOf } from './says';

const problem = (code: string, more: Partial<Problem> = {}): Problem => ({ code, file: 'a/kustomization.yaml', index: 0, ...more });
const one = (path: string, role: Role, uses: readonly string[] = [], codes: readonly string[] = [], broken = codes.length > 0): Kustomization =>
  ({ path, role, broken, file: `${path}/kustomization.yaml`, uses: uses.map(to => ({ path: to })), usedBy: [], problems: codes.map(code => problem(code)) });

const kustomizeRefuses = { missing: 'Missing', unreadable: 'No access', restricted: 'Outside its kustomization', cycle: 'Uses itself', kind: 'Wrong kind of base', none: 'No kustomization file', several: 'Two kustomization files', version: 'Unknown version', malformed: 'YAML not readable', field: 'Unknown field', target: 'No match', duplicate: 'Added twice', build: 'Does not build' };
const onlyWeDoNot = { remote: 'Remote base', helm: 'Helm chart', function: 'Function', outside: 'Outside the folder', large: 'Too large', wide: 'Too wide', deep: 'Too many levels', objects: 'Too many objects', output: 'Too much output', time: 'Took too long', memory: 'Too much memory', crash: 'Stopped', busy: 'Others first' };

describe('a code of the engine', () => {
  it.each(Object.entries(kustomizeRefuses))('%s is %s, and broken', (code, word) => { expect(verdictOf(code)).toMatchObject({ word, standing: 'broken', role: 'error' }); });
  it.each(Object.entries(onlyWeDoNot))('%s is %s, and only not rendered', (code, word) => { expect(verdictOf(code)).toMatchObject({ word, standing: 'unrendered', role: 'attention' }); });
  it.each(Object.entries({ denied: 'No access', noLogin: 'Needs sign-in', unserved: 'Kind not served', unread: 'No answer', unchecked: 'Fields not checked', absent: 'Not there', newName: 'New name' }))('%s of a cluster is %s, and says nothing of the files', (code, word) => { expect(verdictOf(code)).toMatchObject({ word, standing: 'unknown' }); });
  it.each(['unknown', 'invented', '', 'constructor', '__proto__'])('%j is unknown', code => { expect(verdictOf(code)).toMatchObject({ word: 'Unknown', standing: 'unknown', role: 'attention' }); });
  it('has a word here when the engine has one', () => {
    const dir = resolve(process.cwd(), '../pkg/plugin/kustomize'), said = ['folder.go', 'kustomization.go', 'module.go', 'run.go'].flatMap(file => [...readFileSync(resolve(dir, file), 'utf8').matchAll(/refusal\s*=\s*"(\w+)"/g)].map(([, code]) => code));
    expect(said.length).toBeGreaterThan(20);
    expect(said.filter(code => code !== 'unknown' && verdictOf(code).standing === 'unknown')).toEqual([]);
  });
});

it('a kustomization stands as what is wrong in it and below it', () => {
  const items = [
    one('fine', 'overlay'), one('remote', 'overlay', [], ['remote']), one('above', 'overlay', ['remote'], [], true), one('typo', 'base', [], ['malformed']),
    one('mixed', 'overlay', ['remote', 'typo'], [], true), one('circle', 'overlay', ['circle'], ['cycle']), one('part', 'component'),
    // Nothing says why: what it uses is not in the list, or has a code that nobody here knows.
    one('unsaid', 'overlay', ['beyond'], [], true), one('later', 'overlay', [], ['invented']), one('half', 'overlay', ['remote', 'later'], [], true),
  ];
  expect(Object.fromEntries(standingsOf(items))).toEqual({ remote: 'unrendered', above: 'unrendered', typo: 'broken', mixed: 'broken', circle: 'broken', unsaid: 'unknown', later: 'unknown', half: 'unknown' });
  expect(factsOf(items, false, 0)).toEqual(['10 kustomizations', '3+ broken', '2+ not rendered', '3+ unknown']);
  expect(factsOf(items.slice(0, 1), true, 1)).toEqual(['1+ kustomizations', '1 folder not read']);
});

it('counts and marks what a build found, and claims a number only when all are built', () => {
  const items = [one('prod', 'overlay', ['base', 'tls']), one('dev', 'overlay', ['base', 'tls']), one('base', 'base'), one('tls', 'component'), one('far', 'overlay', [], ['remote'])];
  const none: readonly Problem[] = [], fault = (path: string) => [problem('target', { file: `${path}/kustomization.yaml`, field: 'patches' })];
  expect(factsOf(items, false, 0)).toEqual(['5 kustomizations', '1+ not rendered']);
  // The fault is of the base, so all that use it are broken too.
  const ofBase = new Map([['prod', fault('base')]]);
  expect(Object.fromEntries(standingsOf(items, ofBase))).toEqual({ prod: 'broken', dev: 'broken', base: 'broken', far: 'unrendered' });
  expect(factsOf(items, false, 0, ofBase)).toEqual(['5 kustomizations', '3 broken', '1 not rendered']);
  // One that a component does to its user says nothing of the others.
  expect(Object.fromEntries(standingsOf(items, new Map([['prod', fault('tls')]])))).toEqual({ prod: 'broken', far: 'unrendered' });
  expect(factsOf(items, false, 0, new Map([['prod', none], ['dev', none]]))).toEqual(['5 kustomizations', '1+ not rendered']);
  expect(factsOf(items, false, 0, new Map([['prod', none], ['dev', none], ['base', none]]))).toEqual(['5 kustomizations', '1 not rendered']);
  expect(factsOf(items, true, 0, new Map([['prod', none], ['dev', none], ['base', none]]))).toEqual(['5+ kustomizations', '1+ not rendered']);
});

it('says who uses one, and that nobody does only when all was read', () => {
  expect(usersWord({ usedBy: ['a', 'b'] }, false)).toBe('Used by 2');
  expect(usersWord({ usedBy: [] }, true)).toBe('Not used');
  expect(usersWord({ usedBy: [] }, false)).toBe('Users unknown');
});

describe('an entry', () => {
  const entry = { field: 'patches', index: 0, name: 'cpu.yaml' }, own = 'a/kustomization.yaml', change = { added: [], removed: [], changed: [], unknown: [], order: false, more: 0 };
  const step = (state: Step['state'], more: Partial<Step> = {}): Step => ({ ...entry, state, before: false, change, ...more });
  const say = (known: Parameters<typeof entrySaid>[1], problems: readonly Problem[] = []) => entrySaid(entry, known, false, problems, own);
  it.each([
    [step('changes'), 'marks', ''], [step('nothing'), 'muted', 'Changes nothing'], [step('with', { with: { field: 'images', index: 1, name: 'redis' } }), 'muted', 'Only with images 2 redis'], [step('with'), 'muted', 'Only with another entry'],
    [step('alone'), 'muted', 'Nothing alone'], [step('failed'), 'error', 'Does not build'], [step('unknown'), 'unknown', 'Unknown'],
    [undefined, 'idle', 'Not explained'], [{ state: 'moved' } as const, 'muted', 'Files changed'], [{ state: 'unread', why: 'x' } as const, 'unknown', 'Unknown'],
  ])('%j is %s %s', (known, tone, word) => { expect(say(known)).toMatchObject({ tone, word }); });
  it('is running before it is anything else', () => { expect(entrySaid(entry, step('nothing'), true, [], own).word).toBe('Explaining'); });
  it('says that its change has a part of earlier ones, in every state', () => {
    for (const state of ['changes', 'nothing', 'with', 'alone', 'failed', 'unknown'] as const) { expect(say(step(state, { before: true })).earlier).toBe(true); expect(say(step(state)).earlier).toBeUndefined(); }
  });
  it('has the problem at its place in its own file, and none of a base', () => {
    const at = { field: 'patches', index: 0 };
    expect(say(undefined, [problem('target', at)])).toEqual({ tone: 'error', word: 'No match' });
    expect(say(undefined, [problem('remote', at)])).toEqual({ tone: 'attention', word: 'Remote base' });
    expect(say(undefined, [problem('invented', at)])).toEqual({ tone: 'unknown', word: 'Unknown' });
    expect(say(undefined, [problem('target', { ...at, file: 'base/kustomization.yaml' })]).word).toBe('Not explained');
    expect(say(undefined, [problem('target', { ...at, index: 1 })]).word).toBe('Not explained');
  });
});

it.each([
  [{ change: 'goes', hidden: true }, 'Removed by apply'], [{ change: 'kept', hidden: true, by: 'flux' }, 'Kept · applied by flux'], [{ change: 'kept', hidden: true }, 'Kept'], [{ change: 'goes', hidden: false, to: '3' }, 'Removed by apply'], [{ change: 'onlyLive', hidden: true }, 'Only in the cluster'], [{ change: 'onlyLive', hidden: false, to: 'x' }, 'Only in the cluster: x'],
  [{ change: 'more', hidden: true }, 'Only in the cluster'], [{ change: 'unknown', hidden: true }, 'Unknown field'], [{ change: 'changed', hidden: false, to: '3' }, undefined], [{ change: 'invented', hidden: true }, undefined],
])('a field %j of a cluster is %s', (field, word) => { expect(liveSaid(field)).toBe(word); });
