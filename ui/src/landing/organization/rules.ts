import { isObject } from '../../kinds/object';

import { ENVIRONMENTS, isEnvironment } from './environments';

// A folder's automatic rules, `rules: { mode: 'all', items: [{ field, op, value }] }` in `folders.v1`: a connection is in the folder when EVERY item holds (the one mode there is). An item reads a fact the page shows (never a label key or anything else a kubeconfig says) and is true,
// false or NOT KNOWN: a fact that is missing or not read yet (the tags and the environment, until `identities.v1` is read) is proved by no item. UNAVAILABLE is whatever this build cannot read: an unknown `mode`, a `rules` that is not `{ mode, items }`, an item with an unknown field or operator, a value that
// is no text or is empty, or ANY key beyond `field`, `op` and `value`. It is carried as written, shown unavailable, never evaluated, and counts as not known: nothing unknown ever makes a folder match, and a readable item that is false still makes it false. Pure.

type Test = (fact: string, value: string) => boolean;

/** What an item can say, by the name it is stored under: the sheet's words, and what it asks of a fact and the value (both folded). */
export const OPS = {
  equals: { label: 'Equals', test: (fact, value) => fact === value },
  'not-equals': { label: 'Does not equal', test: (fact, value) => fact !== value },
  contains: { label: 'Contains', test: (fact, value) => fact.includes(value) },
  'not-contains': { label: 'Does not contain', test: (fact, value) => !fact.includes(value) },
} as const satisfies Record<string, { readonly label: string; readonly test: Test }>;
export type Op = keyof typeof OPS;

const EVERY: readonly Op[] = ['equals', 'not-equals', 'contains', 'not-contains'];

type Fact = { readonly label: string; readonly ops: readonly Op[]; readonly values?: readonly string[] };

export type RuleField = 'platform' | 'region' | 'name' | 'status' | 'tag' | 'environment';

/** The facts an item can read, in the sheet's words: where the connection runs, its name as the page shows it, whether it is connected (a closed choice), the person's tags (a positive operator wants one tag to say it, a negative one wants no tag to) and the environment they chose (a closed choice). */
export const FIELDS: Readonly<Record<RuleField, Fact>> = {
  platform: { label: 'Platform', ops: EVERY },
  region: { label: 'Region', ops: EVERY },
  name: { label: 'Name', ops: EVERY },
  status: { label: 'Status', ops: ['equals', 'not-equals'], values: ['connected', 'not connected'] },
  tag: { label: 'Tag', ops: EVERY },
  environment: { label: 'Environment', ops: ['equals', 'not-equals'], values: ENVIRONMENTS.map(({ id }) => id) },
};

export type Rule = { readonly field: RuleField; readonly op: Op; readonly value: string };

/** What a connection states of the facts an item reads: `undefined` is not known. */
export type Facts = Readonly<Record<RuleField, readonly string[] | undefined>>;

/** The facts of a row. `tags` is `undefined` until the person's tags have been read, and while they cannot be: no tag is known then. The environment is known only when it is one of the closed choices: none set, an id of a later build and a key not read are not known. */
export const factsOf = ({ platform, region, name, state, tags, environment }: { readonly platform: string | undefined; readonly region: string | undefined; readonly name: string; readonly state: string; readonly tags: readonly string[] | undefined; readonly environment?: string | undefined }): Facts => ({
  platform: platform === undefined ? undefined : [platform],
  region: region === undefined ? undefined : [region],
  name: [name],
  status: [state === 'connected' ? 'connected' : 'not connected'],
  tag: tags,
  environment: isEnvironment(environment) ? [environment] : undefined,
});

export const isField = (value: unknown): value is RuleField => typeof value === 'string' && Object.hasOwn(FIELDS, value);
const isOp = (value: unknown): value is Op => typeof value === 'string' && Object.hasOwn(OPS, value);

/** The item an entry of `items` says, by SHAPE, or `undefined` when it is unavailable. `draft` lets the value be empty: an item the person is still writing. */
export function ruleOf(item: unknown, draft = false): Rule | undefined {
  if (!isObject(item) || !Object.keys(item).every((key) => key === 'field' || key === 'op' || key === 'value') || !isField(item.field) || !isOp(item.op) || typeof item.value !== 'string') {
    return undefined;
  }

  const { ops, values } = FIELDS[item.field];
  return ops.includes(item.op) && (values === undefined ? draft || item.value !== '' : values.includes(item.value)) ? { field: item.field, op: item.op, value: item.value } : undefined;
}

/** The items of a folder's `rules` as stored: none where it is absent, the items of `{ mode: 'all', items }`, and `undefined` for whatever else, which is unavailable as a whole. */
export const itemsOf = (rules: unknown): readonly unknown[] | undefined => (rules === undefined ? [] : isObject(rules) && rules.mode === 'all' && Array.isArray(rules.items) ? rules.items : undefined);

/** An item as the one rule it is: two items of the same JSON are one rule, which is what a change adds or takes out. */
export const keyOf = (item: unknown): string => JSON.stringify(item);

/** The rules of a folder as one sentence of why a connection is in it, in the sheet's words (`Platform equals EKS and Name contains prod`: every item holds): the items this build cannot read are left out. */
export const said = (items: readonly unknown[] | undefined): string =>
  (items ?? []).flatMap((item) => { const rule = ruleOf(item); return rule === undefined ? [] : [`${FIELDS[rule.field].label} ${OPS[rule.op].label.toLowerCase()} ${rule.value}`]; }).join(' and ');

const fold = (text: string): string => text.normalize('NFC').toLowerCase();

/** Whether an item holds of a connection, case and the spelling of an accent aside. A positive operator wants one of its values to say it (its tags are many), a negative one wants none to. Not known (`undefined`) when the fact is not, for every operator: "does not equal" and "does not contain" prove nothing of a connection whose fact is missing. */
export function holds({ field, op, value }: Rule, facts: Facts): boolean | undefined {
  const known = facts[field];
  if (known === undefined) {
    return undefined;
  }

  const says = (fact: string): boolean => OPS[op].test(fold(fact), fold(value));
  return op.startsWith('not-') ? known.every(says) : known.some(says);
}

/** Every item at once (AND): false as soon as one is false (nothing can make it true again), else not known when one is not known or is unavailable, else true. No item is false: a folder with none adds nothing. Items that are `undefined` (`rules` is unavailable as a whole) are not known. */
export function evaluate(facts: Facts, items: readonly unknown[] | undefined): boolean | undefined {
  if (items === undefined) {
    return undefined;
  }

  let all: boolean | undefined = items.length > 0;
  for (const item of items) {
    const rule = ruleOf(item);
    const held = rule === undefined ? undefined : holds(rule, facts);
    if (held === false) {
      return false;
    }

    if (held === undefined) {
      all = undefined;
    }
  }

  return all;
}
