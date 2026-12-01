import { evaluate, FIELDS, isField, ruleOf, type Facts, type Rule, type RuleField } from './organization/rules';

// The search of the page of all the connections is plain text, which the route and a saved view keep as it was typed, read here as TERMS divided by spaces (a double quote keeps spaces in a term, and a quote never closed runs to the end). A term `field:value`, or `-field:value` to leave out, over a fact
// that a folder's rules read (`organization/rules.ts`: platform, region, name, status, tag and environment, which is also `env`, in any case) is a TOKEN: the rule "contains" the value ("equals", for a closed choice) or its negation, judged by the evaluator of the folders, so a fact that is not known proves nothing either way. Every other term
// is FREE TEXT, matched as it was typed: an unknown field (`foo:bar`), an empty value or a value no rule could hold is text and never an error; the page says which fields it did not know. Every term must hold, but the positive tokens of one field are alternatives
// (`platform:eks platform:gke` is either, as the mock's repeated field is), and a negative one is a term of its own (`-tag:a -tag:b` is neither). Pure, and total: no text throws.

type Span = { readonly start: number; readonly end: number };
export type Token = Span & { readonly rule: Rule };
export type Free = Span & { readonly text: string };
export type Query = { readonly tokens: readonly Token[]; readonly free: readonly Free[]; readonly unknownFields: readonly string[]; readonly groups: readonly (readonly Rule[])[] };

const TERM = /(?:[^\s"]|"[^"]*"?)+/g;
const KEYED = /^(-?)([^\s":]+):(.*)$/s;

/** The rule a keyed term says of a field a rule reads, or none: no rule could hold its value. */
function ruleFor(minus: string, field: RuleField, quoted: string): Rule | undefined {
  const { ops, values } = FIELDS[field];
  const value = quoted.replaceAll('"', '').trim();
  return ruleOf({ field, op: `${minus === '' ? '' : 'not-'}${ops.includes('contains') ? 'contains' : 'equals'}`, value: values === undefined ? value : value.toLowerCase() });
}

/** The terms of a text, in order: the tokens, the free text and, once each, the names before a colon that no rule reads (their terms are free text). */
export function queryOf(text: string): Query {
  const tokens: Token[] = [];
  const free: Free[] = [];
  const unknownFields = new Set<string>();
  const groups: Rule[][] = [];
  for (const { 0: source, index: start } of text.matchAll(TERM)) {
    const [, minus = '', name = '', value = ''] = KEYED.exec(source) ?? [];
    const field = name.toLowerCase() === 'env' ? 'environment' : name.toLowerCase();
    const rule = isField(field) ? ruleFor(minus, field, value) : undefined;
    if (rule !== undefined) {
      tokens.push({ start, end: start + source.length, rule });
      const group = rule.op.startsWith('not-') ? undefined : groups.find(([first]) => first.field === rule.field && !first.op.startsWith('not-'));
      if (group === undefined) {
        groups.push([rule]);
      } else {
        group.push(rule);
      }

      continue;
    }

    free.push({ start, end: start + source.length, text: source.replaceAll('"', '').trim() });
    if (name !== '' && !isField(field)) {
      unknownFields.add(name);
    }
  }

  return { tokens, free, unknownFields: [...unknownFields], groups };
}

/** The text without some of its terms, given in order and taken out from the last: what is left keeps its own spacing, and a gap is closed by one space. */
export const without = (text: string, terms: readonly Span[]): string =>
  [...terms].reverse().reduce((rest, { start, end }) => `${rest.slice(0, start).trimEnd()} ${rest.slice(end).trimStart()}`, text).trim();

/** Whether a connection's facts satisfy the groups of a query, true, false or not known. Each rule is judged by the folders' evaluator; a group holds when any of its rules does (not known when none does and one is not), and the groups all must (false when one is not). */
export function verdictOf(groups: readonly (readonly Rule[])[], facts: Facts): boolean | undefined {
  const held = groups.map((group) => {
    const seen = group.map((rule) => evaluate(facts, [rule]));
    return seen.includes(true) ? true : seen.includes(undefined) ? undefined : false;
  });
  return held.includes(false) ? false : held.includes(undefined) ? undefined : true;
}
