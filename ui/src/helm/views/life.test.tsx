import { LinkProvider, ThemeProvider } from '@omniviewdev/kit';
import { act as settle, cleanup, fireEvent, render as draw, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { known, type Member, type ReleaseAct, type ReleaseFacts } from './facts';
import { LifeCard, widthsIn } from './life';
import type { Life } from './living';

const links = { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined };
const wrapper = ({ children }: { readonly children: ReactNode }) => <ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}>{children}</LinkProvider></ThemeProvider>;
const render = (view: ReactNode) => draw(view, { wrapper });
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const at = (time: string) => `2026-12-26T${time}Z`, ms = (time: string) => Date.parse(at(time));
const checkout = { id: 'apps/Deployment//checkout', relation: 'manifest', ref: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'checkout' }, live: known({ state: { label: '', role: 'error' }, replicas: { ready: 1, desired: 3 } }) } as unknown as Member;
const facts = { now: at('14:40:00'), connection: { label: 'work' }, neighbours: [], release: { namespace: 'shop', name: 'checkout' }, head: { number: 7 }, members: [checkout], revisions: { items: [{ number: 7, status: 'Deployed', at: at('14:31:00'), chart: 'checkout', version: '2.8.1' }], missing: [], omitted: 0 }, record: { firstDeployed: at('09:00:00') } } as unknown as ReleaseFacts;
const write = { id: '/ConfigMap//conf', ref: { group: '', version: 'v1', kind: 'ConfigMap', name: 'conf' }, by: 'kubectl-patch', at: at('14:26:00'), fields: ['data.TIMEOUT'], more: 0 };
const life = (over: Partial<Life> = {}): Life => ({ again: vi.fn(), outside: known({ writes: [write], more: 0, unread: 0, needs: [] }),
  recorded: new Map([[checkout.id, { state: 'ready', since: ms('13:00:00'), proven: true, gaps: [], stretches: [{ from: ms('13:00:00'), to: ms('14:33:00'), ready: 3, desired: 3 }, { from: ms('14:33:00'), to: Infinity, ready: 1, desired: 3 }] }]]), ...over });
const act = () => ({ setParams: vi.fn(), compareLive: vi.fn(), copy: vi.fn(), link: { tab: (tab: string, params: object) => ({ page: 'helm-release', params: { tab, ...params } }), object: ({ ref }: Member) => ({ page: ref.kind, params: { name: ref.name } }) } }) as unknown as ReleaseAct;
const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1).map(row => row.textContent);

it('lists all that happened with who, what and where, and leads to the comparison at the object', () => {
  const does = act(); render(<LifeCard life={life()} facts={facts} act={does} />);
  expect(rows()).toEqual([expect.stringMatching(/ClusterDeploymentcheckout1 of 3 ready Before 3 of 3 ready$/), expect.stringMatching(/HelmReleasecheckoutr7 Deployed$/), expect.stringMatching(/kubectl-patchConfigMapconf/)]);
  expect(document.querySelector('[aria-current="true"]')?.textContent).toContain('1 of 3 ready');
  expect(screen.getAllByRole('link', { name: 'checkout' })[0].getAttribute('href')).toContain('Deployment');
  fireEvent.click(screen.getByRole('button', { name: 'Compare with r7' }));
  expect(does.compareLive).toHaveBeenCalledWith('/ConfigMap//conf');
  fireEvent.click(screen.getByRole('button', { name: 'Show r7' }));
  expect(does.setParams).toHaveBeenCalledWith({ to: 'r7', from: undefined });
});

it('chooses the event of a mark, and leaves the list as it is', () => {
  render(<LifeCard life={life()} facts={facts} act={act()} />);
  const before = rows();
  fireEvent.click(screen.getByRole('button', { name: /^kubectl-patch · / }));
  expect(rows()).toEqual(before);
  expect(document.querySelector('[aria-current="true"]')?.textContent).toContain('kubectl-patch');
});

it('waits with the list until every answer is in, and not for one that stays away', () => {
  vi.useFakeTimers();
  const asked = life({ outside: { state: 'reading' }, recorded: 'reading' }), page = <LifeCard life={asked} facts={facts} act={act()} />, { rerender } = render(page);
  const waits = () => document.querySelector('[role="status"][aria-label="Loading Events"]') !== null;
  expect(waits()).toBe(true);
  rerender(<LifeCard life={{ ...asked, outside: life().outside }} facts={facts} act={act()} />);
  expect(waits()).toBe(true);
  rerender(<LifeCard life={life()} facts={facts} act={act()} />);
  expect([waits(), rows().length]).toEqual([false, 3]);
  // What is asked again later takes nothing away.
  rerender(<LifeCard life={asked} facts={facts} act={act()} />);
  expect([waits(), rows().length]).toEqual([false, 1]);
  cleanup();
  render(page);
  settle(() => { vi.advanceTimersByTime(4000); });
  expect([waits(), rows().length]).toEqual([false, 1]);
  vi.useRealTimers();
});

it('says why a part is missing, and never that nothing changed', () => {
  const { rerender } = render(<LifeCard life={life({ outside: { state: 'denied', needs: 'x' }, recorded: undefined })} facts={facts} act={act()} />);
  expect(document.body.textContent).toContain('No access');
  expect(document.body.textContent).not.toMatch(/nothing|no change/i);
  rerender(<LifeCard life={life({ outside: known({ writes: [], more: 0, missing: 1, stored: new Map(), unread: 2, needs: ['get secrets in shop'] }) })} facts={facts} act={act()} />);
  expect(document.body.textContent).toContain('2 not read');
  expect(document.body.textContent).toContain('1 missing');
});

it('says when it looked for changes from outside, and reads that again beside the comparison', () => {
  render(<LifeCard life={life({ outside: known({ writes: [], more: 0, missing: 0, stored: new Map(), unread: 0, needs: [], read: at('14:39:12') }) })} facts={facts} act={act()} />);
  const time = new Date(at('14:39:12')).toLocaleTimeString('en-GB');
  expect(document.body.textContent).toContain(time);
  expect(document.body.textContent).toContain('No trace');
});

it('shows the Pods of a workload that nobody sees now as they were', () => {
  const live = { state: 'stale', since: at('14:39:00'), value: { state: { label: 'Ready', role: 'healthy' }, replicas: { ready: 3, desired: 3 } } }, member = { ...checkout, live } as unknown as Member;
  const isGreen = () => [...document.querySelectorAll('*')].some(item => [...item.attributes].some(({ value }) => value === 'healthy'));
  const { rerender } = render(<LifeCard life={life()} facts={{ ...facts, members: [{ ...member, live: known(live.value) } as unknown as Member] }} act={act()} />);
  expect(isGreen()).toBe(true);
  rerender(<LifeCard life={life()} facts={{ ...facts, members: [member] }} act={act()} />);
  expect(document.body.textContent).toContain('Was 3/3');
  expect(isGreen()).toBe(false);
});

it('keeps room for what changed at each width of the page, and lets the other columns give way', () => {
  const change = (table: number) => { const { by, kind, name } = widthsIn(table); return table - 132 - 48 - by - kind - name; };
  for (let table = 830; table <= 1400; table += 10) expect(change(table)).toBeGreaterThanOrEqual(260);
  expect(widthsIn(undefined)).toEqual(widthsIn(1400));
});

it('says the namespace of an object that is not in the one of the release', () => {
  render(<LifeCard life={life({ outside: known({ writes: [{ ...write, ref: { ...write.ref, namespace: 'kube-system' } }, { ...write, id: '/ConfigMap/shop/conf', at: at('14:27:00'), ref: { ...write.ref, namespace: 'shop' } }], more: 0, unread: 0, needs: [] }) })} facts={facts} act={act()} />);
  expect(rows().filter(row => row?.includes('conf'))).toEqual([expect.stringMatching(/ConfigMapconf(?!kube)/), expect.stringMatching(/ConfigMapconf.*kube-system/)]);
});

it('says the namespace of a workload that is not in the one of the release on its lane too', () => {
  const lane = (namespace?: string) => { cleanup(); render(<LifeCard life={life()} facts={{ ...facts, members: [{ ...checkout, ref: { ...checkout.ref, namespace } }] } as unknown as ReleaseFacts} act={act()} />); return within(screen.getByRole('group', { name: 'Life of checkout' })).queryByText('kube-system') !== null; };
  expect([lane(), lane('shop'), lane('kube-system')]).toEqual([false, false, true]);
});
