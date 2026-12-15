import type { LinkTarget } from '@omniviewdev/kit';
import { describe, expect, it, vi } from 'vitest';

import type { ObjectRef } from '../kinds/detail/overview';

import { POD_USERS, STORAGE_USERS } from './plan';
import { SHOWN, usedBySection, type UsedByCard } from './section';
import type { User } from './usedBy';
import type { UsedByRead } from './useUsedBy';

// The Used by card says what it knows, and in its own words what it cannot say: a count only for an answer that is whole, never a zero for a read that has not answered, a "can't tell" for Pods the host does not read, and the Pods of a
// Deployment as its row's number and not as rows of their own.

const target: LinkTarget = { page: 'deployment', params: { namespace: 'shop', name: 'api' } };

const user = (over: Partial<User> & { readonly name: string }): User => ({ id: `id-${over.name}`, type: 'k8s:apps/deployments', namespace: 'shop', pods: 0, own: false, uses: [], ...over });
const ready = (users: readonly User[], over: { readonly unobserved?: boolean; readonly cut?: boolean } = {}): UsedByRead => ({ kind: 'ready', used: { users, unobserved: false, cut: false, ...over } });

const kindName = (type: string): string => ({ 'k8s:apps/deployments': 'Deployment', 'k8s:/pods': 'Pod', 'k8s:apps/statefulsets': 'StatefulSet' })[type] ?? type;

function card(read: UsedByRead, over: Partial<UsedByCard> = {}): UsedByCard {
  return {
    read,
    subject: 'this ConfigMap',
    scope: 'shop',
    users: POD_USERS,
    qualified: false,
    usersFollowed: true,
    clearing: false,
    expanded: false,
    toggle: vi.fn(),
    retry: vi.fn(),
    kindName,
    resolve: (ref: ObjectRef) => (ref.kind === 'Deployment' ? target : undefined),
    ...over,
  };
}

describe('an answer that is whole', () => {
  it('counts what uses the object, one row for each, a link where the plugin has a page for the kind and the Pods as the row\'s number', () => {
    const section = usedBySection(card(ready([user({ name: 'api', pods: 3, own: true }), user({ name: 'debug', type: 'k8s:/pods', own: true })])));
    expect(section).toMatchObject({ id: 'usedby', kind: 'list', title: 'Used by', placement: 'aside', priority: 85, count: 2 });
    expect(section.rows).toEqual([
      { id: 'id-api', title: 'Deployment api', meta: '3 Pods', to: target },
      { id: 'id-debug', title: 'Pod debug' },
    ]);
  });

  it('says one Pod, not 1 Pods, and no Pods running for a workload that says so in its template and has none', () => {
    const rows = usedBySection(card(ready([user({ name: 'api', pods: 1 }), user({ name: 'cache', type: 'k8s:apps/statefulsets', own: true })]))).rows;
    expect(rows[0]).toMatchObject({ meta: '1 Pod' });
    expect(rows[1]).toMatchObject({ title: 'StatefulSet cache', detail: 'No Pods running' });
  });

  it('says how each user uses the object, in the words of its plugin, and that a workload with none running says so after them', () => {
    const rows = usedBySection(card(ready([user({ name: 'api', pods: 2, own: true, uses: ['mounts', 'reads variables from'] }), user({ name: 'cache', own: true, uses: ['runs as'] }), user({ name: 'idle', type: 'k8s:/pods', own: true, uses: ['pulls images with'] })]))).rows;
    expect(rows.map((row) => row.detail)).toEqual(['Mounts · reads variables from', 'Runs as · no Pods running', 'Pulls images with']);
  });

  it('says that nothing uses it as a zero, in the words of the card, naming where it looked', () => {
    expect(usedBySection(card(ready([])))).toMatchObject({ count: 0, rows: [{ id: 'none', title: 'Not used by any Pod in shop' }] });
  });

  it('shows the first rows and offers all of them, and the whole when it is asked to', () => {
    const many = Array.from({ length: SHOWN + 4 }, (_, index) => user({ name: `w${String(index).padStart(2, '0')}`, own: true }));
    const closed = usedBySection(card(ready(many)));
    expect(closed.rows).toHaveLength(SHOWN);
    expect(closed).toMatchObject({ count: SHOWN + 4, action: { label: `View all ${String(SHOWN + 4)}` } });
    const open = usedBySection(card(ready(many), { expanded: true }));
    expect(open.rows).toHaveLength(SHOWN + 4);
    expect(open.action?.label).toBe('Show fewer');
  });

  it('asks the page to show them all when the heading\'s command is pressed', () => {
    const toggle = vi.fn();
    usedBySection(card(ready(Array.from({ length: SHOWN + 1 }, (_, index) => user({ name: `w${String(index)}` }))), { toggle })).action?.onSelect();
    expect(toggle).toHaveBeenCalledOnce();
  });
});

describe('an answer that is not whole', () => {
  it('names what it found and says that more may use it, and has no count: a part of the namespace was not observed', () => {
    const section = usedBySection(card(ready([user({ name: 'api', own: true })], { unobserved: true })));
    expect(section.count).toBeUndefined();
    expect(section.rows.map((row) => row.id)).toEqual(['id-api', 'incomplete']);
    expect(section.rows[1]).toMatchObject({ title: 'More may use this', detail: 'Part of shop was not observed, so this list may be incomplete.' });
  });

  it('says it was cut at the bound of the history, with no count', () => {
    const section = usedBySection(card(ready([user({ name: 'api', own: true })], { cut: true })));
    expect(section.count).toBeUndefined();
    expect(section.rows[1]).toMatchObject({ id: 'incomplete', title: 'More use this' });
  });

  it('never says that nothing uses it when it found nothing in part of the namespace', () => {
    const none = usedBySection(card(ready([], { unobserved: true })));
    expect(none.count).toBeUndefined();
    expect(none.rows).toMatchObject([{ id: 'incomplete', title: 'Nothing found so far' }]);
    expect(JSON.stringify(none)).not.toContain('Not used by');
  });
});

describe('what the card cannot say', () => {
  it('is a can\'t tell, with no count and no zero, when the host does not read Pods, whatever else was read', () => {
    const section = usedBySection(card(ready([]), { usersFollowed: false }));
    expect(section.count).toBeUndefined();
    expect(section.rows).toMatchObject([{ id: 'cannot', title: "Can't tell what uses this ConfigMap" }]);
    expect(section.rows[0]?.detail).toContain('Pods in shop are not being read');
  });

  it('is a reading while the answer is on its way, with no count', () => {
    const section = usedBySection(card({ kind: 'loading' }));
    expect(section.count).toBeUndefined();
    expect(section.rows).toMatchObject([{ id: 'loading', title: 'Reading what uses this' }]);
  });

  it('is not read yet while the host is about to read the kind', () => {
    expect(usedBySection(card({ kind: 'starting' })).rows).toMatchObject([{ id: 'starting', title: 'Not read yet' }]);
  });

  it('is a failure with a Retry on the heading that asks again', () => {
    const retry = vi.fn();
    const section = usedBySection(card({ kind: 'failed' }, { retry }));
    expect(section.rows).toMatchObject([{ id: 'failed', title: "Couldn't read what uses this" }]);
    expect(section.action).toMatchObject({ label: 'Retry' });
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledOnce();
  });

  it('is said while the host clears the history, before anything the read holds', () => {
    expect(usedBySection(card(ready([user({ name: 'api' })]), { clearing: true })).rows).toMatchObject([{ id: 'clearing' }]);
  });
});

describe('what uses an object that is used by claims and volumes, and lives in no namespace', () => {
  const storage = (read: UsedByRead, over: Partial<UsedByCard> = {}): UsedByCard => card(read, { subject: 'this StorageClass', scope: 'this cluster', users: STORAGE_USERS, qualified: true, ...over });
  const claim = (name: string, namespace: string) => user({ name, namespace, type: 'k8s:/persistentvolumeclaims', own: true });

  it('names each user with its namespace, since two of them can have one name', () => {
    const section = usedBySection(storage(ready([claim('data', 'shop'), claim('data', 'blog')]), { kindName: () => 'PersistentVolumeClaim' }));
    expect(section.count).toBe(2);
    expect(section.rows.map((row) => row.title)).toEqual(['PersistentVolumeClaim shop/data', 'PersistentVolumeClaim blog/data']);
  });

  it('says what it knows in the words of claims and volumes, not of Pods', () => {
    expect(usedBySection(storage(ready([]))).rows).toEqual([{ id: 'none', title: 'Not used by any claim or volume in this cluster', detail: 'No claim or volume in this cluster refers to this StorageClass.' }]);
    expect(usedBySection(storage({ kind: 'loading' })).rows).toMatchObject([{ detail: 'Looking at the claims and volumes in this cluster.' }]);
    expect(usedBySection(storage(ready([]), { usersFollowed: false })).rows).toMatchObject([
      { title: "Can't tell what uses this StorageClass", detail: 'Claims and volumes in this cluster are not being read in this connection (it may not be allowed to list them), so a claim or volume that uses it would not show here.' },
    ]);
  });

  it('names a user of a volume\'s claim in the words of the claim, and the namespace the claim is in', () => {
    const section = usedBySection(card(ready([]), { subject: 'claim shop/data' }));
    expect(section.rows).toMatchObject([{ title: 'Not used by any Pod in shop', detail: 'No Pod or workload in shop refers to claim shop/data.' }]);
  });
});
