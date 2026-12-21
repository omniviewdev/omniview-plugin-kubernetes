import { describe, expect, it, vi } from 'vitest';

import type { OverviewCard, OverviewList } from '../kinds/detail/overview';

import type { EndpointCounts } from './read';
import { endpointsSection, selectedPodsSection } from './sections';
import { SHOWN_PODS, type SelectedPods } from './selectedPods';
import type { NetworkRead } from './useNetworkRead';

// What the sections about other objects say as the host and the backend answer: a state is a row of words and never a zero, a count is drawn only for an answer, and a list that is cut says how many more there are.

const words = { namespace: 'shop', subject: 'Service' };
const retry = vi.fn();
const ready = <T>(value: T): NetworkRead<T> => ({ kind: 'ready', value });
const pods = (over: Partial<Extract<SelectedPods, { state: 'ok' }>> = {}): SelectedPods => ({ state: 'ok', total: 2, ready: 1, truncated: false, incomplete: false, cut: false, read: 2, refreshFailed: false, items: [{ name: 'a', phase: 'Running', ready: true }, { name: 'b', phase: 'Running', ready: false }], ...over });
const list = (read: NetworkRead<SelectedPods | undefined>): OverviewList => selectedPodsSection('pods', 'Selected Pods', read, words, retry);
const texts = (section: OverviewList) => section.rows.map((row) => (row.title.kind === 'text' ? row.title.text : row.title.kind === 'ref' ? row.title.text : '?'));

describe('the Pods a selector finds', () => {
  it('are how many are ready, then a row for each, a link to the Pod with its phase, and whether it is ready, counted in the heading', () => {
    const section = list(ready(pods()));
    expect(section.count).toBe(2);
    expect(texts(section)).toEqual(['1 of 2 ready', 'a', 'b']);
    expect(section.rows.slice(1)).toEqual([
      { id: 'pod/a', title: { kind: 'ref', ref: { kind: 'Pod', name: 'a', namespace: 'shop' }, text: 'a' }, detail: 'Running', meta: { kind: 'text', text: 'Ready' } },
      { id: 'pod/b', title: { kind: 'ref', ref: { kind: 'Pod', name: 'b', namespace: 'shop' }, text: 'b' }, detail: 'Running', meta: { kind: 'text', text: 'Not ready' } },
    ]);
  });

  it('say a terminating Pod and a Pod that is not running by their phase, and one that reports no container status by its phase too', () => {
    const section = list(ready(pods({ ready: undefined, items: [{ name: 'a', phase: 'Terminating', ready: true }, { name: 'b', phase: 'Pending', ready: false }, { name: 'c', phase: 'Failed', ready: undefined }, { name: 'd', phase: '', ready: undefined }] })));
    expect(section.rows.map((row) => row.meta)).toEqual([{ kind: 'text', text: 'Terminating' }, { kind: 'text', text: 'Pending' }, { kind: 'text', text: 'Failed' }, { kind: 'text', text: 'Unknown' }]);
    expect(texts(section)).not.toContain('1 of 2 ready');
  });

  it('count all of them when the rows are the first of more, and say how many are not listed', () => {
    const section = list(ready(pods({ total: SHOWN_PODS + 20, ready: 3 })));
    expect(section.count).toBe(SHOWN_PODS + 20);
    expect(section.rows.find((row) => row.id === 'more')).toMatchObject({ title: { text: '68 more' } });
  });

  it('say when the rows are the first of what the host read and not of all of them', () => {
    const section = list(ready(pods({ total: 600, read: 249, ready: undefined, items: Array.from({ length: SHOWN_PODS }, (_, index) => ({ name: `p${String(index)}`, phase: 'Running', ready: true })) })));
    expect(section.count).toBe(600);
    expect(section.rows.find((row) => row.id === 'more')?.detail).toContain('read the first 249 Pods');
    expect(section.rows.find((row) => row.id === 'more')?.detail).toContain('not the first of all of them');
  });

  it('say the cap of a truncated answer that has no total of its own: the rows are the first of what the host read, and 50 are not claimed', () => {
    const items = Array.from({ length: SHOWN_PODS }, (_, index) => ({ name: `p${String(index)}`, phase: 'Running', ready: true }));
    const section = list(ready(pods({ total: 249, read: 249, truncated: true, incomplete: true, cut: true, ready: undefined, items })));
    const more = section.rows.find((row) => row.id === 'more');

    expect(more?.title).toMatchObject({ text: '199 more (at least)' });
    expect(more?.detail).toContain('read the first 249 Pods');
    expect(more?.detail).toContain('not the first of all of them');
  });

  it('say the cap of a short truncated answer too, in a row of its own: with 50 Pods or fewer and no total there is no "more" row to say it in', () => {
    const section = list(ready(pods({ total: 2, read: 2, truncated: true, incomplete: true, cut: true, ready: undefined })));

    expect(section.rows.find((row) => row.id === 'more')).toBeUndefined();
    const cap = section.rows.find((row) => row.id === 'cap');
    expect(cap?.title).toMatchObject({ text: 'The host stopped reading at 2 Pods' });
    expect(cap?.detail).toContain('first of what the host read');
    expect(section.count).toBeNull();
  });

  it('say how many rows are listed from the rows there are, whatever the limit of the delivery was', () => {
    const items = Array.from({ length: 20 }, (_, index) => ({ name: `p${String(index)}`, phase: 'Running', ready: true }));
    const section = list(ready(pods({ total: 30, read: 30, ready: undefined, items })));
    const more = section.rows.find((row) => row.id === 'more');

    expect(more?.detail).toBe('The first 20 are listed, in name order.');
    expect(more?.detail).not.toContain('50');
  });

  it('say a readiness summary only when it is known, and never over no Pod', () => {
    expect(texts(list(ready(pods({ ready: undefined }))))).not.toContain('1 of 2 ready');
    expect(texts(list(ready(pods({ total: 0, ready: 0, items: [] }))))).toEqual(['No Pod in shop matches']);
  });

  it('say the last answer, and offer Retry, when the host could not read it again', () => {
    const section = list(ready(pods({ refreshFailed: true })));
    expect(texts(section)).toContain("Couldn't read it again");
    section.action?.onSelect();
    expect(retry).toHaveBeenCalled();
    expect(texts(section)).toContain('a');
  });

  it('have no count when the host says its count is a lower bound: the number is of what it reached, not of the cluster', () => {
    const section = list(ready(pods({ total: 1000, ready: undefined, truncated: true, incomplete: true })));
    expect(section.count).toBeNull();
    expect(section.rows.find((row) => row.id === 'more')).toMatchObject({ title: { text: '998 more (at least)' } });
  });

  it('keep a Pod\'s key apart from the keys of the rows the list makes itself: a Pod named like one never shares its key', () => {
    const names = ['refresh', 'incomplete', 'cap', 'more', 'ready', 'empty', 'none', 'loading', 'snapshot'];
    const items = names.map((name) => ({ name, phase: 'Running', ready: true }));
    const section = list(ready(pods({ total: 400, read: 249, cut: true, incomplete: true, truncated: true, refreshFailed: true, ready: undefined, items })));

    const ids = section.rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('pod/'))).toHaveLength(names.length);
    expect(ids).toEqual(expect.arrayContaining(['refresh', 'incomplete', 'cap', 'more']));
  });

  it('say nothing about live following: the page is a snapshot and offers its Refresh', () => {
    expect(list(ready(pods())).rows.map((row) => row.id)).not.toContain('snapshot');
  });

  it('are the words for a selector that finds none, with a count of zero that the answer made', () => {
    const section = list(ready(pods({ total: 0, ready: 0, items: [] })));
    expect(section.count).toBe(0);
    expect(texts(section)).toEqual(['No Pod in shop matches']);
  });

  it('are no zero when the host says that none was found but that it did not look at everything: the list says so in a row of its own, and draws no ready summary', () => {
    const section = list(ready(pods({ total: 0, ready: undefined, items: [], incomplete: true, read: 0 })));
    expect(section.count).toBeNull();
    expect(texts(section)).toEqual(['Not every Pod could be read']);
  });

  it('keeps an incomplete answer visible beside the Pods it has, and counts no one of the warnings as a Pod', () => {
    const section = list(ready(pods({ incomplete: true, ready: undefined })));
    expect(texts(section)).toContain('Not every Pod could be read');
    expect(section.count).toBeNull();
  });

  it('say that the object has no selector', () => {
    const section = list(ready(undefined));
    expect(texts(section)).toEqual(['No selector']);
    expect(section.count).toBeNull();
  });

  it('say that a read is on its way, and draw no count', () => {
    const section = list({ kind: 'loading' });
    expect(texts(section)).toEqual(['Reading Pods']);
    expect(section.count).toBeNull();
  });

  it('say what the credential may not list as that and never as none, with no Retry (asking again would be refused again)', () => {
    const section = list(ready({ state: 'forbidden' }));
    expect(texts(section)).toEqual(["Can't tell which Pods"]);
    expect(section.rows[0]?.detail).toContain('may not list Pods in shop');
    expect(section.count).toBeNull();
    expect(section.action).toBeUndefined();
  });

  it('offer Retry for a read that failed', () => {
    const section = list({ kind: 'failed' });
    expect(texts(section)).toEqual(["Couldn't read which Pods"]);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('the endpoints of a Service', () => {
  const counts = (over: Partial<Extract<EndpointCounts, { state: 'ok' }>> = {}): EndpointCounts => ({ state: 'ok', total: 3, ready: 3, notReady: 0, terminating: 0, slices: 1, truncated: false, ...over });
  const rows = (section: OverviewCard | OverviewList) => (section.kind === 'card' ? section.rows.map((row) => [row.label, row.value.kind === 'text' ? row.value.text : '?']) : []);

  it('are ready out of all, with the not ready and the terminating only when there are some', () => {
    expect(rows(endpointsSection(ready(counts()), words, retry))).toEqual([['Ready', '3 of 3'], ['EndpointSlices', '1 slice']]);
    expect(rows(endpointsSection(ready(counts({ ready: 1, notReady: 1, terminating: 1, slices: 2 })), words, retry))).toEqual([['Ready', '1 of 3'], ['Not ready', '1'], ['Terminating', '1'], ['EndpointSlices', '2 slices']]);
  });

  it('say that the count is a lower bound when the read was cut', () => {
    expect(rows(endpointsSection(ready(counts({ total: 1000, ready: 1000, truncated: true })), words, retry))[0]).toEqual(['Ready', '1,000 of 1,000+']);
  });

  it('say none, and why, when there is no endpoint: no slice names the Service, or the slices are empty', () => {
    const empty = counts({ total: 0, ready: 0, slices: 0 });
    const noSlice = endpointsSection(ready(empty), words, retry);
    expect(rows(noSlice)).toEqual([['Endpoints', 'None']]);
    expect(noSlice.kind === 'card' && noSlice.rows[0]?.value).toMatchObject({ tip: 'No EndpointSlice names this Service.' });
    const noEndpoint = endpointsSection(ready(counts({ total: 0, ready: 0 })), words, retry);
    expect(noEndpoint.kind === 'card' && noEndpoint.rows[0]?.value).toMatchObject({ tip: 'Its EndpointSlices list no endpoint.' });
  });

  it('say that a read is on its way, that the credential may not list EndpointSlices, and that a read failed, never as a count', () => {
    expect(rows(endpointsSection({ kind: 'loading' }, words, retry))).toEqual([['Endpoints', 'Reading\u2026']]);
    const forbidden = endpointsSection(ready({ state: 'forbidden' }), words, retry);
    expect(forbidden).toMatchObject({ kind: 'list', count: null, rows: [{ title: { text: "Can't tell its endpoints" }, detail: 'This connection may not list EndpointSlices in shop.' }] });
    const failed = endpointsSection({ kind: 'failed' }, words, retry);
    expect(failed).toMatchObject({ kind: 'list', rows: [{ title: { text: "Couldn't read its endpoints" }, detail: 'The cluster did not answer. Press Retry.' }], action: { label: 'Retry' } });
  });

  it('offers the page\'s Refresh only where the card reads again on it: Selected Pods do, Endpoints are not subscribed to it', () => {
    const pods = list({ kind: 'failed' });
    expect(pods.rows[0]).toMatchObject({ detail: 'The cluster did not answer. Press Retry, or Refresh the page.' });
    expect(JSON.stringify(endpointsSection({ kind: 'failed' }, words, retry))).not.toContain('Refresh');
  });
});
