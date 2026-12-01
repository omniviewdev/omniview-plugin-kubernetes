import { isObject } from '../../kinds/object';

// A folder's automatic rules, `rules: [{ field, op, value }]` in `folders.v1`: a connection is in the folder when EVERY rule holds of it. A rule reads one of the two facts the page's facets are made of (`facts.ts`), never a label key, a name or
// anything else a kubeconfig says. Each rule is true, false or NOT KNOWN, and a fact that is missing is proved by no rule, whatever it says. Pure: no page and no store.

/** The facts a rule can read, in the words the sheet says them in. The labels of a connection may state either, or neither. */
export const FIELDS = { platform: 'Platform', region: 'Region' } as const;
export type RuleField = keyof typeof FIELDS;

type Test = (fact: string, value: string) => boolean;

/** What a rule can say, by the name it is stored under: the sheet's words, and what it asks of a fact and the value (both in lower case). */
export const OPS = {
  equals: { label: 'Equals', test: (fact, value) => fact === value },
  'not-equals': { label: 'Does not equal', test: (fact, value) => fact !== value },
  contains: { label: 'Contains', test: (fact, value) => fact.includes(value) },
  'not-contains': { label: 'Does not contain', test: (fact, value) => !fact.includes(value) },
} as const satisfies Record<string, { readonly label: string; readonly test: Test }>;
export type Op = keyof typeof OPS;

export type Rule = { readonly field: RuleField; readonly op: Op; readonly value: string };

/** What a connection states of the facts a rule reads: `undefined` is not known. */
export type Facts = Readonly<Record<RuleField, string | undefined>>;

export const isField = (value: unknown): value is RuleField => typeof value === 'string' && Object.hasOwn(FIELDS, value);
const isOp = (value: unknown): value is Op => typeof value === 'string' && Object.hasOwn(OPS, value);

/** The rule an item of `rules` says, by SHAPE: a field and an operator this build has, and a text value. Any other item (a field or an operator of a later build) is not read: it is carried as it was, shown unavailable and never evaluated. */
export const ruleOf = (item: unknown): Rule | undefined => (isObject(item) && isField(item.field) && isOp(item.op) && typeof item.value === 'string' ? { field: item.field, op: item.op, value: item.value } : undefined);

/** An item as the one rule it is: two items of the same JSON are one rule, which is what a change adds or takes out. */
export const keyOf = (item: unknown): string => JSON.stringify(item);

/** Whether a rule holds of a connection, case aside. Not known (`undefined`) when its fact is not, for every operator: "does not equal" and "does not contain" prove nothing of a connection whose fact is missing. */
export function holds({ field, op, value }: Rule, facts: Facts): boolean | undefined {
  const fact = facts[field];
  return fact === undefined ? undefined : OPS[op].test(fact.toLowerCase(), value.toLowerCase());
}

const NONE: readonly unknown[] = [];

/** Every rule at once (AND): false as soon as one is false (nothing can make it true again), else not known when one is not known or is not read, else true. No rule is false: a folder with none adds nothing. */
export function evaluate(facts: Facts, items: readonly unknown[] = NONE): boolean | undefined {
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
