import type { KindDefinition, KindRow } from '../kinds/definition';
import type { PersistentVolumeClaimRow } from '../kinds/persistentvolumeclaims/row';
import { kindListSource } from '../kinds/source';
import type { KindView } from '../kinds/useKindRows';
import { STUCK_AFTER_MS, type Rule, type Severity } from '../kinds/verdicts';

// What the cluster overview says of one kind's read, and which of its objects fail by the kind's rule (`kinds/verdicts.ts`).

/** What the overview speaks of a kind with: its words, its page and its type. A kind's definition is that, and more. */
export type KindWords = Pick<KindDefinition<KindRow>, 'kind' | 'nouns' | 'page' | 'type'>;

/** An object that fails, as the page lists it: which it is, and what is wrong with it. */
export type Failing = {
  readonly name: string;
  /** Empty for a kind that lives in no namespace. */
  readonly namespace: string;
  readonly word: string;
  readonly role: Severity;
  /** What more is known of it: `3 restarts`, `1 of 3 ready`, `waiting for a volume`. */
  readonly extra: string | undefined;
};

/**
 * The first instant at which a claim that is Pending and not yet failing will be failing, which is when the overview has to look at the claims again with no change in what it holds (time is the only thing that
 * turns them). Nothing when no claim is waiting its turn: one that fails already is on the page, and one that is not Pending does not change with time.
 */
export function nextStuck(rows: readonly PersistentVolumeClaimRow[], now: number): number | undefined {
  let next: number | undefined;
  for (const { status, createdAt } of rows) {
    if (status?.word !== 'Pending' || createdAt === undefined) {
      continue;
    }

    const turns = createdAt + STUCK_AFTER_MS + 1;
    if (turns > now && (next === undefined || turns < next)) {
      next = turns;
    }
  }

  return next;
}

/** A read the user may not make, or that failed. */
export type Problem = {
  /** The user may not list the kind: asking again cannot change it. */
  readonly denied: boolean;
  /** Why, in words a person reads: the plugin's own sentence for a refusal, and for a failure the words the lists say. */
  readonly cause: string;
  /** Asks again (the view's own retry). Absent where asking again cannot help: a refusal, a connection that is gone. */
  readonly retry: (() => Promise<void>) | undefined;
};

/** What one kind's read says, as the overview reads it. */
export type Observation = {
  readonly kind: KindWords;
  /** The cluster serves the kind. A kind it does not serve is not mentioned. */
  readonly served: boolean;
  /** How many objects are here: the first rows, or the whole set. */
  readonly loaded: number;
  /** Whether `loaded` is every object of the kind. */
  readonly complete: boolean;
  /** The read that failed or was refused. The rows that were read stay beside it. */
  readonly problem: Problem | undefined;
  /** Nothing of it was read before its server stopped answering: nothing is said of it but that. */
  readonly unread?: boolean;
  /** The objects that fail, in the order of the rows. */
  readonly failing: readonly Failing[];
};

/**
 * The objects of `rows` that fail by `rule` at the instant `now`, in the order of the rows. It is the one part of reading a kind that costs by the number of its objects (a cluster has thousands of Pods), so the page
 * keeps it between renders and does it again only when the rows or the instant change.
 */
export function failingOf<TRow extends KindRow>(rows: readonly TRow[], rule: Rule<TRow> | undefined, now: number): readonly Failing[] {
  if (rule === undefined) {
    return [];
  }

  return rows.flatMap((row): Failing[] => {
    const verdict = rule(row, now);
    return verdict === undefined ? [] : [{ name: row.name, namespace: row.namespace, word: verdict.word, role: verdict.role, extra: verdict.extra }];
  });
}

/**
 * One kind's read, as the overview says it: whether the kind is served, how many objects are here and whether they are all of them, what failed to be read and why, and which of the objects fail by the kind's
 * `rule` at the instant `now`. The words of a failure are the lists' (`kindListSource`), so that the overview and the list of the same kind say one thing; a refusal is the overview's own sentence, which names no
 * namespace, whatever the person chose. `failing` is `failingOf(view.rows, rule, now)`, which a caller that has it already gives.
 */
export function observe<TRow extends KindRow>(kind: KindWords, view: KindView<TRow>, rule: Rule<TRow> | undefined, now: number, failing: readonly Failing[] = failingOf(view.rows, rule, now)): Observation {
  const served = view.state.kind !== 'unsupported';
  const plural = kind.nouns.other;
  const listed = kindListSource(view, plural).state;
  const refused = view.state.kind === 'denied' || view.failure?.kind === 'denied';
  let problem: Problem | undefined;
  if (served && listed.kind === 'failed') {
    problem = refused
      ? { denied: true, cause: `You don't have permission to list ${plural}.`, retry: undefined }
      : { denied: false, cause: listed.message ?? `${plural} could not be read.`, retry: listed.retry === undefined ? undefined : view.retry };
  }

  return { kind, served, loaded: view.rows.length, complete: view.complete, problem, failing };
}
