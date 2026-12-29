import { LinkProvider } from '@omniviewdev/kit';
import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as answers from '../answers/rollback';

import { PlaceTable } from './changes';
import { Changes } from './changing';
import { known, text, type ChangeSet, type Member, type ReleaseAct, type ReleaseFacts } from './facts';
import { MemberInspector } from './inspector';
import { rollbackPlanOf } from '../operations';
import { RefIn, Refs } from './refs';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { configurable: true, get: () => 900 }, offsetWidth: { configurable: true, get: () => 1200 }, clientHeight: { configurable: true, get: () => 900 }, clientWidth: { configurable: true, get: () => 1200 } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const links = { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined };
const show = (part: ReactNode) => render(<LinkProvider handler={{ ...links, resources: links }}>{part}</LinkProvider>);
const connection = { id: 'work', label: 'work', releaseVisual: 'type:release', objectGlyph: ({ kind }: { readonly kind: string }) => ({ type: `type:${kind}`, fallback: 'box' as const }) };
const web = 'apps/Deployment//web', ref = { group: 'apps', kind: 'Deployment', name: 'web' };
const act = { copy: async () => undefined, openReleases() {}, openTab() {}, setParams() {}, link: { tab: () => ({ page: 'helm-release' }), object: (member: Member) => ({ page: member.ref.kind, params: { name: member.ref.name } }) } } as unknown as ReleaseAct;

it('leads from an object that differs to its page, and says the whole path of its field', () => {
  const path = 'spec.template.metadata.annotations[checksum/config]';
  const change: ChangeSet = { against: 2, fields: [], values: known({ settings: 0, names: [] }), objects: known({ added: 0, removed: 0, differs: 1, unidentified: false, listed: [{ id: web, ref, change: 'differs', hook: false, places: [{ path, from: text('a'), to: text('b') }] }] }) } as unknown as ChangeSet;
  const { container } = show(<PlaceTable connection={connection} linkOf={id => id === web ? { page: 'deployment', params: { name: 'web' } } : undefined} change={change} home={{ namespace: 'shop', name: 'web' }} to={3} act={act} />);
  expect(screen.getByRole('link', { name: 'Deployment web' }).getAttribute('href')).toContain('"page":"deployment"');
  expect(container.querySelector('[data-ov-selectable]')?.textContent).toBe(path);
});

it('leads from an object to what owns it', () => {
  const owner: Member = { id: web, ref, relation: 'manifest', live: known({ state: { role: 'healthy', label: 'Ready' } }) }, set: Member = { id: 'apps/ReplicaSet//web-1', ref: { group: 'apps', kind: 'ReplicaSet', name: 'web-1' }, relation: 'controller', owner: web, live: owner.live };
  const facts = { connection, release: { namespace: 'shop', name: 'shop' }, now: '2026-11-04T16:26:20Z', members: [owner, set], neighbours: [], coverage: { revision: 3 }, deployed: undefined, reading: { state: 'live' } } as unknown as ReleaseFacts;
  show(<MemberInspector member={set} facts={facts} act={act} />);
  expect(screen.getByRole('link', { name: 'Deployment web' }).getAttribute('href')).toContain('"page":"Deployment"');
});

it('leads from a Pod to its node', () => {
  const member: Member = { id: '/Pod//web-1', ref: { group: '', kind: 'Pod', name: 'web-1' }, relation: 'controller', owner: web, live: known({ state: { role: 'healthy', label: 'Ready' }, pod: { ready: true, node: 'node-a' } }) };
  const facts = { connection, release: { namespace: 'shop', name: 'shop' }, now: '2026-11-04T16:26:20Z', members: [member], neighbours: [], coverage: { revision: 3 }, reading: { state: 'live' } } as unknown as ReleaseFacts;
  show(<MemberInspector member={member} facts={facts} act={act} />);
  expect(screen.getByRole('link', { name: 'Node node-a' }).getAttribute('href')).toContain('"page":"Node"');
});

it('names the first of several objects by their ids, and counts the others', () => {
  const { container } = show(<Refs connection={connection} ids={['/ConfigMap//a', '/Secret//b', '/Secret//c']} />);
  expect([...container.querySelectorAll('[data-ov-part="name"]')].map(name => name.textContent)).toEqual(['a', 'b']);
  expect(within(container).getByText('+1')).toBeDefined();
});

it('says an id that is no object as it is', () => {
  expect(show(<RefIn connection={connection} id="odd" />).container.textContent).toBe('odd');
});

/** The namespaces that are said beside objects, in their order. */
const places = () => [...document.querySelectorAll('span[data-ov-shape="static"][data-ov-tip^="Namespace "]')].map(chip => chip.getAttribute('data-ov-tip'));
it('tells objects of one name in several namespaces apart where revisions are compared', () => {
  const at = (namespace: string) => ({ id: `/ConfigMap/${namespace}/settings`, ref: { group: '', kind: 'ConfigMap', name: 'settings', namespace }, change: 'differs' as const, hook: false, places: [{ path: 'data.a', from: text('a'), to: text('b') }] });
  const change = { against: 2, fields: [], values: known({ settings: 0, names: [] }), objects: known({ added: 0, removed: 0, differs: 3, unidentified: false, listed: ['shop', 'kube-system', 'monitoring'].map(at) }) } as unknown as ChangeSet;
  show(<PlaceTable connection={connection} linkOf={() => undefined} change={change} home={{ namespace: 'shop', name: 'web' }} to={3} act={act} />);
  expect(places()).toEqual(['Namespace kube-system', 'Namespace monitoring']);
});

it('tells them apart in the review of a change, alone and in a group', () => {
  const at = (namespace: string, index = 0) => ({ id: `/ConfigMap/${namespace === 'shop' ? '' : namespace}/settings-${index}`, apiVersion: 'v1', kind: 'ConfigMap', name: `settings-${index}`, namespace, action: 'delete', after: 'manifest', drift: false, moreFields: 0, reason: '', fields: [] });
  const draw = (objects: readonly object[]) => {
    cleanup();
    const { plan } = rollbackPlanOf(jsonToValue(answers.plan({ objects }) as never) as never, answers.release, 3)!;
    show(<Changes plan={plan!} noun="rollback" connection={connection} release={answers.release} loss={undefined} fresh={new Set()} openText={() => undefined} />);
  };
  draw([at('shop'), at('kube-system'), at('monitoring')]);
  expect(places()).toEqual(['Namespace kube-system', 'Namespace monitoring']);
});

it('says the namespace of what a person says yes to or keeps', () => {
  show(<><RefIn connection={connection} id="/PersistentVolumeClaim/monitoring/data" home={{ namespace: 'shop', name: 'web' }} /><Refs connection={connection} ids={['/PersistentVolumeClaim//data', '/PersistentVolumeClaim/shop/data']} home={{ namespace: 'shop', name: 'web' }} /></>);
  expect(places()).toEqual(['Namespace monitoring']);
});
