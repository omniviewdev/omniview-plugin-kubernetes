import type { Cell, LinkTarget } from '@omniviewdev/kit';
import type { DetailKvSection, DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { GraphCoverage, GraphPageInfo } from '@omniviewdev/runtime/ui/v2';

import { kindNameOf } from '../history/kindNames';
import type { Recording } from '../history/useRecording';
import { PROVIDER } from '../kinds/definition';
import type { ObjectRef } from '../kinds/detail/overview';

import { GATEWAY_TYPE, INGRESS_TYPE, POD_TYPE, type User } from './usedBy';
import type { UsedByRead } from './useUsedBy';

// The "Used by" card of what certificates are kept in (a TLS Secret, and the Certificate that fills one): a row for each kind that names it, so that the card is as tall when it is read as before. A row says `None` only when every kind it
// stands for was observed whole; a kind the person may not list is `Not permitted`, and one the host does not record is `Not recorded`. A row is one line, so the person who asks for all is shown the users as a list. Pure.

/** The kinds that can name a Secret (`resourcers/relationship*.go`), by row. A type outside them that the host does not read takes nothing from this card. */
const ROWS = [
  { id: 'ingresses', label: 'Ingresses', types: [INGRESS_TYPE], required: [INGRESS_TYPE] },
  { id: 'gateways', label: 'Gateways', types: [GATEWAY_TYPE], required: [GATEWAY_TYPE] },
  {
    id: 'others',
    label: 'Others',
    types: [POD_TYPE, 'k8s:apps/deployments', 'k8s:apps/statefulsets', 'k8s:apps/daemonsets', 'k8s:batch/jobs', 'k8s:batch/cronjobs', 'k8s:/replicationcontrollers', 'k8s:/serviceaccounts'],
    required: [POD_TYPE],
  },
] as const;

const SECRET_TYPE = 'k8s:/secrets';

/** How much of a kind is known, the worst first. */
const GAPS = ['refused', 'unrecorded', 'pending', 'partial'] as const;
type Gap = (typeof GAPS)[number];

/** What a row with nothing to name says for each. */
const UNKNOWN: Readonly<Record<Gap, string>> = { refused: 'Not permitted', unrecorded: 'Not recorded', pending: 'Not read yet', partial: 'Not known' };

export type ByKindCard = {
  /** What the host says it records of the connection, once it has answered. */
  readonly recording: Recording;
  /** The host records the object's own kind: without it nothing is read. */
  readonly followed: boolean;
  readonly clearing: boolean;
  readonly read: UsedByRead;
  /** The connection the users are in, and the namespace of the object: a user of another namespace is named with its own. */
  readonly pluginID: string;
  readonly connection: string;
  readonly namespace: string;
  /** The connection's cluster has the Gateway API, or it is not known that it has not. */
  readonly gateways: boolean;
  readonly expanded: boolean;
  /** Its place in the column, when it is not last. */
  readonly priority?: number | undefined;
  readonly toggle: () => void;
  readonly retry: () => void;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
};

const said = (text: string): Cell => ({ kind: 'text', text });

/** What keeps the answer for one row from being the whole, or nothing. */
function gapOf(row: (typeof ROWS)[number], info: GraphPageInfo, coverage: GraphCoverage, cut: boolean, absent: boolean): Gap | undefined {
  const types: readonly string[] = row.types;
  const required: readonly string[] = row.required;
  const gaps = new Set<Gap>();
  for (const type of types) {
    const unread = coverage.unread?.find((entry) => entry.type === type);
    if (unread !== undefined) {
      gaps.add(unread.reason === 'refused' ? 'refused' : 'pending');
    }

    const entry = info.recording?.types.find((candidate) => candidate.type === type);
    if (entry === undefined) {
      if (required.includes(type)) {
        gaps.add('unrecorded');
      }
    } else if (absent && entry.state === 'stopped') {
      // An empty answer names no type it could not read. A type the host stopped reading is one the person may not list: an answer that is not empty says so of it.
      gaps.add('refused');
    } else if (entry.state === 'stopped' || entry.state === 'noEnvironment' || entry.state === 'overLimit' || entry.state === 'unsupportedScope') {
      gaps.add('unrecorded');
    } else if (entry.partial || entry.state !== 'recording') {
      gaps.add('partial');
    }

    if (coverage.unobserved.some((population) => population.type === type)) {
      gaps.add('partial');
    }
  }

  // Gaps that no type is named for: a bound cut the answer, the connection is not observed now, or a part is missing that the answer does not say the type of.
  const unnamed = coverage.partial && (coverage.unread?.length ?? 0) === 0 && coverage.unobserved.length === 0;
  // A Secret the history holds nothing of is named by nothing only where the host records every Secret: one it does not observe is not answered either.
  const unseen = absent && info.recording?.types.some((entry) => entry.type === SECRET_TYPE && entry.state === 'recording' && !entry.partial) !== true;
  if (cut || unnamed || unseen || coverage.skipped.length > 0 || coverage.unobservedTotal > coverage.unobserved.length || info.recording?.connected === false) {
    gaps.add('partial');
  }

  return GAPS.find((gap) => gaps.has(gap));
}

function targetOf(user: User, card: ByKindCard): LinkTarget {
  const group = user.type.slice(user.type.indexOf(':') + 1, user.type.indexOf('/'));
  const namespace = user.namespace === '' ? {} : { namespace: user.namespace };
  // A kind the plugin has no page for (a Gateway) is shown by the host's page of the resource.
  return (
    card.resolve({ group, kind: kindNameOf(user.type), name: user.name, ...namespace }) ?? {
      resource: {
        plugin: card.pluginID,
        connection: card.connection,
        reference: { address: { provider: PROVIDER, type: user.type, scope: user.namespace === '' ? [] : [{ dimension: 'namespace', value: user.namespace }], id: user.name } },
      },
    }
  );
}

/** The card for what the page holds. Its rows stand from the start: three, and two where the cluster has no Gateways. All of them asked for, it is a list. */
export function usedByKindSection(card: ByKindCard): DetailKvSection | DetailListSection {
  const { recording, read, expanded } = card;
  const shown = card.gateways ? ROWS : ROWS.filter((row) => row.id !== 'gateways');
  const base = { id: 'usedby', title: 'Used by', placement: 'main', priority: card.priority ?? 85 } as const;
  const all = (cell: Cell): DetailKvSection => ({ ...base, kind: 'kv', rows: shown.map(({ id, label }) => ({ id, label, cell, wide: true })) });
  if (recording.kind !== 'ready') return all(said(recording.kind === 'reading' ? 'Reading…' : 'Not read'));
  const { info } = recording;
  if (card.clearing) return all(said('Being cleared'));
  if (!card.followed) return all(said('Not recorded'));
  switch (read.kind) {
    case 'loading':
      return all(said('Reading…'));
    case 'starting':
      return all(said('Not read yet'));
    case 'failed':
      return { ...all(said('Not read')), action: { label: 'Retry', onSelect: card.retry } };
    case 'ready':
      break;
  }

  const { users, cut } = read.used;
  const rows = shown.map((row) => {
    const types: readonly string[] = row.types;
    // What is of no other row's kind is one of the others, whatever it is.
    const named = users.filter((user) => (row.id === 'others' ? user.type !== INGRESS_TYPE && user.type !== GATEWAY_TYPE : types.includes(user.type)));
    return { ...row, named, gap: gapOf(row, info, read.coverage, cut, read.absent === true) };
  });
  const whole = rows.every(({ gap }) => gap === undefined);
  const count = whole ? { count: rows.reduce((total, { named }) => total + named.length, 0) } : {};
  // A row is one line and cuts what does not fit it, which at a narrow width is its second name.
  const many = rows.some(({ named }) => named.length > 1);
  const action = many ? { action: { label: expanded ? 'Show fewer' : 'View all', onSelect: card.toggle } } : {};
  const where = (user: User) => (user.namespace === '' || user.namespace === card.namespace ? user.name : `${user.namespace}/${user.name}`);
  if (expanded && many) {
    const notes = rows.flatMap(({ id, label, named, gap }) =>
      gap === undefined ? [] : [{ id, title: { kind: 'text' as const, text: label }, detail: named.length === 0 ? UNKNOWN[gap] : 'More may exist' }],
    );
    const listed = rows.flatMap(({ named }) =>
      named.map((user) => ({ id: user.id, title: { kind: 'text' as const, text: where(user) }, detail: user.type === GATEWAY_TYPE ? 'Gateway' : kindNameOf(user.type), to: targetOf(user, card) })),
    );
    return { ...base, kind: 'list', ...count, rows: [...notes, ...listed], ...action };
  }

  return {
    ...base,
    kind: 'kv',
    ...count,
    ...action,
    rows: rows.map(({ id, label, named, gap }) => {
      if (named.length === 0) {
        return { id, label, cell: said(gap === undefined ? 'None' : UNKNOWN[gap]), wide: true };
      }

      // Every name goes to the cell, which counts those its line does not hold. What says that there may be more stands first, where the line cannot cut it.
      const items = named.map((user) => ({ text: id === 'others' ? `${kindNameOf(user.type)} ${where(user)}` : where(user), to: targetOf(user, card) }));
      return { id, label, cell: { kind: 'tags', items: gap === undefined ? items : [{ text: 'More may exist' }, ...items] } satisfies Cell, wide: true };
    }),
  };
}
