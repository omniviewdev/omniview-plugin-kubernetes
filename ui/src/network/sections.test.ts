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
const pods = (over: Partial<Extract<SelectedPods, { state: 'ok' }>> = {}): SelectedPods => ({ state: 'ok', total: 2, ready: 1, truncated: false, followed: true, items: [{ name: 'a', phase: 'Running', ready: true }, { name: 'b', phase: 'Running', ready: false }], ...over });
const list = (read: NetworkRead<SelectedPods | undefined>): OverviewList => selectedPodsSection('pods', 'Selected Pods', read, words, retry);
const texts = (section: OverviewList) => section.rows.map((row) => (row.title.kind === 'text' ? row.title.text : row.title.kind === 'ref' ? row.title.text : '?'));

describe('the Pods a selector finds', () => {
  it('are how many are ready, then a row for each, a link to the Pod with its phase, and whether it is ready, counted in the heading', () => {
    const section = list(ready(pods()));
    expect(section.count).toBe(2);
    expect(texts(section)).toEqual(['1 of 2 ready', 'a', 'b']);
    expect(section.rows.slice(1)).toEqual([
      { id: 'a', title: { kind: 'ref', ref: { kind: 'Pod', name: 'a', namespace: 'shop' }, text: 'a' }, detail: 'Running', meta: { kind: 'text', text: 'Ready' } },
      { id: 'b', title: { kind: 'ref', ref: { kind: 'Pod', name: 'b', namespace: 'shop' }, text: 'b' }, detail: 'Running', meta: { kind: 'text', text: 'Not ready' } },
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

  it('have no count when the host says its count is a lower bound: the number is of what it reached, not of the cluster', () => {
    const section = list(ready(pods({ total: 1000, ready: undefined, truncated: true })));
    expect(section.count).toBeNull();
    expect(section.rows.find((row) => row.id === 'more')).toMatchObject({ title: { text: '998 more (at least)' } });
  });

  it('say that the answer is a snapshot when the host does not keep it current', () => {
    const section = list(ready(pods({ followed: false })));
    expect(texts(section).at(-1)).toBe('Not kept current');
    expect(texts(list(ready(pods())))).not.toContain('Not kept current');
  });

  it('are the words for a selector that finds none, with a count of zero that the answer made', () => {
    const section = list(ready(pods({ total: 0, ready: 0, items: [] })));
    expect(section.count).toBe(0);
    expect(texts(section)).toEqual(['No Pod in shop matches']);
  });

  it('are no zero when the host says that none was found but that it did not look at everything', () => {
    const section = list(ready(pods({ total: 0, ready: undefined, items: [], truncated: true })));
    expect(section.count).toBeNull();
    expect(texts(section)).not.toContain('No Pod in shop matches');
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
    expect(failed).toMatchObject({ kind: 'list', rows: [{ title: { text: "Couldn't read its endpoints" } }], action: { label: 'Retry' } });
  });
});
