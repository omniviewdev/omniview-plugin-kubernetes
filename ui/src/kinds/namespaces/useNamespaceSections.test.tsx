import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KindsSaid } from '../../attention/kinds';
import { checked, finding, findingsHost, mutedOn, ofObject, unchecked } from '../../attention/testing';
import { valueText } from '../detail/testing';
import { hostRecord } from '../testing';

import { useNamespaceSections } from './useNamespaceSections';

// What needs attention on a Namespace's page: the findings of the plugin's checks in that namespace, as the Overview says them.

vi.mock('./useNamespaceSummary', () => ({ useNamespaceSummary: () => ({ read: { kind: 'loading' }, retry: () => undefined }), namespaceReadAt: () => undefined }));

const lists = vi.hoisted(() => ({ said: undefined as unknown }));
const NOTHING_FAILS: KindsSaid = { failing: [], unreadable: [], reading: false };
vi.mock('./useNamespaceFailing', () => ({ useNamespaceFailing: () => lists.said }));

beforeEach(() => { lists.said = NOTHING_FAILS; });
afterEach(cleanup);

const SHOP = hostRecord({ metadata: { name: 'shop' }, status: { phase: 'Active' } }, 'shop', 'k8s:/namespaces');
const NAME = SHOP.record.reference.address.id;

function mount(findings: ReturnType<typeof findingsHost>['host'] | undefined) {
  return renderHook(() => useNamespaceSections({ graph: undefined, findings, pluginID: 'kubernetes', shown: SHOP, record: SHOP, target: undefined }));
}

const attention = (sections: readonly unknown[]) => (sections as readonly DetailListSection[]).find((section) => section.id === 'attention');
const lines = (section: DetailListSection | undefined) => section?.rows.filter((row) => !row.id.startsWith('blank-')).map((row) => [valueText(row.title as never), row.detail?.trim()]);

describe('Needs attention on a Namespace page', () => {
  it('asks what the checks found in this namespace, and lists it with no namespace on the rows', () => {
    const host = findingsHost(() => checked({ findings: [finding('api', { members: 3 })] }));
    const { result } = mount(host.host);

    expect(host.asked).toEqual([{ connection: SHOP.route.connection, scope: { dimension: 'namespace', values: [NAME] } }]);
    expect(lines(attention(result.current.sections))).toEqual([['A container keeps stopping', 'api \u00b7 3 Pods']]);
    expect(attention(result.current.sections)?.count).toBe(1);
  });

  // The Namespace itself is in no namespace, so the read of what is in it leaves it out.
  it('lists first what was found on the Namespace itself, and leaves its notes out', () => {
    const own = ofObject([['It is still being deleted: content remains.'], ['Only a note.', 'info']]);
    const { result } = mount(findingsHost(() => checked({ findings: [finding('api')] }), own).host);

    expect(lines(attention(result.current.sections))).toEqual([['It is still being deleted: content remains.', NAME], ['A container keeps stopping', 'api']]);
    expect(attention(result.current.sections)?.count).toBe(2);
  });

  it('never says there are no findings of a Namespace that itself was not judged', () => {
    const { result } = mount(findingsHost(() => checked(), { state: 'ready', checked: false, why: 'not-yet', findings: [] }).host);

    expect(lines(attention(result.current.sections))).toEqual([['Namespaces still being checked', 'Results are not in yet']]);
  });

  // No check looks at a StatefulSet that never got a Pod: the list of StatefulSets says it fails, so the card names it and does not say that there are no findings, also beside other findings.
  it('lists an object that its list says fails and that no finding speaks of', () => {
    lists.said = { ...NOTHING_FAILS, failing: [{ type: 'k8s:apps/statefulsets', noun: 'StatefulSet', name: 'ledger', namespace: NAME, word: 'Unavailable', role: 'error' }] } satisfies KindsSaid;
    const alone = mount(findingsHost().host);
    const beside = mount(findingsHost(() => checked({ findings: [finding('api', { severity: 'warning' })] })).host);

    expect(lines(attention(alone.result.current.sections))).toEqual([['Unavailable', 'ledger \u00b7 StatefulSet']]);
    expect(lines(attention(beside.result.current.sections))).toEqual([['Unavailable', 'ledger \u00b7 StatefulSet'], ['A container keeps stopping', 'api']]);
    expect(attention(beside.result.current.sections)?.count).toBe(2);
  });

  it('counts a workload as spoken of through a muted Pod that does not fail just now', () => {
    lists.said = {
      ...NOTHING_FAILS,
      failing: [{ type: 'k8s:apps/statefulsets', noun: 'StatefulSet', name: 'redis', namespace: NAME, word: 'Unavailable', role: 'error' }],
      pods: [{ name: 'redis-0', namespace: NAME, controller: { kind: 'StatefulSet', name: 'redis' }, ready: { ready: 0, total: 1 } }],
    } satisfies KindsSaid;
    const { result } = mount(findingsHost(() => checked({ mutedTargets: [mutedOn('redis-0', 'k8s:/pods', [{ dimension: 'namespace', value: NAME }])] })).host);

    expect(lines(attention(result.current.sections))).toEqual([['1 muted finding', 'Snoozed or suppressed']]);
  });

  it('does not say there are no findings while the lists are still being read', () => {
    lists.said = { ...NOTHING_FAILS, reading: true } satisfies KindsSaid;
    const { result } = mount(findingsHost().host);

    expect(lines(attention(result.current.sections))).toEqual([['Looking for problems', '']]);
  });

  it('says that checks are off, and never that nothing is wrong', () => {
    const { result } = mount(findingsHost(() => unchecked('off')).host);

    expect(lines(attention(result.current.sections))).toEqual([['Not checked', 'Checks are off']]);
  });

  it('says Not checked on a host that cannot answer', () => {
    const { result } = mount(undefined);

    expect(lines(attention(result.current.sections))).toEqual([['Not checked', 'This Omniview does not show findings']]);
    expect(attention(result.current.sections)?.count).toBeUndefined();
  });

  it('is there from the first frame and keeps its height as the answer comes and changes', () => {
    const host = findingsHost(() => ({ state: 'loading' }));
    const { result } = mount(host.host);
    const heights = [attention(result.current.sections)?.rows.length];
    for (const answer of [checked(), checked({ findings: [finding('a'), finding('b')] }), unchecked('off')]) {
      act(() => { host.set(() => answer); });
      heights.push(attention(result.current.sections)?.rows.length);
    }

    expect(heights).toEqual([4, 4, 4, 4]);
  });
});
