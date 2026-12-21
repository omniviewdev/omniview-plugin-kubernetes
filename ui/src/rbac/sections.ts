import type { Cell } from '@omniviewdev/kit';
import type { DetailKvSection, DetailListRow, DetailListSection, DetailSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../kinds/definition';
import { notesFirst, viewAll } from '../kinds/detail/overview';
import { refCell } from '../kinds/display';

import type { Access, AccountBinding, BackendRead, CoverageIssue, RbacObject, ReadFailure, Subject } from './accessRead';
import type { BoundBinding, RoleBindings } from './boundTo';

// The Overview cards that say who is bound to what: "Access" on a ServiceAccount (the bindings that name it and the role each grants) and "Bound to" on a Role or a ClusterRole (the subjects of the bindings that grant it). Pure: the page's hook gives
// them what the backend answered and the state they act on, and draws what they return. A read that has not answered, one that failed and an answer that could not read a part of the cluster are each said in words and never drawn as an empty list: a card
// that says nobody is bound says it only of an answer that read everything it asked for. The heading's count is there only for a whole answer.

/** How many rows show before the heading's "View all". */
export const SHOWN = 8;

export type SectionState = {
  readonly live: boolean;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly retry: () => void;
  /** Where an object's page is, for the links of the bindings and roles a card names. */
  readonly resolve?: Resolve | undefined;
};

/** The command at the end of a section's heading. */
type SectionAction = NonNullable<DetailListSection['action']>;

const say = (id: string, title: string, detail?: string): DetailListRow => ({ id, title: { kind: 'text', text: title }, ...(detail === undefined ? {} : { detail }) });

const group = (count: number): string => count.toLocaleString('en-US');

/** The words of a refusal or a failure of the read itself. */
function failureWords(failure: ReadFailure, what: string): { readonly title: string; readonly detail: string; readonly retry: boolean } {
  switch (failure) {
    case 'denied':
      return { title: `Not allowed to read ${what}`, detail: 'Your credentials may not read RBAC objects here.', retry: false };
    case 'sign-in':
      return { title: `Sign in to read ${what}`, detail: 'The connection needs you to sign in again.', retry: true };
    case 'removed':
      return { title: 'The object was deleted', detail: 'It no longer exists in the cluster.', retry: false };
    case 'changed':
      return { title: 'The object changed', detail: 'It is read again when the page shows its new version.', retry: true };
    case 'unavailable':
      return { title: `The ${what} are not available`, detail: 'The host has no answer for this object right now (it may not record it, may not be allowed to show part of it, or may hold another version). Asking again may help.', retry: true };
    case 'failed':
      return { title: `Couldn't read ${what}`, detail: 'Asking again may help.', retry: true };
  }
}

function issueReason(reason: string): string {
  switch (reason) {
    case 'forbidden':
      return 'access denied';
    case 'not-found':
      return 'not found';
    case 'limit':
      return 'read limit reached';
    case 'scope-restricted':
      return 'only some namespaces could be read';
    default:
      return 'unavailable';
  }
}

const qualified = ({ namespace, name }: Pick<RbacObject, 'namespace' | 'name'>): string => (namespace === '' ? name : `${namespace}/${name}`);

/** What a part of the cluster that could not be read is, in words: `RoleBindings of team: access denied`. */
export function issueWords({ kind, namespace, name, reason }: CoverageIssue): string {
  const of = name !== '' ? ` ${qualified({ namespace, name })}` : namespace !== '' ? ` of ${namespace}` : kind === 'RoleBinding' || kind === 'ClusterRoleBinding' ? 's' : '';
  return `${kind}${of}: ${issueReason(reason)}`;
}

const refOf = ({ kind, namespace, name }: RbacObject, resolve: Resolve | undefined): Cell =>
  refCell({ kind, name, ...(namespace === '' ? {} : { namespace }) }, `${kind} ${qualified({ namespace, name })}`, 'No object', resolve);

/** The rows that say what is not whole about an answer, after the rows of the answer. */
function notes(issues: readonly CoverageIssue[], live: boolean): readonly DetailListRow[] {
  return [
    ...(issues.length === 0 ? [] : [say('issues', 'Some bindings could not be read', issues.map(issueWords).join('; '))]),
    ...(live ? [] : [say('snapshot', 'Not kept current', 'Live updates are unavailable. This is a snapshot.')]),
  ];
}

/** A card that says one thing: the read is on its way, failed, or found nothing. `detail` is the tip of its words; `action` is the section's Retry. */
function stated(id: string, title: string, priority: number, row: DetailListRow, action?: SectionAction): DetailKvSection {
  const text = row.title.kind === 'text' ? row.title.text : '';
  return {
    kind: 'kv',
    id,
    title,
    priority,
    rows: [{ id: row.id, label: row.id === 'loading' ? 'Status' : 'State', cell: { kind: 'text', text, ...(row.detail === undefined ? {} : { tip: row.detail }) }, wide: true }],
    ...(action === undefined ? {} : { action }),
  };
}

const issueNote = (issues: readonly CoverageIssue[]): string => issues.map(issueWords).join('; ');

function listing(id: string, title: string, priority: number, rows: readonly DetailListRow[], count: number | null, action: SectionAction | undefined): DetailListSection {
  return { kind: 'list', id, title, rows, priority, ...(count === null ? {} : { count }), ...(action === undefined ? {} : { action }) };
}

const rank = (via: string): number => (via === 'ServiceAccount' ? 0 : via === 'User' ? 1 : 2);

function viaWords(via: RbacObject): string {
  switch (via.kind) {
    case 'ServiceAccount':
      return 'names this account';
    case 'User':
      return `as user ${via.name}`;
    default:
      return `as group ${via.name}`;
  }
}

const scopeWords = (binding: RbacObject): string => (binding.kind === 'ClusterRoleBinding' || binding.namespace === '' ? 'Cluster-wide' : `Namespace ${binding.namespace}`);

function accountRows(bindings: readonly AccountBinding[], resolve: Resolve | undefined): readonly DetailListRow[] {
  const ordered = [...bindings].sort((a, b) => rank(a.via.kind) - rank(b.via.kind) || a.role.name.localeCompare(b.role.name, 'en') || a.binding.name.localeCompare(b.binding.name, 'en'));
  return ordered.map((entry) => ({
    id: entry.id,
    title: refOf(entry.role, resolve),
    detail: `${scopeWords(entry.binding)} · ${viaWords(entry.via)}`,
    meta: refOf(entry.binding, resolve),
  }));
}

/** The card of a ServiceAccount: the bindings that name it, and the role of each. */
export function accessSection(read: BackendRead<Access>, { live, expanded, toggle, retry, resolve }: SectionState): DetailSection {
  const ID = 'access';
  const TITLE = 'Access';
  const PRIORITY = 18;
  if (read.kind === 'loading') {
    return stated(ID, TITLE, PRIORITY, say('loading', 'Reading access'));
  }

  const { value } = read;
  if (value === undefined) {
    const words = failureWords(read.kind === 'failed' ? read.failure : 'failed', 'access');
    return stated(ID, TITLE, PRIORITY, say('failed', words.title, words.detail), words.retry ? { label: 'Retry', onSelect: retry } : undefined);
  }


  const whole = value.issues.length === 0;
  const rows = accountRows(value.bindings, resolve);
  const refreshFailed = read.kind === 'failed' ? [say('refresh', "Couldn't read it again", failureWords(read.failure, 'access').detail)] : [];
  const extra = [...notes(value.issues, live), ...refreshFailed];
  if (rows.length === 0) {
    const none = say('none', whole ? 'No binding names this account' : 'No binding found', whole ? 'No RoleBinding or ClusterRoleBinding gives it a role.' : issueNote(value.issues));
    const retryAction = read.kind === 'failed' ? { label: 'Retry', onSelect: retry } : undefined;
    // An empty answer that is a snapshot, or that could not be read again, says so beside the conclusion: the person would otherwise take "no binding" for what is true now.
    const kept = [...notes([], live), ...refreshFailed];
    return kept.length === 0 ? stated(ID, TITLE, PRIORITY, none, retryAction) : listing(ID, TITLE, PRIORITY, [none, ...kept], null, retryAction);
  }

  const shown = expanded ? rows : rows.slice(0, SHOWN);
  const action = rows.length > SHOWN ? { label: expanded ? 'Show fewer' : viewAll(rows.length, extra.length, true), onSelect: toggle } : read.kind === 'failed' ? { label: 'Retry', onSelect: retry } : undefined;
  return listing(ID, TITLE, PRIORITY, notesFirst(extra, shown, whole), whole ? rows.length : null, action);
}

const subjectRank = (kind: string): number => (kind === 'ServiceAccount' ? 0 : kind === 'User' ? 1 : kind === 'Group' ? 2 : 3);

function subjectTitle(subject: Subject, binding: RbacObject, resolve: Resolve | undefined): Cell {
  if (subject.kind === 'ServiceAccount') {
    const namespace = subject.namespace === '' ? binding.namespace : subject.namespace;
    return refCell({ kind: 'ServiceAccount', name: subject.name, ...(namespace === '' ? {} : { namespace }) }, `ServiceAccount ${qualified({ namespace, name: subject.name })}`, 'No subject', resolve);
  }

  return { kind: 'text', text: `${subject.kind} ${subject.name}` };
}

/**
 * One row for each subject of each binding, a subject that two bindings name once for each, with its binding a link at the end; and, apart from them, the one warning that says which bindings name subjects that are not listed. A warning is no row of the list: it is
 * never counted as an item, and a collapsed list never hides it.
 */
function boundRows(bindings: readonly BoundBinding[], resolve: Resolve | undefined): { readonly rows: readonly DetailListRow[]; readonly warnings: readonly DetailListRow[]; readonly whole: boolean } {
  const rows: DetailListRow[] = [];
  const cut: string[] = [];
  let whole = true;
  for (const binding of bindings) {
    const meta = refOf(binding, resolve);
    const place = scopeWords(binding);
    if (binding.subjects.length === 0 && !binding.cut) {
      rows.push({ id: `${binding.kind}/${qualified(binding)}`, title: { kind: 'text', text: 'No subjects' }, detail: place, meta });
    }

    const ordered = [...binding.subjects].sort((a, b) => subjectRank(a.kind) - subjectRank(b.kind) || a.name.localeCompare(b.name, 'en'));
    for (const subject of ordered) {
      rows.push({ id: `${binding.kind}/${qualified(binding)}/${subject.kind}/${subject.namespace}/${subject.name}`, title: subjectTitle(subject, binding, resolve), detail: place, meta });
    }

    // The plugin records a prefix of a binding's subjects and says, in a flag of its own, whether any was left out: a binding with the flag (or without a word of it) is no whole list.
    if (binding.cut) {
      whole = false;
      const missing = binding.count === undefined ? undefined : binding.count - binding.subjects.length;
      cut.push(`${qualified(binding)}: ${missing !== undefined && missing > 0 ? `${group(missing)} more` : 'more than listed'}`);
    }
  }

  const warnings = cut.length === 0 ? [] : [say('cut', 'Some subjects are not listed', `The host records only part of the subjects of a binding. ${cut.join('; ')}.`)];
  return { rows, warnings, whole };
}

/** The card of a Role or a ClusterRole: who the bindings that grant it bind it to. */
export function boundSection(read: BackendRead<RoleBindings>, { expanded, toggle, retry, resolve }: Pick<SectionState, 'expanded' | 'toggle' | 'retry' | 'resolve'>): DetailSection {
  const ID = 'boundTo';
  const TITLE = 'Bound to';
  const PRIORITY = 24;
  if (read.kind === 'loading') {
    return stated(ID, TITLE, PRIORITY, say('loading', 'Reading bindings'));
  }

  const { value } = read;
  if (value === undefined) {
    const words = failureWords(read.kind === 'failed' ? read.failure : 'failed', 'bindings');
    return stated(ID, TITLE, PRIORITY, say('failed', words.title, words.detail), words.retry ? { label: 'Retry', onSelect: retry } : undefined);
  }

  const { rows, warnings, whole: untruncated } = boundRows(value.bindings, resolve);
  const whole = untruncated && value.whole;
  const refreshFailed = read.kind === 'failed' ? [say('refresh', "Couldn't read it again", failureWords(read.failure, 'bindings').detail)] : [];
  // Every warning is a row of its own, outside the rows that collapse and never an item: coverage, subjects left out, a snapshot, a refresh that failed.
  const extra = [
    ...(value.whole ? [] : [say('incomplete', 'Some bindings could not be read', 'The host did not read every RoleBinding and ClusterRoleBinding of the cluster: what is said here is of what it read.')]),
    ...warnings,
    ...refreshFailed,
  ];
  const retryAction = read.kind === 'failed' ? { label: 'Retry', onSelect: retry } : undefined;
  // A binding whose subjects are all cut has no row and is still a binding: the conclusion "nothing grants the role" is of the bindings there are.
  if (value.bindings.length === 0) {
    if (whole && extra.length === 0) {
      return stated(ID, TITLE, PRIORITY, say('none', 'No binding grants this role', 'No RoleBinding or ClusterRoleBinding names it.'));
    }

    // Nothing found is a conclusion of what was read: it is qualified, and what is not whole stays in view beside it.
    const none = say('none', whole ? 'No binding grants this role' : 'No binding found in what was read', whole ? 'No RoleBinding or ClusterRoleBinding names it.' : 'This is not shown to be every binding there is.');
    return listing(ID, TITLE, PRIORITY, [none, ...extra], null, retryAction);
  }

  const shown = expanded ? rows : rows.slice(0, SHOWN);
  // A number on the action is a claim of the whole: an answer that is not whole says "View all" and no number.
  const action = rows.length > SHOWN ? { label: expanded ? 'Show fewer' : viewAll(rows.length, extra.length, whole), onSelect: toggle } : retryAction;
  return listing(ID, TITLE, PRIORITY, notesFirst(extra, shown, whole), whole ? rows.length : null, action);
}
