import type { Cell, LinkTarget, StatusRole } from '@omniviewdev/kit';
import type { DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import { coveredText, readable } from '../../podspec/command';

import { notOk, type ConditionRow } from './conditions';

// What is wrong with an object, said before everything else on its page: one table for every kind. It is drawn from the object the page already holds, so that nothing moves when it is there.

export type Problem = {
  /** Names the row: the same while the problem lasts. */
  readonly key: string;
  /** The platform's word for it (`CrashLoopBackOff`, `KubeletNotReady`). */
  readonly word: string;
  readonly role: StatusRole;
  /** What has it: a container, a condition, the object. */
  readonly subject: string;
  /** Where what has it has its own page. */
  readonly to?: LinkTarget | undefined;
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

/** What the columns that differ from kind to kind are headed, and the command that mends the first problem. */
export type ProblemHeadings = {
  /** What a problem's subject is ("Container", "Condition"). */
  readonly of: string;
  /** What its figure or its time says ("Exit", "Since"). */
  readonly figure: string;
  /** How wide the subjects are drawn, where they are longer than a container's or a condition's name. */
  readonly ofWidth?: number | undefined;
};

const figureCell = ({ meta, at }: Problem): Cell =>
  meta !== undefined ? { kind: 'text', text: meta } : at === undefined ? { kind: 'text', text: '' } : { kind: 'age', at };

// One set of columns for each pair of headings: a table takes new columns for a change of its shape.
const columnsOf = new Map<string, DetailTableSection<Problem>['columns']>();

function columns({ of, figure, ofWidth = 200 }: ProblemHeadings): DetailTableSection<Problem>['columns'] {
  const key = `${of}\n${figure}\n${String(ofWidth)}`;
  let made = columnsOf.get(key);
  if (made === undefined) {
    made = [
      { id: 'reason', header: 'Reason', width: 200, cell: ({ word, role }) => ({ kind: 'status', label: word, role }) },
      { id: 'of', header: of, width: ofWidth, cell: ({ subject, to }) => (to === undefined ? { kind: 'text', text: subject } : { kind: 'ref', text: subject, to }) },
      { id: 'message', header: 'Message', cell: ({ detail, note }) => ({ kind: 'text', text: detail ?? '', ...(note === undefined ? {} : { tip: note }) }) },
      { id: 'figure', header: figure, width: 180, align: 'end', cell: figureCell },
    ];
    columnsOf.set(key, made);
  }

  return made;
}

/** How much of a line a row draws. */
const LINE = 500;

/**
 * A container's last words and the cluster's messages may hold a password: a problem stands at the top of the page, so none is shown, hovered or copied there. What is read of them is covered first and cut to the line a row draws
 * after, so that no secret is halved.
 */
function covered(problem: Problem): Problem {
  const { detail, note } = problem;
  return detail === undefined && note === undefined
    ? problem
    : { ...problem, ...(detail === undefined ? {} : { detail: coveredText(readable(detail)).slice(0, LINE) }), ...(note === undefined ? {} : { note: coveredText(readable(note)) }) };
}

/** The ids of the checks whose findings a section already says, so that the page does not tell them again below. A host that does not know the member shows both. */
type Covering = { readonly covers?: readonly string[] };

/** The table of problems, full width and first, with the command that mends the first of them in its heading. Nothing for none. */
export function problemSection(
  problems: readonly Problem[],
  headings: ProblemHeadings,
  action?: DetailTableSection<Problem>['action'],
  covers?: readonly string[],
): (DetailTableSection<Problem> & Covering) | undefined {
  if (problems.length === 0) {
    return undefined;
  }

  return {
    id: 'problem',
    kind: 'table',
    title: problems.length === 1 ? 'Problem' : 'Problems',
    ...(problems.length === 1 ? {} : { count: problems.length }),
    priority: PRIORITY,
    ...(action === undefined ? {} : { action }),
    ...(covers === undefined ? {} : { covers }),
    columns: columns(headings),
    rows: problems.map(covered),
    getRowKey: ({ key }) => key,
  };
}

/** The conditions of an object that are not as they should be: one row for those that say the same (a Node whose agent is gone says so of each of its conditions), with `Ready` first. */
export function conditionProblems(rows: readonly ConditionRow[]): readonly Problem[] {
  const said = new Map<string, ConditionRow[]>();
  for (const row of rows.filter(notOk).sort((a, b) => Number(b.type === 'Ready') - Number(a.type === 'Ready'))) {
    const words = `${row.reason ?? row.status}\n${row.message ?? ''}`;
    said.set(words, [...(said.get(words) ?? []), row]);
  }

  return [...said.values()].map((same) => {
    const [first] = same as [ConditionRow, ...ConditionRow[]];
    const { key, reason, status, message, changedAt } = first;
    return {
      key,
      word: reason ?? status,
      role: same.some(({ role }) => role === 'error') ? 'error' : first.role,
      // The others are named by the Conditions of the page.
      subject: same.length === 1 ? first.type : `${first.type} +${String(same.length - 1)}`,
      ...(message === undefined ? {} : { detail: message, note: message }),
      ...(changedAt === undefined ? {} : { at: changedAt }),
    };
  });
}

/** What was said last. */
export const latestOf = <T extends { readonly at: number }>(said: readonly T[]): T | undefined =>
  said.reduce<T | undefined>((latest, one) => (latest === undefined || one.at > latest.at ? one : latest), undefined);

/** The headings of problems that are conditions. */
export const CONDITION_HEADINGS: ProblemHeadings = { of: 'Condition', figure: 'Since' };
