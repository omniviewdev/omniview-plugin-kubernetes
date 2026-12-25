import type { StatusRole } from '@omniviewdev/kit';
import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import { notOk, type ConditionRow } from './conditions';

// What is wrong with an object, said before everything else on its page: one list for every kind. It is drawn from the object the page already holds, so that nothing moves when it is there.

export type Problem = {
  /** Names the row: the same while the problem lasts. */
  readonly key: string;
  /** The platform's word for it (`CrashLoopBackOff`, `KubeletNotReady`). */
  readonly word: string;
  readonly role: StatusRole;
  /** What has it: a container, a condition, the object. */
  readonly subject: string;
  /** One line under it: the last line a container wrote, a message. */
  readonly detail?: string | undefined;
  /** A short figure after it. */
  readonly meta?: string | undefined;
  /** Epoch milliseconds it began, drawn as an age where there is no `meta`. */
  readonly at?: number | undefined;
  /** The whole words behind the line. */
  readonly note?: string | undefined;
};

/** Above the facts of the object (10). */
const PRIORITY = 1;

/** The list of problems, with the command that mends the first of them in its heading. Nothing for none. */
export function problemSection(problems: readonly Problem[], action?: DetailListSection['action']): DetailListSection | undefined {
  if (problems.length === 0) {
    return undefined;
  }

  return {
    id: 'problem',
    kind: 'list',
    title: problems.length === 1 ? 'Problem' : 'Problems',
    ...(problems.length === 1 ? {} : { count: problems.length }),
    priority: PRIORITY,
    ...(action === undefined ? {} : { action }),
    rows: problems.map(({ key, word, role, subject, detail, meta, at, note }) => ({
      id: key,
      lead: { kind: 'status', label: word, role },
      title: { kind: 'text', text: subject },
      ...(detail === undefined ? {} : { detail }),
      ...(meta !== undefined ? { meta: { kind: 'text', text: meta } } : at === undefined ? {} : { meta: { kind: 'age', at } }),
      ...(note === undefined ? {} : { note }),
    })),
  };
}

/** The conditions of an object that are not as they should be. */
export function conditionProblems(rows: readonly ConditionRow[]): readonly Problem[] {
  return rows.filter(notOk).map(({ key, type, role, reason, status, message, changedAt }) => ({
    key,
    word: reason ?? status,
    role,
    subject: type,
    ...(message === undefined ? {} : { detail: message, note: message }),
    ...(changedAt === undefined ? {} : { at: changedAt }),
  }));
}
