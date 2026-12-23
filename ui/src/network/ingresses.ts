import type { DetailListRow, DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { PageGraph } from '../history/pageGraph';
import { followedOf } from '../history/recording';
import { useNamed } from '../history/useNamed';
import { useRecording } from '../history/useRecording';
import type { Resolve } from '../kinds/definition';
import { notesFirst } from '../kinds/detail/overview';
import { refCell } from '../kinds/display';
import { USES, type User } from '../related/usedBy';
import { useUsedBy, type UsedByRead } from '../related/useUsedBy';

// The Ingresses that route to a Service, from the host's history of the connection (an edge the plugin declares from each backend an Ingress names, `routes to`). The plugin reads the neighbourhood of the Service upwards along `uses`, one step, and lists what is
// there; it reads no list of Ingresses and derives nothing from one. Where the window has no history, or the host does not follow Ingresses, the section is a row that says what it cannot tell, or is not drawn at all when there is no history to tell it with. Pure
// sections, and the hook that reads and follows.
//
// WHY A CARD, WHEN THE HOST DRAWS A RELATIONSHIPS SECTION. The section reads the neighbourhood both ways in one walk that keeps 250 nodes, nearest first and, at the same distance, what the Service reaches before what reaches it. A Service that selects about that
// many Pods can lose every Ingress there. This read goes up only, so its 250 nodes are the Ingresses. The card goes when the host's walk reserves room for incoming edges.

/** The type of an Ingress in the connection's catalog. */
export const INGRESS_TYPE = 'k8s:networking.k8s.io/ingresses';

/** What is read: the Ingresses that point at the object, one step up. A constant, so that the read is made once for the object and not for each render. */
const POINTING: readonly string[] = [USES];

export type IngressWords = {
  readonly title: string;
  /** Said when the answer is whole and no Ingress is in it, and the line under it. */
  readonly none: string;
  readonly noneDetail: string;
  /** What the object is called in the row of an Ingress that uses it: `this Service`. */
  readonly relation: string;
  /** Where the Ingresses are looked for, for the rows that say what could not be read: `in shop`. */
  readonly where: string;
};

export type IngressesState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'cannot' }
  | { readonly kind: 'clearing' }
  | { readonly kind: 'read'; readonly read: UsedByRead };

const say = (id: string, title: string, detail: string): DetailListRow => ({ id, title: { kind: 'text', text: title }, detail });

const sentence = (ways: readonly string[]): string | undefined => {
  const said = ways.join(' \u00b7 ');
  return said === '' ? undefined : `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
};

function rowOf(user: User, words: IngressWords, resolve: Resolve | undefined): DetailListRow {
  // What the Ingress does with the object, in its plugin's words (`Routes to this Service`).
  const ways = sentence(user.uses);
  return {
    id: user.id,
    title: refCell({ kind: 'Ingress', name: user.name, ...(user.namespace === '' ? {} : { namespace: user.namespace }) }, user.name, 'No Ingress', resolve),
    ...(ways === undefined ? {} : { detail: `${ways} ${words.relation}` }),
  };
}

/** The list of the Ingresses, or nothing when the page has no history to draw it from. */
export function ingressesSection(state: IngressesState, words: IngressWords, retry: () => void, resolve?: Resolve): DetailListSection | undefined {
  if (state.kind === 'absent') {
    return undefined;
  }

  const base = { kind: 'list', id: 'ingresses', title: words.title, placement: 'main', priority: 30 } as const;
  if (state.kind === 'cannot') {
    return { ...base, rows: [say('cannot', "Can't tell which Ingresses", `Ingresses ${words.where} are not being read in this connection (it may not be allowed to list them), so one that uses this would not show here.`)] };
  }

  if (state.kind === 'clearing') {
    return { ...base, rows: [say('clearing', 'The history is being cleared', 'The Ingresses come back when it has finished.')] };
  }

  const { read } = state;
  switch (read.kind) {
    case 'loading':
      return { ...base, rows: [say('loading', 'Reading Ingresses', 'Looking at what the history knows.')] };
    case 'starting':
      return { ...base, rows: [say('starting', 'Not read yet', 'The history is about to read these resources.')] };
    case 'failed':
      return { ...base, rows: [say('failed', "Couldn't read which Ingresses", 'Asking again may help.')], action: { label: 'Retry', onSelect: retry } };
    case 'ready':
      break;
  }

  const { users, unobserved, cut } = read.used;
  const whole = !unobserved && !cut;
  if (users.length === 0) {
    return whole
      ? { ...base, count: 0, rows: [say('none', words.none, words.noneDetail)] }
      : { ...base, rows: [say('incomplete', 'Nothing found so far', unobserved ? `Part of the connection was not observed, so an Ingress may use this.` : 'The answer was cut, so an Ingress may use this.')] };
  }

  const notes = whole ? [] : [say('incomplete', unobserved ? 'More may use this' : 'More use this', unobserved ? 'Part of the connection was not observed, so this list may be incomplete.' : 'The answer was cut at the history\u2019s bound.')];
  const rows = notesFirst(notes, users.map((user) => rowOf(user, words, resolve)), whole);
  return { ...base, ...(whole ? { count: users.length } : {}), rows };
}

/**
 * What the history says of the Ingresses that use the object, and follows it (`useUsedBy`): read when the page holds the object and again when the host says the history changed, never by a timer. The same hooks run on every render. With no history of
 * the connection the state is `absent` and no Ingress is read.
 */
export function useIngresses(graph: PageGraph | undefined, renewed: ResourceReference | undefined): { readonly state: IngressesState; readonly retry: () => void } {
  const recording = useRecording(graph);
  const reference = useNamed(renewed);
  const ready = recording.kind === 'ready';
  // A connection the host records nothing of has no history to tell the card with: it is not drawn. One whose history is there and cannot be read says that it cannot tell.
  const recorded = ready && (recording.info.recording !== undefined || recording.info.reason === 'file');
  const followed = ready ? followedOf(recording.info, INGRESS_TYPE) : undefined;
  const clearing = followed?.state === 'clearing';
  const { read, retry } = useUsedBy({ graph, reference, enabled: followed !== undefined && !clearing, relationships: POINTING, up: 1 });
  const state = useMemo<IngressesState>(() => {
    if (!recorded || reference === undefined) {
      return { kind: 'absent' };
    }

    return followed === undefined ? { kind: 'cannot' } : clearing ? { kind: 'clearing' } : { kind: 'read', read };
  }, [recorded, reference, followed, clearing, read]);
  return { state, retry };
}
