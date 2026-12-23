import type { ScopeSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it } from 'vitest';

import {
  ALL_NAMESPACES,
  isNamespaced,
  MAX_NAMESPACE_READS,
  namespaceScopeOf,
  namespacesOf,
  narrowPlan,
  readPlan,
  scopeConstraint,
  scopeFaceText,
  scopeKey,
  scopeOfKey,
  scopeText,
  type NamespaceScope,
} from './scope';

// The namespaces a count (or a list) is read in: all of them, or one of a chosen few. The person chooses them in the scope lane (SC1) and the host hands the choice to every hook of the connection (`ContextV1.scope`); the scope is a value of its
// own, an input of what reads, so that a change of choice changes what is asked, what is kept and what a refusal says, and nothing else.

const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });

describe('scopeConstraint: the scope as the runtime is asked for it', () => {
  it('is no constraint for all namespaces: the runtime reads a declared dimension that is left out as any', () => {
    expect(scopeConstraint(ALL_NAMESPACES)).toBeUndefined();
  });

  it('is one constraint on the namespace dimension for a chosen few', () => {
    expect(scopeConstraint(oneOf('dev'))).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['dev'] }]);
    expect(scopeConstraint(oneOf('checkout', 'billing'))).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['billing', 'checkout'] }]);
  });

  it('sorts the namespaces and names each once, so that one choice is one constraint however it was made', () => {
    expect(scopeConstraint(oneOf('b', 'a', 'b', 'c', 'a'))).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['a', 'b', 'c'] }]);
  });

  it('does not change what it is given', () => {
    const namespaces = Object.freeze(['b', 'a', 'b']);
    expect(scopeConstraint({ kind: 'oneOf', namespaces })).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['a', 'b'] }]);
    expect(namespaces).toEqual(['b', 'a', 'b']);
  });

  it('takes a choice of no namespace for no choice: all of them', () => {
    expect(scopeConstraint(oneOf())).toBeUndefined();
  });
});

describe('scopeKey: one read, one key', () => {
  it('is the same for the same choice, whatever its order and its repeats', () => {
    expect(scopeKey(oneOf('a', 'b'))).toBe(scopeKey(oneOf('b', 'a', 'b')));
    expect(scopeKey(ALL_NAMESPACES)).toBe(scopeKey(oneOf()));
  });

  it('differs for every choice that reads something else', () => {
    const keys = [ALL_NAMESPACES, oneOf('a'), oneOf('b'), oneOf('a', 'b'), oneOf('a,b'), oneOf('a', 'b', 'c')].map(scopeKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('is a string', () => {
    expect(typeof scopeKey(ALL_NAMESPACES)).toBe('string');
  });
});

describe('scopeText: the scope in a sentence', () => {
  it('says all namespaces for all of them', () => {
    expect(scopeText(ALL_NAMESPACES)).toBe('all namespaces');
    expect(scopeText(oneOf())).toBe('all namespaces');
  });

  it('names the namespace when there is one', () => {
    expect(scopeText(oneOf('dev'))).toBe('the namespace dev');
  });

  it('names two with "and"', () => {
    expect(scopeText(oneOf('dev', 'checkout'))).toBe('the namespaces checkout and dev');
  });

  it('names more than two with commas and a last "and", and no comma before it', () => {
    expect(scopeText(oneOf('c', 'a', 'b'))).toBe('the namespaces a, b and c');
    expect(scopeText(oneOf('d', 'c', 'a', 'b'))).toBe('the namespaces a, b, c and d');
  });

  it('names a namespace once, as the constraint does', () => {
    expect(scopeText(oneOf('a', 'a'))).toBe('the namespace a');
  });
});

describe('isNamespaced: what the catalog says of a type', () => {
  const dimension = (name: string) => ({ name, allowEmpty: false });

  it('is true for a type that has a namespace among its query dimensions', () => {
    expect(isNamespaced({ queryDimensions: [dimension('namespace'), dimension('name')] })).toBe(true);
  });

  it('is false for a type that has none: the name alone selects within the cluster', () => {
    expect(isNamespaced({ queryDimensions: [dimension('name')] })).toBe(false);
    expect(isNamespaced({ queryDimensions: [] })).toBe(false);
  });

  it('looks at the dimension\'s name, not at a type that happens to mention a namespace', () => {
    expect(isNamespaced({ queryDimensions: [dimension('namespaces'), dimension('Namespace')] })).toBe(false);
  });
});

const choice = (...values: readonly string[]): readonly ScopeSelectionV1[] => [{ dimension: 'namespace', match: 'oneOf', values }];
/** A choice of this many namespaces, named so that the order of their names is not the order they are given in. */
const many = (count: number): readonly string[] => Array.from({ length: count }, (_, index) => `ns-${String(count - index).padStart(2, '0')}`);

describe('namespaceScopeOf: what the host says is chosen, read as the scope this plugin reads', () => {
  it('is every namespace when the host says nothing: a host that predates the choice, or a route that names no connection', () => {
    expect(namespaceScopeOf(undefined)).toBe(ALL_NAMESPACES);
    expect(namespaceScopeOf([])).toBe(ALL_NAMESPACES);
  });

  it('is every namespace for an entry that says any', () => {
    expect(namespaceScopeOf([{ dimension: 'namespace', match: 'any' }])).toBe(ALL_NAMESPACES);
  });

  it('is the chosen few for a oneOf, sorted and each once, so that one choice is one read however the host listed it', () => {
    expect(namespaceScopeOf(choice('b', 'a', 'b'))).toEqual({ kind: 'oneOf', namespaces: ['a', 'b'] });
    expect(scopeKey(namespaceScopeOf(choice('b', 'a')))).toBe(scopeKey(namespaceScopeOf(choice('a', 'b', 'a'))));
  });

  it('reads the entry of its own dimension and no other: what is chosen of another dimension says nothing of namespaces', () => {
    const zones: ScopeSelectionV1 = { dimension: 'zone', match: 'oneOf', values: ['north'] };

    expect(namespaceScopeOf([zones])).toBe(ALL_NAMESPACES);
    expect(namespaceScopeOf([zones, ...choice('dev')])).toEqual({ kind: 'oneOf', namespaces: ['dev'] });
  });

  it('takes a oneOf of no value for no choice: the host never says one, and a read of no namespace is not what a person chose', () => {
    expect(namespaceScopeOf(choice())).toBe(ALL_NAMESPACES);
  });

  it('does not change what it is given', () => {
    const values = Object.freeze(['b', 'a']);
    const selection = Object.freeze([Object.freeze({ dimension: 'namespace', match: 'oneOf' as const, values })]);

    expect(namespaceScopeOf(selection)).toEqual({ kind: 'oneOf', namespaces: ['a', 'b'] });
    expect(values).toEqual(['b', 'a']);
  });
});

describe('namespacesOf: the namespaces a scope names', () => {
  it('is none for every namespace, and the names sorted and each once for a chosen few', () => {
    expect(namespacesOf(ALL_NAMESPACES)).toEqual([]);
    expect(namespacesOf(oneOf())).toEqual([]);
    expect(namespacesOf(oneOf('b', 'a', 'b'))).toEqual(['a', 'b']);
  });
});

describe('scopeOfKey: the scope a key stands for', () => {
  it('is the inverse of scopeKey: the key says the content, so a hook that holds one value for one content holds it by the key', () => {
    for (const scope of [oneOf('a'), oneOf('a', 'b'), oneOf('a,b', 'c"d')]) {
      expect(scopeOfKey(scopeKey(scope))).toEqual(scope);
    }
  });

  it('is the one object that says every namespace for the key of every namespace', () => {
    expect(scopeOfKey(scopeKey(ALL_NAMESPACES))).toBe(ALL_NAMESPACES);
    expect(scopeOfKey(scopeKey(oneOf()))).toBe(ALL_NAMESPACES);
  });
});

describe('readPlan: how a kind is read in a scope', () => {
  it('is a read with no constraint and no filter for every namespace', () => {
    expect(readPlan(ALL_NAMESPACES, true)).toEqual({ constraint: undefined, keep: undefined, read: ALL_NAMESPACES });
  });

  it('hands a kind that lives in a namespace the namespaces chosen, sorted and each once, and keeps every row it reads', () => {
    const plan = readPlan(oneOf('b', 'a', 'b'), true);

    expect(plan.constraint).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['a', 'b'] }]);
    expect(plan.keep).toBeUndefined();
    expect(scopeText(plan.read)).toBe('the namespaces a and b');
  });

  it('hands a kind that lives in no namespace nothing, whatever is chosen: the backend refuses a namespace for it', () => {
    for (const scope of [ALL_NAMESPACES, oneOf('a'), oneOf('a', 'b'), oneOf(...many(MAX_NAMESPACE_READS + 1))]) {
      expect(readPlan(scope, false)).toEqual({ constraint: undefined, keep: undefined, read: ALL_NAMESPACES });
    }
  });

  it('hands the namespaces to the backend up to the cap, as one source that follows them: more sources are more informers and more probes before the first rows', () => {
    const atTheCap = readPlan(oneOf(...many(MAX_NAMESPACE_READS)), true);

    expect(atTheCap.constraint).toEqual([{ dimension: 'namespace', match: 'oneOf', values: [...many(MAX_NAMESPACE_READS)].sort() }]);
    expect(atTheCap.keep).toBeUndefined();
  });

  it('reads every namespace above the cap, through one source, and keeps the rows of the namespaces chosen', () => {
    const names = many(MAX_NAMESPACE_READS + 1);
    const plan = readPlan(oneOf(...names), true);

    expect(plan.constraint).toBeUndefined();
    expect(plan.keep).toEqual(new Set(names));
    expect(plan.read).toBe(ALL_NAMESPACES);
  });

  it('is the same plan for the same scope however it was made: a hook that holds a plan by the scope\'s key holds one value', () => {
    expect(readPlan(scopeOfKey(scopeKey(oneOf('b', 'a'))), true)).toEqual(readPlan(oneOf('a', 'b'), true));
  });
});

describe('narrowPlan: a choice above the cap, read as the namespaces chosen', () => {
  const names = many(MAX_NAMESPACE_READS + 1);

  it('hands the backend every namespace chosen, sorted and each once, however many there are, and keeps every row it answers', () => {
    const plan = narrowPlan(oneOf(...names, ...names));

    expect(plan.constraint).toEqual([{ dimension: 'namespace', match: 'oneOf', values: [...names].sort() }]);
    expect(plan.keep).toBeUndefined();
  });

  it('says the namespaces chosen as what it reads, so that the words of a refusal name them and not every namespace', () => {
    expect(scopeText(narrowPlan(oneOf('b', 'a')).read)).toBe('the namespaces a and b');
  });
});

// What the lane's face says of the choice for a host that predates SC1 (a host that has it writes the text itself, by the same rule): every namespace, or the one or two that fit in the 24 characters of a face, or how many.
describe('scopeFaceText: what the Namespaces face says of the choice', () => {
  it('says every namespace for all of them', () => {
    expect(scopeFaceText(ALL_NAMESPACES)).toBe('All namespaces');
    expect(scopeFaceText(oneOf())).toBe('All namespaces');
  });

  it('says one namespace by its name, and two joined by a comma when both fit in 24 characters', () => {
    expect(scopeFaceText(oneOf('dev'))).toBe('dev');
    expect(scopeFaceText(oneOf('north', 'south'))).toBe('north, south');
    expect(scopeFaceText(oneOf('north', 'south-east-000000'))).toBe('north, south-east-000000');
  });

  it('says how many when two do not fit, and for three or more however short', () => {
    expect(scopeFaceText(oneOf('north', 'south-east-0000000'))).toBe('2 namespaces');
    expect(scopeFaceText(oneOf('a', 'b', 'c'))).toBe('3 namespaces');
    expect(scopeFaceText(oneOf(...many(12)))).toBe('12 namespaces');
  });

  it('cuts one name that is longer than 24 characters with an ellipsis, so that no count says "1 namespaces"', () => {
    const text = scopeFaceText(oneOf('a-very-long-namespace-name-indeed'));

    expect(text).toHaveLength(24);
    expect(text.endsWith('…')).toBe(true);
  });
});
