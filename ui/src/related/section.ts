import type { LinkTarget } from '@omniviewdev/kit';
import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import { notesFirst, viewAll, type ObjectRef } from '../kinds/detail/overview';

import { POD_USERS } from './plan';
import type { User } from './usedBy';
import type { UsedByRead } from './useUsedBy';

// The "Used by" card of the Overview: what uses the object, one row for each thing, counted in its heading and kept as the host's history keeps it. It says what it cannot say in its own words and never as a zero: a read that has not answered, one that
// failed, kinds the host does not read and an answer with a part that was not observed are each a row that says so, and the heading's count is there only when the answer is whole. A Pod is never listed beside the Deployment that makes it: the Pods
// of a Deployment are its row's number. Pure: the page's hook gives it what it read and what the host says it records, and draws what it returns.

/** The mock's place and order for it: the aside, after the labels and the annotations (K59). */
const PLACEMENT = { placement: 'aside', priority: 85 } as const;

/** How many rows show before the heading's "View all". */
export const SHOWN = 8;

/** The kinds that make Pods, as their type tokens: one of them with none running says so. */
const WORKLOADS: Readonly<Record<string, true>> = {
  'k8s:apps/deployments': true,
  'k8s:apps/statefulsets': true,
  'k8s:apps/daemonsets': true,
  'k8s:apps/replicasets': true,
  'k8s:batch/jobs': true,
  'k8s:batch/cronjobs': true,
};

export type UsedByCard = {
  readonly read: UsedByRead;
  /** What the object is called in the card's sentences (`this ConfigMap`, `claim shop/data`) and where its users are (`shop`, `this cluster`). */
  readonly subject: string;
  readonly scope: string;
  /** A user of an object that lives in no namespace is named with its own. */
  readonly qualified: boolean;
  /** The host follows Pods in this connection. Without it nothing that uses the object is known. */
  readonly usersFollowed: boolean;
  /** The host is clearing the history of the connection: nothing is read from it until it has finished. */
  readonly clearing: boolean;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly retry: () => void;
  /** The name of a kind from its type token (`Deployment`). */
  readonly kindName: (type: string) => string;
  /** Where a reference to another object goes, or nothing when the plugin has no page for its kind. */
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
};

type Row = DetailListSection['rows'][number];

const say = (id: string, title: string, detail: string): Row => ({ id, title: { kind: 'text', text: title }, detail });

const pods = (count: number): string => `${count.toLocaleString('en-US')} ${count === 1 ? 'Pod' : 'Pods'}`;

function rowOf(user: User, { kindName, resolve, qualified }: Pick<UsedByCard, 'kindName' | 'resolve' | 'qualified'>): Row {
  const kind = kindName(user.type);
  const target = resolve({ kind, name: user.name, ...(user.namespace === '' ? {} : { namespace: user.namespace }) });
  // How it uses the object, in its plugin's words (`mounts · reads variables from`), and that a workload that says so in its template has no Pod running.
  const said = [...user.uses, ...(user.pods === 0 && user.own && Object.hasOwn(WORKLOADS, user.type) ? ['no Pods running'] : [])].join(' · ');
  const row = {
    id: user.id,
    title: { kind: 'text', text: qualified && user.namespace !== '' ? `${kind} ${user.namespace}/${user.name}` : `${kind} ${user.name}` },
    ...(said === '' ? {} : { detail: `${said.charAt(0).toUpperCase()}${said.slice(1)}` }),
    ...(user.pods === 0 ? {} : { meta: { kind: 'text', text: pods(user.pods) } }),
  } satisfies Row;
  return target === undefined ? row : { ...row, to: target };
}

/** The card for what the page holds. It is always a card: the page that offers it has the history and the host follows the object's kind. */
export function usedBySection(card: UsedByCard): DetailListSection {
  const { read, subject, scope, expanded } = card;
  const words = POD_USERS;
  const base = { id: 'usedby', kind: 'list', title: 'Used by', ...PLACEMENT } as const;
  if (card.clearing) {
    return { ...base, rows: [say('clearing', 'The history is being cleared', 'What uses this comes back when it has finished.')] };
  }

  if (!card.usersFollowed) {
    return { ...base, rows: [say('cannot', `Can't tell what uses ${subject}`, `${words.many} in ${scope} are not being read in this connection (it may not be allowed to list them), so a ${words.one} that uses it would not show here.`)] };
  }

  switch (read.kind) {
    case 'loading':
      return { ...base, rows: [say('loading', 'Reading what uses this', `Looking at the ${words.looks} in ${scope}.`)] };
    case 'starting':
      return { ...base, rows: [say('starting', 'Not read yet', 'The history is about to read these resources.')] };
    case 'failed':
      return { ...base, rows: [say('failed', "Couldn't read what uses this", 'Asking again may help.')], action: { label: 'Retry', onSelect: card.retry } };
    case 'ready':
      break;
  }

  const { users, unobserved, cut } = read.used;
  const whole = !unobserved && !cut;
  if (users.length === 0) {
    return whole
      ? { ...base, count: 0, rows: [say('none', `Not used by any ${words.one} in ${scope}`, `No ${words.either} in ${scope} refers to ${subject}.`)] }
      : { ...base, rows: [say('incomplete', 'Nothing found so far', unobserved ? `Part of ${scope} was not observed, so something may use ${subject}.` : 'The answer was cut, so something may use this.')] };
  }

  const shown = expanded ? users : users.slice(0, SHOWN);
  const notes = whole ? [] : [say('incomplete', unobserved ? 'More may use this' : 'More use this', unobserved ? `Part of ${scope} was not observed, so this list may be incomplete.` : 'The answer was cut at the history\u2019s bound.')];
  const rows = notesFirst(notes, shown.map((user) => rowOf(user, card)), whole);

  const action = users.length > SHOWN ? { label: expanded ? 'Show fewer' : viewAll(users.length, notes.length, true), onSelect: card.toggle } : undefined;
  return { ...base, ...(whole ? { count: users.length } : {}), rows, ...(action === undefined ? {} : { action }) };
}
