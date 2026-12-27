import type { KindDefinition, KindRow } from '../kinds/definition';
import { kindListSource } from '../kinds/source';
import type { KindView } from '../kinds/useKindRows';
import type { Rule, Verdict } from '../kinds/verdicts';

// What the cluster overview says of one kind's read, and which of its objects fail by the kind's rule (`kinds/verdicts.ts`): the numbers of the Workloads table. What needs attention is not judged here (`../attention/`).

/** What the overview speaks of a kind with: its words, its page and its type. A kind's definition is that, and more. */
export type KindWords = Pick<KindDefinition<KindRow>, 'kind' | 'nouns' | 'page' | 'type'>;

/** A read the user may not make, or that failed. */
export type Problem = {
  /** The user may not list the kind: asking again cannot change it. */
  readonly denied: boolean;
  /** Why, in words a person reads: the plugin's own sentence for a refusal, and for a failure the words the lists say. */
  readonly cause: string;
  /** Asks again (the view's own retry). Absent where asking again cannot help: a refusal, a connection that is gone. */
  readonly retry: (() => Promise<void>) | undefined;
};

/** A row that fails by its kind's rule, and what the rule says of it. */
export type FailingRow = Verdict & { readonly row: KindRow };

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
  readonly failing: readonly FailingRow[];
  /** All the rows of the read, failing or not: the read's own array. */
  readonly rows?: readonly KindRow[];
};

/**
 * The objects of `rows` that fail by `rule`, in the order of the rows. It is the one part of reading a kind that costs by the number of its objects (a cluster has thousands of Pods), so the page keeps it between
 * renders and does it again only when the rows change.
 */
export function failingOf<TRow extends KindRow>(rows: readonly TRow[], rule: Rule<TRow> | undefined, now = Date.now()): readonly FailingRow[] {
  return rule === undefined ? [] : rows.flatMap((row) => {
    const verdict = rule(row, now);
    return verdict === undefined ? [] : [{ word: verdict.word, role: verdict.role, row }];
  });
}

/**
 * One kind's read, as the overview says it: whether the kind is served, how many objects are here and whether they are all of them, what failed to be read and why, and which of the objects fail by the kind's
 * `rule`. The words of a failure are the lists' (`kindListSource`), so that the overview and the list of the same kind say one thing; a refusal is the overview's own sentence, which names no namespace,
 * whatever the person chose. `failing` is `failingOf(view.rows, rule)`, which a caller that has it already gives.
 */
export function observe<TRow extends KindRow>(kind: KindWords, view: KindView<TRow>, rule: Rule<TRow> | undefined, failing: readonly FailingRow[] = failingOf(view.rows, rule)): Observation {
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

  return { kind, served, loaded: view.rows.length, complete: view.complete, problem, failing, rows: view.rows };
}
