import { isObject } from '../../kinds/object';

import { FOLDER_LIMITS } from './folders';
import type { Op, Rule } from './rules';

// The rules of a folder of the previous version (`ruleSet: { logic, rules: [{ id, field, operator, value }] }`, which its `utils/folderRules.ts` evaluates) as the rules here (`rules.ts`), only where both come to EXACTLY the same connections (`docs/status/LK16-design-k8s.md` §4.3):
// a tag that equals or contains, `isConnected` against true or false, and the name where the names agree. A folder gets ALL of its rules or NONE: dropping one rule of an AND would widen the folder, so one rule that cannot be brought refuses the lot, and says why in plain words.

/** Why a rule, or a folder's rules, are not brought. */
export const WHY = {
  unreadable: 'The rules could not be read.',
  count: `More than ${String(FOLDER_LIMITS.rules)} rules; a folder here has at most ${String(FOLDER_LIMITS.rules)}.`,
  or: 'The rules were joined by "or"; here every rule must hold.',
  operator: 'It uses an operator with no match here (exists, does not exist, matches regex).',
  tag: '"Tag does not equal" and "does not contain" mean something else here.',
  provider: 'The provider is read differently here (it is the platform now).',
  field: 'It reads the id, a label, metadata or data, which have no match here.',
  name: 'The names shown here are not the names the rule matched.',
  connected: 'Only "connected" equal or not equal to true or false can be brought.',
  value: `A value must have 1 to ${String(FOLDER_LIMITS.value)} characters.`,
} as const;

const NOTHING: Readonly<Record<string, unknown>> = {};

/** The old operators that mean the same here, by their new names. */
const OPS: Readonly<Record<string, Op>> = { equals: 'equals', not_equals: 'not-equals', contains: 'contains', not_contains: 'not-contains' };

/** One old rule as the one rule here that it is exactly, or why it is not. Whatever it holds: never throws. */
function translate(rule: unknown, agree: () => boolean): Rule | string {
  const { field, operator, value } = isObject(rule) ? rule : NOTHING;
  if (typeof field !== 'string' || typeof operator !== 'string' || typeof value !== 'string') {
    return WHY.unreadable;
  }

  const op = Object.hasOwn(OPS, operator) ? OPS[operator] : undefined;
  if (field === 'isConnected') {
    const on = value.toLowerCase();
    return (op === 'equals' || op === 'not-equals') && (on === 'true' || on === 'false') ? { field: 'status', op, value: on === 'true' ? 'connected' : 'not connected' } : WHY.connected;
  }

  // The old tag rule is true when SOME tag holds, with a negative operator too: only the two positive ones are the new rule.
  if (field === 'tag' || field === 'name') {
    if (op === undefined) {
      return WHY.operator;
    }

    if (field === 'tag' && op.startsWith('not-')) {
      return WHY.tag;
    }

    if (field === 'name' && !agree()) {
      return WHY.name;
    }

    return value.length < 1 || value.length > FOLDER_LIMITS.value ? WHY.value : { field, op, value };
  }

  return field === 'provider' ? WHY.provider : field === 'id' || /^(label|metadata|data):/.test(field) ? WHY.field : WHY.unreadable;
}

/** The rules a folder's old rule set comes to, in order: all of them or, as a sentence, why none (`rules` is `undefined` when the rule set was not a list of rules; none: there is nothing to bring). `agree` says whether the names here are the names the old rules matched. */
export function translated(logic: unknown, rules: readonly unknown[] | undefined, agree: () => boolean): readonly Rule[] | string {
  if (rules === undefined) {
    return WHY.unreadable;
  }

  if (rules.length > FOLDER_LIMITS.rules) {
    return WHY.count;
  }

  // Every logic but `and` was "or" there, and one rule reads the same either way.
  if (rules.length > 1 && logic !== 'and') {
    return WHY.or;
  }

  const items = rules.map((rule) => translate(rule, agree));
  return items.find((one): one is string => typeof one === 'string') ?? items.filter((one): one is Rule => typeof one !== 'string');
}
