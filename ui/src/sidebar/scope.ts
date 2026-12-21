import type { ScopeDimensionV1, ScopeSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { QueryScope, ResourceType } from '@omniviewdev/runtime/ui/v2';

// The namespaces a count (or a list) is read in: all of them, or one of a chosen few. The person chooses them in the scope lane (SC1): the host keeps the choice for a connection, the same in every tab of the window, and hands it to every
// hook of the plugin as `ContextV1.scope`. The scope is a value of its own, an input of what reads, so that a change of choice changes what is asked, what is kept and what a refusal says, and nothing else.

/** The dimension the plugin's namespaced types declare among their query dimensions, and the one a person narrows a connection by. */
const NAMESPACE_DIMENSION = 'namespace';

export type NamespaceScope =
  | { readonly kind: 'all' }
  /** One of a chosen few. A choice of none is no choice: all of them. */
  | { readonly kind: 'oneOf'; readonly namespaces: readonly string[] };

export const ALL_NAMESPACES: NamespaceScope = { kind: 'all' };

/** What the contribution declares of the dimension (`ContributionV1.scopes`): the words of the control the host draws in the scope lane, and of its picker. */
export const NAMESPACE_SCOPE: ScopeDimensionV1 = {
  dimension: NAMESPACE_DIMENSION,
  label: 'Namespaces',
  icon: 'folder-tree',
  words: { all: 'All namespaces', other: 'namespaces', search: 'Search namespaces', empty: 'No namespaces' },
};

/**
 * The most namespaces a choice is handed to the backend as, which reads each of them on its own (the owner's decision of 2026-12-01, SC1; the number is not measured). A list of a choice of several namespaces is one source
 * that follows each of them: the plugin's backend keeps one shared informer and takes one probe List for each namespace of a scope, in sequence, before the first rows (the host's docs/ui-next/optimisations.md, K8G-8: 40 namespaces
 * are 40 informers and 40 probes). The sidebar's count of a choice of several is the sum of one read for each namespace (the backend has no count for several: it answers unknown), at most four of them at a time (`store.ts`).
 *
 * Above the cap a list reads every namespace through its one source, as a list of every namespace does, and keeps the rows of the namespaces chosen: its count, its facets and its footer are those of the rows it keeps. The sidebar reads
 * no count for a choice above the cap (an open list of that choice says its own). A person who may list in the namespaces they chose and not in the cluster is refused that read, and the page then reads the namespaces chosen on their own, for that
 * choice in that connection (`narrowPlan`, `useKindRows`): one source more than a choice within the cap, opened only after the refusal, so that nine namespaces are not refused what eight are given.
 */
export const MAX_NAMESPACE_READS = 8;

/** The namespaces a scope names: sorted and each once, so that one choice is one read however it was made. None for all of them. */
export function namespacesOf(scope: NamespaceScope): readonly string[] {
  return scope.kind === 'all' ? [] : [...new Set(scope.namespaces)].sort();
}

/**
 * What the host says is chosen of the namespaces (`ContextV1.scope`) as the scope this plugin reads. Every namespace for what the host does not say (a host that predates the choice, a route that names no connection), for
 * an entry that says any, and for one of no value (the host never says that, and a read of no namespace is not a choice a person makes). The entries of other dimensions say nothing of namespaces.
 */
export function namespaceScopeOf(selection: readonly ScopeSelectionV1[] | undefined): NamespaceScope {
  const entry = selection?.find(({ dimension }) => dimension === NAMESPACE_DIMENSION);
  if (entry === undefined || entry.match === 'any') {
    return ALL_NAMESPACES;
  }

  const namespaces = namespacesOf({ kind: 'oneOf', namespaces: entry.values });
  return namespaces.length === 0 ? ALL_NAMESPACES : { kind: 'oneOf', namespaces };
}

/**
 * The scope a read asks the runtime for (`useResolvedResourceTarget`'s `scope`): one constraint on the namespace dimension for a chosen few, and none for all of them, where the runtime reads a declared dimension that is left out as any. It is meant for a
 * namespaced kind only: a kind that lives in no namespace has no such dimension, and the backend refuses it (INVALID_REQUEST).
 */
export function scopeConstraint(scope: NamespaceScope): QueryScope | undefined {
  const values = namespacesOf(scope);
  return values.length === 0 ? undefined : [{ dimension: NAMESPACE_DIMENSION, match: 'oneOf', values }];
}

/** A string that is the same for the scopes that read the same, and for no others. */
export function scopeKey(scope: NamespaceScope): string {
  return JSON.stringify(namespacesOf(scope));
}

/** The scope a key says (`scopeKey`). The key is the one thing that says what a scope reads, so a hook that holds one value for one content holds it by its key. */
export function scopeOfKey(key: string): NamespaceScope {
  const namespaces = JSON.parse(key) as string[];
  return namespaces.length === 0 ? ALL_NAMESPACES : { kind: 'oneOf', namespaces };
}

/**
 * The independent reads that make up the count of a scope: one for every namespace chosen, up to the cap; one for every namespace; none above the cap (a choice of so many is counted by an open list alone). The graph's count has no scope of
 * several namespaces, so a choice of several is the sum of its parts.
 */
export function countScopes(scope: NamespaceScope): readonly NamespaceScope[] {
  const namespaces = namespacesOf(scope);
  return namespaces.length === 0 ? [ALL_NAMESPACES] : namespaces.length > MAX_NAMESPACE_READS ? []
    : namespaces.map<NamespaceScope>((namespace) => ({ kind: 'oneOf', namespaces: [namespace] }));
}

/** How a kind is read in a scope, from what it asks of the runtime to what its page keeps. */
export type ReadPlan = {
  /** What the read asks the runtime for: the constraint on the namespace dimension, or none for every namespace, and for a kind that lives in no namespace. */
  readonly constraint: QueryScope | undefined;
  /** Set when the read is of every namespace for a choice of more than the cap (`MAX_NAMESPACE_READS`): the namespaces whose rows the page keeps. Undefined: the page keeps every row it reads. */
  readonly keep: ReadonlySet<string> | undefined;
  /** The namespaces the read is of, for the words of a refusal: the choice, or every namespace when the page reads them all to keep a few. */
  readonly read: NamespaceScope;
};

const READS_ALL: ReadPlan = { constraint: undefined, keep: undefined, read: ALL_NAMESPACES };

/**
 * How a kind is read in the scope: a kind that lives in no namespace is never given one, whatever is chosen; a choice of up to the cap is handed to the backend; a choice of more is read as every namespace and its rows are kept
 * (`MAX_NAMESPACE_READS`).
 */
export function readPlan(scope: NamespaceScope, namespaced: boolean): ReadPlan {
  const namespaces = namespaced ? namespacesOf(scope) : [];
  if (namespaces.length === 0) {
    return READS_ALL;
  }

  return namespaces.length > MAX_NAMESPACE_READS ? { constraint: undefined, keep: new Set(namespaces), read: ALL_NAMESPACES } : { constraint: scopeConstraint(scope), keep: undefined, read: scope };
}

/**
 * A choice above the cap, read as the namespaces chosen: what a page falls back to when the read of every namespace was refused to the person (who may list in some namespaces and not in the cluster; `useKindRows`). The backend reads each of them on its
 * own and every row it answers is kept. It is one source more than a choice within the cap, opened only after that refusal and for that choice.
 */
export function narrowPlan(scope: NamespaceScope): ReadPlan {
  return { constraint: scopeConstraint(scope), keep: undefined, read: scope };
}

/** The scope in a sentence: "all namespaces", "the namespace dev", "the namespaces a and b", "the namespaces a, b and c". */
export function scopeText(scope: NamespaceScope): string {
  const names = namespacesOf(scope);
  if (names.length === 0) {
    return 'all namespaces';
  }

  if (names.length === 1) {
    return `the namespace ${names[0]}`;
  }

  return `the namespaces ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The most characters of a face's text (`ShellScopeFace.text`, ch16 S10). */
const FACE_LIMIT = 24;

/**
 * What the Namespaces face says of the choice, for a host that predates SC1 (a host that has it writes the text itself, by this same rule: the host's `faceText`): every namespace; one or two, joined by a comma, when they fit in the 24
 * characters of a face; otherwise how many. One name that does not fit alone is cut with an ellipsis, since "1 namespaces" is not a count a person can read.
 */
export function scopeFaceText(scope: NamespaceScope): string {
  const names = namespacesOf(scope);
  if (names.length === 0) {
    return NAMESPACE_SCOPE.words.all;
  }

  if (names.length <= 2) {
    const joined = names.join(', ');
    if (joined.length <= FACE_LIMIT) {
      return joined;
    }

    if (names.length === 1) {
      return `${joined.slice(0, FACE_LIMIT - 1)}…`;
    }
  }

  return `${String(names.length)} ${NAMESPACE_SCOPE.words.other}`;
}

/** Whether the kind lives in a namespace, as the catalog says it: the namespace is among the type's query dimensions (a cluster-scoped type has the name alone). */
export function isNamespaced(type: Pick<ResourceType, 'queryDimensions'>): boolean {
  return type.queryDimensions.some(({ name }) => name === NAMESPACE_DIMENSION);
}
