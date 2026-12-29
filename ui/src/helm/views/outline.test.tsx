import { LinkProvider, MenuHost, ThemeProvider } from '@omniviewdev/kit';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChangeCard, RevisionCard } from './changed';
import { known, unknown, type HookMember, type Member, type Params, type ReleaseAct, type ReleaseFacts } from './facts';
import { Contents, Workloads } from './overview';
import type { ColumnChoice } from './collection';
import { Resources } from './resources';
import { Topology } from './topology';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { configurable: true, get: () => 900 }, offsetWidth: { configurable: true, get: () => 1200 }, clientHeight: { configurable: true, get: () => 900 }, clientWidth: { configurable: true, get: () => 1200 } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const at = (seconds: number) => new Date(Date.parse('2026-11-04T16:26:20Z') + seconds * 1000).toISOString();
const ready = (count?: string) => known({ state: { role: 'healthy' as const, label: count ? `Ready ${count}` : 'Ready' }, ...(count ? { replicas: { ready: Number(count[0]), desired: Number(count[2]) } } : {}) }), present = known({ state: { role: 'info' as const, label: 'Present' } });
const thing = (group: string, kind: string, name: string, live: Member['live'] = present, owner?: string): Member => ({ id: `${group}/${kind}//${name}`, ref: { group, kind, name }, live, ...(owner ? { relation: 'controller', owner } : { relation: 'manifest' }) });
const hook = (kind: string, name: string, events: readonly string[], status: HookMember['hook']['status'], from?: number, to?: number, weight = 0): HookMember =>
  ({ id: `${kind}#${name}`, ref: { group: 'batch', kind, name }, relation: 'hook', revision: 3, live: unknown('Not read'), hook: { events, weight, status, own: from !== undefined, stages: Object.fromEntries(events.map(event => [event, from === undefined || (!event.endsWith('-upgrade') && event !== 'test') ? 'notRun' as const : events.length === 1 ? 'last' as const : 'passed' as const])), from: from === undefined ? undefined : at(from), to: to === undefined ? undefined : at(to), logs: unknown('Not read') } });
const web = 'apps/Deployment//shop-web', set = 'apps/ReplicaSet//shop-web-5d9f7c';
const both = ['pre-install', 'pre-upgrade', 'post-install', 'post-upgrade'];
const members: readonly Member[] = [
  thing('', 'Service', 'shop-web', known({ state: { role: 'info', label: 'ClusterIP · 2/2 ready' }, endpoints: { ready: 2, notReady: 0 }, type: 'ClusterIP' })), thing('apps', 'Deployment', 'shop-web', ready('2/2')), thing('apps', 'ReplicaSet', 'shop-web-5d9f7c', ready('2/2'), web), thing('', 'Pod', 'shop-web-5d9f7c-a1b2c', ready(), set),
  ...Array.from({ length: 9 }, (_, index) => thing('', 'ConfigMap', `shop-config-${index}`)),
  hook('Job', 'shop-create', ['pre-upgrade'], 'Succeeded', 1, 6), hook('Role', 'shop-admission', both, 'Succeeded', 14, 14), hook('Pod', 'shop-test', ['test'], 'Not run'),
];
const changed = { id: web, ref: { group: 'apps', kind: 'Deployment', name: 'shop-web' }, change: 'differs' as const, hook: false };
const base = {
  connection: { id: 'work', label: 'work', releaseVisual: 'type:release' }, release: { namespace: 'shop', name: 'shop' }, now: at(3600), reading: { state: 'live', at: at(3600) }, members, neighbours: [], routes: [], services: [], needs: [], drift: [], revisions: { items: [], missing: [], omitted: 0 },
  head: { number: 3, status: 'Deployed', at: at(0), note: 'Upgrade complete', chart: 'web', version: '1.0.0', change: known({ against: 2, fields: [], values: known({ settings: 0, names: [] }), objects: known({ added: 0, removed: 0, differs: 1, unidentified: false, listed: [changed] }) }) },
  health: known({ word: 'Ready', ready: 1, desired: 1, title: '', failing: [] }), pods: known({ total: 1, ready: 1, more: 0 }), path: known([]), coverage: { revision: 3, manifest: 11, denied: [], moreObjects: 0, moreHooks: 0, unidentified: 0, cut: false }, record: { storage: 'Secrets', operation: 'upgrade', finished: true },
} as unknown as ReleaseFacts;
const facts = { ...base, deployed: base.head } as ReleaseFacts;
const links = { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined };
const act = (more: Partial<ReleaseAct> = {}) => ({ copy: async () => undefined, openReleases() {}, openTab: vi.fn(), setParams: vi.fn(), link: { tab: (tab: string, params: Params) => ({ page: 'helm-release', params: { tab, ...params } }), object: ({ relation, ref }: Member) => relation === 'hook' ? undefined : { page: ref.kind, params: { name: ref.name } } }, ...more }) as unknown as ReleaseAct;
function Page({ given = {}, of = facts, does = act() }: { readonly given?: Params; readonly of?: ReleaseFacts; readonly does?: ReleaseAct }) {
  const [params, set] = useState<Params>(given), [opened, open] = useState<Readonly<Record<string, boolean>>>({});
  return <ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><Topology facts={of} act={{ ...does, setParams: next => { set(last => ({ ...last, ...next })); } }} params={params} opened={opened} onOpened={open} /></LinkProvider></ThemeProvider>;
}
const table = (name: RegExp) => screen.getByRole(name.source.startsWith('Owner') ? 'treegrid' : 'region', { name });
const rows = () => within(screen.getByRole('treegrid')).getAllByRole('row').slice(1).map(row => row.textContent);

it('draws what a release holds in columns, and names each row by its kind and its whole name', () => {
  render(<Page />);
  expect(rows()).toEqual(['ReleaseshopDeployed1/1r3', 'Deploymentshop-webReady2/2', 'ReplicaSetshop-web-5d9f7cReady2/2', 'Podshop-web-5d9f7c-a1b2cReady', 'Serviceshop-webReady2/2ClusterIP', 'ConfigMap9', 'Hooks3r3', 'Jobshop-createSucceeded', 'Roleshop-admissionSucceeded', 'Podshop-testNot run']);
  // What a screen reader says of a row.
  expect(screen.getByRole('row', { name: /^Pod shop-web-5d9f7c-a1b2c Ready/ }).getAttribute('aria-level')).toBe('4');
});

it('finds by kind and name, counts what it found, and keeps what holds it', () => {
  render(<Page />);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Find an object' }), { target: { value: 'a1b2c' } });
  expect(rows()).toEqual(['ReleaseshopDeployed1/1r3', 'Deploymentshop-webReady2/2', 'ReplicaSetshop-web-5d9f7cReady2/2', 'Podshop-web-5d9f7c-a1b2cReady']);
  expect(document.querySelector('mark')?.textContent).toBe('a1b2c');
  expect(document.body.textContent).toContain('1 of 16');
  fireEvent.change(screen.getByRole('searchbox', { name: 'Find an object' }), { target: { value: 'config-7' } });
  // The kind that stands for many opens for what was found in it.
  expect(rows()).toEqual(['ReleaseshopDeployed1/1r3', 'ConfigMap1', 'ConfigMapshop-config-7Present']);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Find an object' }), { target: { value: 'nothing' } });
  expect(document.body.textContent).toContain('No match');
});

it('has the kinds with how many there are, and shows the ones that are chosen', () => {
  render(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Kind' }));
  const list = screen.getByRole('dialog', { name: 'Kind', hidden: true });
  expect(list.textContent).toMatch(/ConfigMap 9.*Deployment 1.*Job 1.*Pod 2/);
  fireEvent.click(within(list).getByRole('checkbox', { name: /^ReplicaSet/, hidden: true }));
  expect(rows()).toEqual(['ReleaseshopDeployed1/1r3', 'Deploymentshop-webReady2/2', 'ReplicaSetshop-web-5d9f7cReady2/2']);
});

it('keeps what a person opened and closed, and opens the page of an object with Enter', () => {
  const openObject = vi.fn();
  render(<Page does={act({ openObject })} />);
  const row = (name: RegExp) => screen.getByRole('row', { name });
  row(/^Deployment /).focus();
  fireEvent.keyDown(row(/^Deployment /), { key: 'ArrowLeft' });
  expect(rows()).not.toContain('ReplicaSetshop-web-5d9f7cReady2/2');
  expect(document.querySelector('[aria-label="Selected resource"]')?.textContent).toContain('shop-web');
  fireEvent.keyDown(row(/^Deployment /), { key: 'Enter' });
  expect(openObject).toHaveBeenCalledWith(expect.objectContaining({ id: web }));
});

it('says no problem only of what was read', () => {
  const { rerender } = render(<Page />);
  expect(screen.getByRole('button', { name: 'Problems 0' }).getAttribute('aria-disabled')).toBe('true');
  rerender(<Page of={{ ...facts, members: members.map((item, index) => index ? item : { ...item, live: unknown('No answer') }) as readonly Member[] }} />);
  expect(screen.getByRole('button', { name: 'Problems 0' }).getAttribute('aria-disabled')).toBeNull();
});

it('draws a column for each stage of the hooks, and the weight only where one has any', () => {
  const { unmount } = render(<Page given={{ lens: 'hooks' }} />);
  const heads = () => within(table(/^Hooks of/)).getAllByRole('columnheader').map(head => head.textContent);
  expect(heads()).toEqual(['Kind', 'Name', 'pre-install', 'post-install', 'pre-upgrade', 'post-upgrade', 'test', 'Result', 'Started', 'Took']);
  const role = screen.getByRole('row', { name: /^Role shop-admission/ });
  expect(within(role).getAllByRole('img').map(mark => mark.getAttribute('aria-label')).filter(label => label?.includes('·'))).toEqual(['pre-install · Not run in r3', 'post-install · Not run in r3', 'pre-upgrade · Succeeded', 'post-upgrade · Succeeded']);
  expect(document.querySelector('[aria-label="Selected resource"]')).toBeNull();
  fireEvent.click(role);
  expect(document.querySelector('[aria-label="Selected resource"]')?.textContent).toContain('shop-admission');
  unmount();
  render(<Page given={{ lens: 'hooks' }} of={{ ...facts, members: [...members, hook('Job', 'late', ['post-upgrade'], 'Succeeded', 20, 21, -5)] }} />);
  expect(heads()).toContain('Weight');
});

const shown = (view: React.ReactNode) => render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}>{view}</LinkProvider></ThemeProvider>);
const steps = () => screen.getAllByRole('listitem').map(item => item.textContent);
it('tells the steps of an upgrade, each changed object with its place, and counts a hook once', () => {
  const change = base.head.change.state === 'known' ? base.head.change.value : undefined, places = [{ path: 'spec.template.metadata.annotations[checksum/secret]', change: 'differs' as const, from: { masked: true as const }, to: { masked: true as const } }];
  shown(<ChangeCard facts={{ ...facts, newer: { version: '2.0.0', name: 'web', source: 'repo:x' } }} act={act({ link: { ...act().link, chart: () => ({ page: 'chart' }) } })} compared={known({ ...change!, objects: known({ added: 0, removed: 0, differs: 1, unidentified: false, listed: [{ ...changed, places }] }) })} />);
  expect(document.body.textContent).toContain('2 of 3 hooks ran');
  expect(steps()).toEqual(['2 passedpre-upgrade', '1 changedobjects', '1 passedpost-upgrade', '1 not runtest', expect.stringMatching(/^Deploymentshop-web.*annotations\[checksum\/secret\]/), 'Newer chartweb1.0.0 → 2.0.0']);
  expect(screen.getByRole('link', { name: 'shop-web' }).getAttribute('href')).toContain('Deployment');
});
it('puts a failed hook first, and does not call the objects changed that were never written', () => {
  const failed = { ...facts, deployed: undefined, head: { ...facts.head, status: 'Failed', note: 'Upgrade "shop" failed: timed out' }, record: { ...facts.record, finished: false, stoppedAt: 'before' }, members: [...members.filter(({ relation }) => relation !== 'hook'), { ...hook('Role', 'shop-admission', both, 'Succeeded', 0, 0), hook: { ...hook('Role', 'shop-admission', both, 'Succeeded', 0, 0).hook, stages: { 'pre-upgrade': 'passed', 'post-upgrade': 'notRun' } } }, hook('Job', 'shop-create', ['pre-upgrade'], 'Failed', 1, 301)] } as unknown as ReleaseFacts;
  shown(<ChangeCard facts={failed} act={act()} />);
  expect(steps()).toEqual(['1 failedpre-upgrade', '1 not appliedobjects', '1 not runpost-upgrade', expect.stringMatching(/^Jobshop-createFailed after 5.min$/), expect.stringMatching(/^Deploymentshop-web/)]);
  cleanup();
  shown(<RevisionCard facts={failed} act={act()} shown={failed.head} />);
  expect(document.body.textContent).toMatch(/^r3Upgrade failed/);
});

it('says a namespace beside a name whole in its tip, where the chip gives way', () => {
  const far = { ...members[1]!, id: 'x', ref: { ...members[1]!.ref, name: 'shop-coredns', namespace: 'kube-system' }, relation: 'manifest' } as Member;
  render(<Page of={{ ...facts, members: [far] }} />);
  const table = within(screen.getByRole('treegrid')), chip = table.getByText('kube-system');
  expect(chip.closest('[data-ov-tip]')?.getAttribute('data-ov-tip')).toBe('Namespace kube-system');
});

/** What tells objects of one name apart, with what a person hears of it. */
const chips = () => [...document.querySelectorAll('[data-ov-tip^="Namespace "]')].map(chip => chip.getAttribute('data-ov-tip')).filter((tip, index, all) => tip !== all[index - 1]);
it('tells objects of one name in several namespaces apart, in both cards of the overview and in the hooks', () => {
  const inside = (namespace: string): Member => ({ ...thing('', 'ConfigMap', 'shop-coredns'), id: `v1/ConfigMap/${namespace}/shop-coredns`, ref: { group: '', kind: 'ConfigMap', name: 'shop-coredns', namespace } });
  const several = [inside('shop'), inside('kube-system'), inside('monitoring')], listed = several.map(({ id, ref }) => ({ id, ref, change: 'differs' as const, hook: false }));
  const of = { ...facts, members: several, head: { ...facts.head, change: known({ against: 2, fields: [], values: known({ settings: 0, names: [] }), objects: known({ added: 0, removed: 0, differs: 3, same: 0, hooks: { added: 0, removed: 0, differs: 0 }, kept: 0, mayRemain: 0, listed }) }) } } as unknown as ReleaseFacts;
  const around = (view: React.ReactNode) => render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}>{view}</LinkProvider></ThemeProvider>);
  const two = ['Namespace kube-system', 'Namespace monitoring'];
  around(<Contents facts={of} act={act()} />);
  expect(chips()).toEqual(two);
  cleanup();
  around(<ChangeCard facts={{ ...of, deployed: of.head } as ReleaseFacts} act={act()} />);
  expect(chips()).toEqual(two);
  cleanup();
  const hooks = members.filter(item => item.relation === 'hook').map((item, index) => index ? item : { ...item, ref: { ...item.ref, namespace: 'kube-system' } }) as readonly Member[];
  render(<Page given={{ lens: 'hooks' }} of={{ ...facts, members: hooks }} />);
  expect(within(screen.getByRole('region', { name: /Hooks/ })).getAllByText('kube-system')).toHaveLength(1);
});

it('says a cut issue whole in its tip, and a namespace beside a name and in the filter in place of a column', () => {
  const failing = known({ state: { role: 'error' as const, label: 'ImagePullBackOff' }, problem: { title: 'Image not pulled: registry.example/shop:1' } });
  const of = { ...facts, members: [{ ...thing('', 'Pod', 'shop-a', failing as Member['live']), relation: 'manifest' }, { ...thing('', 'ConfigMap', 'shop-coredns'), id: 'far', ref: { group: '', kind: 'ConfigMap', name: 'shop-coredns', namespace: 'kube-system' } }] } as unknown as ReleaseFacts;
  const draw = (params: Params) => { cleanup(); render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><Resources facts={of} act={act()} params={params} /></LinkProvider></ThemeProvider>); };
  draw({});
  expect(screen.getByText(/^Image not pulled/).hasAttribute('data-ov-clip')).toBe(true);
  expect(screen.queryByRole('columnheader', { name: 'Namespace' })).toBeNull();
  expect(chips()).toEqual(['Namespace kube-system']);
  draw({ place: 'kube-system' });
  expect(screen.queryByText(/^Image not pulled/)).toBeNull();
  expect(chips()).toEqual(['Namespace kube-system']);
  draw({ q: 'kube-system' });
  expect(chips()).toEqual(['Namespace kube-system']);
});

it('lets a person bring back a column that Resources hides, and draws what they chose', () => {
  const of = { ...facts, members: [{ ...thing('', 'ConfigMap', 'shop-coredns'), id: 'far', ref: { group: '', kind: 'ConfigMap', name: 'shop-coredns', namespace: 'kube-system' } }] } as unknown as ReleaseFacts, onChange = vi.fn();
  const draw = (layout?: ColumnChoice) => { cleanup(); render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><MenuHost><Resources facts={of} act={act()} params={{}} layout={layout} /></MenuHost></LinkProvider></ThemeProvider>); };
  const heads = () => screen.getAllByRole('columnheader').map(head => head.textContent);
  draw();
  expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
  draw({ value: undefined, onChange });
  expect(heads()).not.toContain('Namespace');
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Namespace' }));
  const [[chosen]] = onChange.mock.calls as [[ColumnChoice['value']]];
  draw({ value: chosen, onChange });
  expect(heads()).toContain('Namespace');
  expect(heads()).not.toContain('Relation');
  draw({ value: { order: ['resource', 'state', 'issue', 'source'], hidden: ['source'] }, onChange });
  expect(heads()).not.toContain('Evidence');
});

it('finds by its namespace an object whose chart writes none, and keeps the running age out of the text that has a tip', () => {
  const connection = { ...facts.connection, isNamespaced: ({ kind }: { readonly kind: string }) => kind !== 'ClusterRole' };
  const failing = known({ state: { role: 'error' as const, label: 'ImagePullBackOff' }, problem: { title: 'Image not pulled', since: at(3590) } }) as Member['live'];
  const of = { ...facts, connection, members: [{ ...thing('apps', 'Deployment', 'shop-web', failing), space: 'shop' }, thing('', 'Pod', 'shop-web-a', ready(), 'apps/Deployment//shop-web'), thing('', 'ConfigMap', 'shop-late'), { ...thing('', 'Secret', 'shop-far'), space: 'pay' }, thing('rbac', 'ClusterRole', 'shop-all')] } as unknown as ReleaseFacts;
  const named = (params: Params, now = facts.now) => { cleanup(); render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><Resources facts={{ ...of, now }} act={act()} params={params} /></LinkProvider></ThemeProvider>); return screen.getAllByRole('row').slice(1).map(row => row.querySelector('[data-ov-full]')?.getAttribute('data-ov-full') ?? row.querySelector('[data-ov-part="name"]')?.textContent); };
  expect(named({ place: 'shop' }).toSorted()).toEqual(['shop-late', 'shop-web', 'shop-web-a']);
  expect(named({ place: 'pay' })).toEqual(['shop-far']);
  expect(named({ place: 'None' })).toEqual(['shop-all']);
  expect(chips()).toEqual([]);
  const issue = (seconds: number) => { named({}, at(seconds)); const text = screen.getByText('Image not pulled'); return [text.hasAttribute('data-ov-clip'), text.textContent, text.parentElement!.textContent]; };
  expect(issue(3600)).toEqual([true, 'Image not pulled', 'Image not pulled · 10\u00a0s']);
  expect(issue(3601)).toEqual([true, 'Image not pulled', 'Image not pulled · 11\u00a0s']);
});

it('says a namespace once: in its column while that is drawn, else beside the name', () => {
  const namespace = 'kube-system', of = { ...facts, members: [{ ...thing('', 'ConfigMap', 'shop-coredns', ready()), id: 'far', ref: { group: '', kind: 'ConfigMap', name: 'shop-coredns', namespace } }] } as unknown as ReleaseFacts;
  const chosen = { value: { order: ['resource', 'state', 'issue', 'namespace', 'source', 'inspect'] }, onChange: vi.fn() };
  const draw = (layout?: ColumnChoice, params: Params = {}) => { cleanup(); render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><MenuHost><Resources facts={of} act={act()} params={params} layout={layout} /></MenuHost></LinkProvider></ThemeProvider>); return [chips(), screen.queryAllByRole('cell', { name: namespace }).length]; };
  expect(draw()).toEqual([[`Namespace ${namespace}`], 0]);
  expect(draw(chosen)).toEqual([[], 1]);
  // Beside a panel the column can give way.
  const wide = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  expect(draw(chosen, { on: 'far' })).toEqual([[`Namespace ${namespace}`], 0]);
  wide.mockRestore();
});

it('says the namespace of a Pod that is not in the one of the release', () => {
  const pod = thing('', 'Pod', 'shop-web-a', ready(), 'apps/Deployment//shop-web');
  const of = { ...facts, members: [thing('apps', 'Deployment', 'shop-web'), pod, { ...pod, id: 'far', ref: { ...pod.ref, name: 'shop-web-b', namespace: 'kube-system' } }] } as unknown as ReleaseFacts;
  render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}><Workloads facts={of} act={act()} /></LinkProvider></ThemeProvider>);
  expect(chips()).toEqual(['Namespace kube-system']);
  expect(screen.getByRole('row', { name: /shop-web-b.*kube-system/ })).toBeTruthy();
});
