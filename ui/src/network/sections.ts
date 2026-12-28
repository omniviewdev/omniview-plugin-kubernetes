import type { Cell } from '@omniviewdev/kit';
import type { DetailKvRow, DetailKvSection, DetailListRow, DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../kinds/definition';
import { refCell } from '../kinds/display';

import type { EndpointCounts } from './read';
import type { SelectedPods } from './selectedPods';
import type { NetworkRead } from './useNetworkRead';

// The sections of the Overview of a Service and of a NetworkPolicy that are about other objects, as plain data: the Pods the object's selector finds (the graph's answer, `selectedPods.ts`), and the readiness of a Service's endpoints (the backend's, `read.ts`). Pure: the
// hooks give them what was answered and draw what they return. Each says what it cannot say in words and never as a zero: a read on its way, one that failed, and a part the credential may not list are each a row that says so, and a count is drawn only for an answer.

/** The words of the objects a section is about, for the rows that say what could not be read. */
export type NetworkWords = {
  /** The namespace the Pods and slices are listed in. */
  readonly namespace: string;
  /** What the section's subject is, as a person says it (`Service`, `policy`). */
  readonly subject: string;
};

const say = (id: string, title: string, detail: string): DetailListRow => ({ id, title: { kind: 'text', text: title }, detail });
const plural = (count: number, word: string): string => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
const text = (text: string): Cell => ({ kind: 'text', text });

const PLACE = { main: { placement: 'main', priority: 24 }, pods: { placement: 'main', priority: 28 } } as const;

/** What a part that is not an answer says: the credential may not list the objects, or the read failed. */
const refusal = (state: 'forbidden' | 'failed', cannotTell: string, listed: string, { namespace }: NetworkWords, again: string): { readonly title: string; readonly detail: string } =>
  state === 'forbidden'
    ? { title: `Can't tell ${cannotTell}`, detail: `This connection may not list ${listed} in ${namespace}.` }
    : { title: `Couldn't read ${cannotTell}`, detail: again }; // why is the page's to say: it is the one that knows the connection

const podWord = ({ phase, ready }: { readonly phase: string; readonly ready: boolean | undefined }): string => (phase === 'Terminating' ? 'Terminating' : ready === true ? 'Ready' : ready === false && phase === 'Running' ? 'Not ready' : phase === '' ? 'Unknown' : phase);

/**
 * The list of the Pods a selector finds: one row for each (a link to the Pod, its phase, and whether it is ready), counted in the heading with the number the host counted, which may be over the rows it lists. The title is the person's word for the relation
 * (`Selected Pods`). A count the host says is a lower bound is no count in the heading, and an answer the host does not keep current says so in a row of its own.
 */
export function selectedPodsSection(id: string, title: string, read: NetworkRead<SelectedPods | undefined>, words: NetworkWords, retry: () => void, resolve?: Resolve): DetailListSection {
  const base = { kind: 'list', id, title, ...PLACE.pods } as const;
  if (read.kind === 'loading') {
    return { ...base, rows: [say('loading', 'Reading Pods', `Looking at the Pods in ${words.namespace}.`)] };
  }

  const pods = read.kind === 'failed' ? ({ state: 'failed' } as const) : read.value;
  if (pods === undefined) {
    return { ...base, rows: [say('none', 'No selector', `This ${words.subject} selects no Pod.`)] };
  }

  if (pods.state !== 'ok') {
    const { title: said, detail } = refusal(pods.state, 'which Pods', 'Pods', words, 'Press Retry, or Refresh the page.');
    return { ...base, rows: [say(pods.state, said, detail)], ...(pods.state === 'failed' ? { action: { label: 'Retry', onSelect: retry } } : {}) };
  }

  // What is not whole about the answer is a row of its own, visible whatever else the list says, and never a Pod.
  const notes = [
    ...(pods.cut ? [say('cap', `The host stopped reading at ${pods.read.toLocaleString('en-US')} Pods`, 'There may be more Pods than are listed: the list is the first of what the host read, in name order, and not the first of all of them.')] : []),
    ...(pods.incomplete ? [say('incomplete', 'Not every Pod could be read', `The host's answer may not hold every Pod in ${words.namespace}: what is said here is of what it read.`)] : []),
    ...(pods.refreshFailed ? [say('refresh', "Couldn't read it again", 'This is the last answer the host gave. Asking again may help.')] : []),
  ];
  const action = pods.refreshFailed ? { action: { label: 'Retry', onSelect: retry } } : {};
  if (pods.total === 0) {
    // None found is said only of an answer that read everything: an incomplete one that found none says what it could not read, and no zero.
    return pods.incomplete
      ? { ...base, rows: notes, ...action }
      : { ...base, count: 0, rows: [say('empty', `No Pod in ${words.namespace} matches`, `The selector finds no Pod.`), ...notes], ...action };
  }

  const rows: DetailListRow[] = pods.items.map((pod) => ({
    // A Pod's key lives in its own namespace: a Pod may be named like one of the rows the list makes itself (`refresh`, `more`, `cap`), and a duplicate key could leave a withdrawn row mounted.
    id: `pod/${pod.name}`,
    title: refCell({ kind: 'Pod', name: pod.name, namespace: words.namespace }, pod.name, 'No Pod', resolve),
    ...(pod.phase === '' ? {} : { detail: pod.phase }),
    meta: text(podWord(pod)),
  }));
  if (pods.total > pods.items.length) {
    // The host's own word that it cut the walk, or a total over what it read, says the rows are the first of what it read; and how many are listed is how many there are, whatever the limit of the delivery was.
    const capped = pods.cut || pods.read < pods.total;
    rows.push(say(
      'more',
      `${(pods.total - pods.items.length).toLocaleString('en-US')} more${pods.truncated ? ' (at least)' : ''}`,
      capped
        ? `The host read the first ${pods.read.toLocaleString('en-US')} Pods and lists the first ${pods.items.length.toLocaleString('en-US')} of those, in name order: they are not the first of all of them.`
        : `The first ${pods.items.length.toLocaleString('en-US')} are listed, in name order.`,
    ));
  }

  // A summary of readiness is said only when every Pod's readiness is known (`ready` is undefined otherwise), and never over a total that is no count.
  const summary = pods.ready === undefined ? [] : [say('ready', `${pods.ready.toLocaleString('en-US')} of ${pods.total.toLocaleString('en-US')} ready`, 'The Pods whose Ready condition is true take traffic.')];
  return { ...base, ...(pods.incomplete ? {} : { count: pods.total }), rows: [...summary, ...rows, ...notes], ...action };
}

const fact = (id: string, label: string, value: string, tip?: string): DetailKvRow => ({ id, label, cell: { kind: 'text', text: value, ...(tip === undefined ? {} : { tip }) } });

/** The card of a Service's endpoints: how many are ready, not ready and terminating, and how many slices say so. */
export function endpointsSection(read: NetworkRead<EndpointCounts>, words: NetworkWords, retry: () => void): DetailKvSection | DetailListSection {
  if (read.kind === 'loading') {
    return { kind: 'kv', id: 'endpoints', title: 'Endpoints', ...PLACE.main, rows: [fact('state', 'Endpoints', 'Reading\u2026')] };
  }

  const counts = read.kind === 'failed' ? ({ state: 'failed' } as const) : read.value;
  if (counts.state !== 'ok') {
    const { title, detail } = refusal(counts.state, 'its endpoints', 'EndpointSlices', words, 'Press Retry.');
    return { kind: 'list', id: 'endpoints', title: 'Endpoints', ...PLACE.main, rows: [say(counts.state, title, detail)], ...(counts.state === 'failed' ? { action: { label: 'Retry', onSelect: retry } } : {}) };
  }

  const { total, ready, notReady, terminating, slices, truncated } = counts;
  if (total === 0) {
    return { kind: 'kv', id: 'endpoints', title: 'Endpoints', ...PLACE.main, rows: [fact('none', 'Endpoints', 'None', slices === 0 ? 'No EndpointSlice names this Service.' : 'Its EndpointSlices list no endpoint.')] };
  }

  const more = truncated ? '+' : '';
  return {
    kind: 'kv',
    id: 'endpoints',
    title: 'Endpoints',
    ...PLACE.main,
    columns: 2,
    rows: [
      fact('ready', 'Ready', `${ready.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}${more}`, ready === total ? 'Every endpoint takes traffic.' : 'Endpoints that take traffic.'),
      ...(notReady === 0 ? [] : [fact('notReady', 'Not ready', notReady.toLocaleString('en-US'), 'The endpoint exists, and its Pod does not pass its readiness check, so no traffic is sent to it.')]),
      ...(terminating === 0 ? [] : [fact('terminating', 'Terminating', terminating.toLocaleString('en-US'), 'The Pod is being deleted: it is no longer sent new traffic.')]),
      fact('slices', 'EndpointSlices', plural(slices, 'slice')),
    ],
  };
}
