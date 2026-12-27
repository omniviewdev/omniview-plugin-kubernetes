import { expect, it } from 'vitest';

import { installedNow, type Told } from './installs';
import type { Installed } from './model';

const front = { namespace: 'shop', name: 'front', version: '1.0.0' }, back = { ...front, name: 'back' };
const kinds: Readonly<Record<string, Installed | undefined>> = {
  full: { installs: 'known', releases: [front] }, 'full and empty': { installs: 'known', releases: [] },
  partial: { installs: 'partial', releases: [back] }, 'partial and empty': { installs: 'partial', releases: [] },
  unread: { installs: 'unknown', releases: [] }, failed: undefined,
};
const names = Object.keys(kinds);
const orders = <T>(items: readonly T[]): readonly (readonly T[])[] => items.length < 2 ? [items] : items.flatMap((item, at) => orders(items.filter((_, other) => other !== at)).map(rest => [item, ...rest]));
const series = names.flatMap(a => [[a], ...names.flatMap(b => [[a, b], ...names.map(c => [a, b, c])])]);

it('believes the newest answer whole, in whatever order they come', () => {
  for (const asked of series) for (const come of orders(asked.map((kind, turn): Told => ({ turn, now: kinds[kind] })))) {
    const now = installedNow(come), last = asked.at(-1)!, answered = asked.findLast(kind => kind !== 'failed'), said = `${asked.join(', then ')}: came as ${come.map(({ turn }) => turn).join(' ')}`;
    // Only the newest question of all can say that all are read, and so that the chart is not installed.
    expect(now?.installs === 'known', said).toBe(last.startsWith('full'));
    expect(now?.installs === 'known' && !now.releases.length, said).toBe(last === 'full and empty');
    // The releases are of one answer, never of two.
    expect(now?.releases, said).toBe(answered && kinds[answered]!.releases);
  }
});
