import { isObject } from '../../kinds/object';

import { FOLDER_LIMITS } from './folders';
import { cleaned } from './identities';
import type { Op, Rule } from './rules';

// The rules of a folder of the previous version (`ruleSet: { logic, rules: [{ id, field, operator, value }] }`, which its `utils/folderRules.ts` evaluates) as the rules here (`rules.ts`), only where both match the same connections (`docs/status/LK16-design-k8s.md` §4.3): a tag that equals or contains (and
// is the same once cleaned: the tags here are cleaned), `isConnected` against true or false, and the name where the names agree. A folder gets ALL of its rules or NONE: dropping one rule of an AND would widen the folder, so one rule that cannot be brought refuses the lot, with its reason.

/** Why a rule, or a folder's rules, are not brought. */
export const WHY = {
  unreadable: 'Unreadable',
  count: 'Too many rules',
  or: 'Joined by "or"',
  operator: 'Unsupported operator',
  tag: 'Unsupported tag operator',
  provider: 'Provider rule',
  field: 'Unsupported field',
  name: 'Names differ',
  cut: 'Tags cut',
  connected: 'Unsupported state',
  value: 'Unsupported value',
} as const;

/** Whether the names here are the names the old rules matched, and whether the tags here are all the tags they matched (a limit cut none): asked only for a rule that needs it. */
export type Alike = { readonly name: () => boolean; readonly tag: () => boolean };

const NOTHING: Readonly<Record<string, unknown>> = {};

/** The old operators that mean the same here, by their new names. */
const OPS: Readonly<Record<string, Op>> = { equals: 'equals', not_equals: 'not-equals', contains: 'contains', not_contains: 'not-contains' };

/** One old rule as the one rule here that it is exactly, or why it is not. Whatever it holds: never throws. */
function translate(rule: unknown, alike: Alike): Rule | string {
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

    if (!alike[field]()) {
      return field === 'name' ? WHY.name : WHY.cut;
    }

    return value.length < 1 || value.length > FOLDER_LIMITS.value || cleaned(value) !== value ? WHY.value : { field, op, value };
  }

  return field === 'provider' ? WHY.provider : field === 'id' || /^(label|metadata|data):/.test(field) ? WHY.field : WHY.unreadable;
}

/** The rules a folder's old rule set comes to, in order: all of them or, as a label, why none (`rules` is `undefined` when the rule set was not a list of rules; none: there is nothing to bring). */
export function translated(logic: unknown, rules: readonly unknown[] | undefined, alike: Alike): readonly Rule[] | string {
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

  const items = rules.map((rule) => translate(rule, alike));
  return items.find((one): one is string => typeof one === 'string') ?? items.filter((one): one is Rule => typeof one !== 'string');
}
