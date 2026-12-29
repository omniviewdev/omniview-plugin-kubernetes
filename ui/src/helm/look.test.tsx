import { VisualSourceProvider, type TileVisual, type VisualSource } from '@omniviewdev/kit';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChartMark, type ChartLook } from './look';
import { untiled } from './tiles.testing';
import { ChangeHeader } from './views/planned';

// Which visual the pages ask the window's store for, and what they draw until it has one.

const watched = vi.hoisted((): string[] => []);
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), useWatchedVisual: (key?: string) => { if (key) watched.push(key); } }));

const held = new Map<string, TileVisual>(), listeners = new Set<() => void>();
const source: VisualSource = { get: key => held.get(key), subscribe: (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
const show = (key: string, visual: TileVisual) => { act(() => { held.set(key, visual); for (const listener of listeners) listener(); }); };
const picture = () => document.querySelector('img')?.getAttribute('src');
beforeEach(() => { watched.length = 0; held.clear(); });
afterEach(cleanup);

const mark = (chart: ChartLook) => render(<VisualSourceProvider source={source}><ChartMark name={chart.name} chart={chart} /></VisualSourceProvider>);

it('asks for a chart by what a release of it would say, and draws the logo when there is one', () => {
  mark({ name: 'redis', icon: 'https://icons.dev/redis.svg', sources: ['https://github.com/redis/redis', 'https://a.dev/'.padEnd(300, 'a')] });
  const key = 'like:kubernetes/helm:releases?{"chart":"redis","chartIcon":"https://icons.dev/redis.svg","chartSources":["https://github.com/redis/redis"]}';
  expect(watched).toEqual([key]);
  expect(picture()).toBeUndefined();
  // The page itself never names the address.
  expect(document.body.innerHTML).not.toContain('icons.dev');
  show(key, { src: '/_visuals/a.png', mode: 'image' });
  expect(picture()).toBe('/_visuals/a.png');
});

it('asks by the name alone for a chart that says nothing of itself', () => {
  mark({ name: 'cert-manager', icon: undefined, sources: [] });
  expect(watched).toEqual(['like:kubernetes/helm:releases?{"chart":"cert-manager"}']);
});

it('draws a chart that has no logo as a chart, whatever a release looks like', () => {
  held.set('type:kubernetes/helm:releases', { icon: 'package' });
  mark({ name: 'own', icon: undefined, sources: [] });
  const glyph = () => document.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph');
  expect(glyph()).toBe('archive');
  show('type:kubernetes/helm:charts', { icon: 'database' });
  expect(glyph()).toBe('database');
});

it('keeps what a page does as a mark on the logo, and draws it alone until there is one', () => {
  const facts = { release: { namespace: 'shop', name: 'web' }, connection: { id: 'work', label: 'work', releaseVisual: 'type:t' }, visual: 'res:web' } as unknown as Parameters<typeof ChangeHeader>[0]['facts'];
  render(<VisualSourceProvider source={source}><ChangeHeader title="Upgrade web" crumb="Upgrade" icon="arrow-up" facts={facts} act={{ openReleases: () => undefined }} state={{ role: 'stopped', label: 'Draft' }} lines={[]} /></VisualSourceProvider>);
  const tile = () => document.querySelector('[data-ov-header-tile]')!;
  expect(tile().querySelectorAll('svg')).toHaveLength(1);
  expect(tile().querySelector('img')).toBeNull();
  show('res:web', { src: '/_visuals/web.png', mode: 'image' });
  expect(tile().querySelector('img')?.getAttribute('src')).toBe('/_visuals/web.png');
  expect(tile().querySelectorAll('svg')).toHaveLength(1);
});

it.each([['trash', 'danger'], ['arrow-up', 'accent'], ['undo', 'accent']] as const)('sets the %s of a page on a plate in the colour %s', (icon, colour) => {
  const facts = { release: { namespace: 'shop', name: 'web' }, connection: { id: 'work', label: 'work', releaseVisual: 'type:t' }, visual: 'res:plate' } as unknown as Parameters<typeof ChangeHeader>[0]['facts'];
  held.set('res:plate', { src: '/_visuals/web.png', mode: 'image' });
  render(<VisualSourceProvider source={source}><ChangeHeader title="Web" crumb="Web" icon={icon} facts={facts} act={{ openReleases: () => undefined }} state={{ role: 'stopped', label: 'Draft' }} lines={[]} /></VisualSourceProvider>);
  expect(document.querySelector('[data-ov-header-tile] [data-ov-plate]')?.getAttribute('data-ov-plate')).toBe(colour);
});

it('draws the tile of the cluster beside its name in the head of a change', () => {
  const facts = { release: { namespace: 'shop', name: 'web' }, connection: { id: 'work', label: 'Quorrum', identity: { visual: 'conn:kubernetes/work', name: 'Quorrum' }, releaseVisual: 'type:t' } } as unknown as Parameters<typeof ChangeHeader>[0]['facts'];
  render(<ChangeHeader title="Upgrade web" crumb="Upgrade" icon="arrow-up" facts={facts} act={{ openReleases: () => undefined }} state={undefined} lines={[]} />);
  expect(untiled('Quorrum')).toEqual([]);
});
