import type { MatrixMark, OverviewMatrix, OverviewMatrixRow } from '../detail/overview';
import { isObject } from '../object';

// The rules of a Role or a ClusterRole as the matrix of the Overview: what the role says of resources and verbs, from its own `rules` and nothing else (no discovery, no other object). A row is a resource of an API group (the way `kubectl` spells it,
// `deployments.apps`) or a path that is not a resource; a column is a verb. A verb with a column is marked; any other verb of the row is said in words. A `*` is a name like any other, drawn as it is, and a `*` verb marks every column.
// Whether the cluster serves a resource, and what a subject may do through all its roles, are the Permissions tab's and the backend's: this is what the role DECLARES.

/** The verbs that have a column, in the order of the API's own (`kubectl api-resources` prints them so). */
export const VERBS = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'] as const;

/** How many rows show before "View all". */
export const SHOWN = 12;

const strings = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

type Cell = { all: boolean; names: Set<string> };
type Draft = { label: string; tip: string; url: boolean; cells: Map<string, Cell>; other: Set<string> };

/** `deployments.apps`, `pods`, `pods/log`, `deployments.apps/scale`: the group is said once, after the resource and before its subresource. */
export function resourceLabel(group: string, resource: string): string {
  if (group === '') {
    return resource;
  }

  const slash = resource.indexOf('/');
  return slash === -1 ? `${resource}.${group}` : `${resource.slice(0, slash)}.${group}${resource.slice(slash)}`;
}

function mark(draft: Draft, verb: string, names: readonly string[]): void {
  if (!(VERBS as readonly string[]).includes(verb)) {
    draft.other.add(verb);
    return;
  }

  const cell = draft.cells.get(verb) ?? { all: false, names: new Set<string>() };
  if (names.length === 0) {
    cell.all = true;
  }

  for (const name of names) {
    cell.names.add(name);
  }

  draft.cells.set(verb, cell);
}

const markOf = ({ all, names }: Cell, label: string, verb: string): MatrixMark =>
  all ? { kind: 'all' } : { kind: 'some', tip: `${verb} ${label}: only ${[...names].join(', ')}` };

/**
 * What the `rules` say, as rows: one for each resource of each group (or path), with the verbs the rules give it, from all the rules that name it. Rows are in the order of their words, the wildcard first and the paths last. The API sends `rules: null` for a
 * role with none and may omit it: both are no rows. Undefined for a `rules` that is neither a list nor absent, which says nothing. A rule that is not an object, or names no verb, gives nothing.
 */
export function rulesMatrix(rules: unknown): OverviewMatrix | undefined {
  if (rules !== undefined && rules !== null && !Array.isArray(rules)) {
    return undefined;
  }

  const drafts = new Map<string, Draft>();
  for (const rule of (rules ?? []) as readonly unknown[]) {
    if (!isObject(rule)) {
      continue;
    }

    const verbs = strings(rule.verbs);
    const names = strings(rule.resourceNames);
    const targets: ReadonlyArray<{ readonly id: string; readonly label: string; readonly tip: string; readonly url: boolean }> = [
      ...strings(rule.nonResourceURLs).map((url) => ({ id: `url:${url}`, label: url, tip: `Non-resource URL ${url}`, url: true })),
      ...strings(rule.apiGroups).flatMap((group) =>
        strings(rule.resources).map((resource) => ({
          id: `${group}\u0000${resource}`,
          label: resourceLabel(group, resource),
          tip: group === '' ? `${resource} (core API group)` : `${resource} in API group ${group}`,
          url: false,
        })),
      ),
    ];
    for (const target of targets) {
      const draft = drafts.get(target.id) ?? { label: target.label, tip: target.tip, url: target.url, cells: new Map<string, Cell>(), other: new Set<string>() };
      for (const verb of verbs) {
        if (verb === '*') {
          for (const column of VERBS) {
            mark(draft, column, target.url ? [] : names);
          }

          draft.other.add('*');
        } else {
          mark(draft, verb, target.url ? [] : names);
        }
      }

      drafts.set(target.id, draft);
    }
  }

  const ordered = [...drafts.entries()].sort(
    ([, a], [, b]) => Number(a.url) - Number(b.url) || Number(b.label.startsWith('*')) - Number(a.label.startsWith('*')) || a.label.localeCompare(b.label, 'en'),
  );
  const rows = ordered.map(([id, draft]): OverviewMatrixRow => {
    const marks = Object.fromEntries([...draft.cells].map(([verb, cell]) => [verb, markOf(cell, draft.label, verb)]));
    const other = [...draft.other].join(', ');
    return { id, label: draft.label, tip: draft.tip, marks, ...(other === '' ? {} : { other }) };
  });
  return { kind: 'matrix', id: 'rules', title: 'Rules by resource', rowHeader: 'Resource', columns: VERBS, otherLabel: 'Other verbs', rows, priority: 20 };
}

/** The matrix with only its first rows, and the command that shows the rest; the whole one when it is short or `expanded`. The heading counts all of them. */
export function shownRules(matrix: OverviewMatrix, expanded: boolean, toggle: () => void): OverviewMatrix {
  if (matrix.rows.length <= SHOWN) {
    return matrix;
  }

  const total = matrix.rows.length.toLocaleString('en-US');
  return {
    ...matrix,
    count: matrix.rows.length,
    rows: expanded ? matrix.rows : matrix.rows.slice(0, SHOWN),
    action: { label: expanded ? 'Show fewer' : `View all ${total}`, onSelect: toggle },
  };
}
