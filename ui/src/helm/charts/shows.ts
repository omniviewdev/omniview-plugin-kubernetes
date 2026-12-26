import type { HubQuestion } from './hub';

// What a person can choose on the pages of charts. All of it stands in their addresses.

export const shows = { all: 'All charts', installed: 'Installed', updates: 'Updates', current: 'Not deprecated', deprecated: 'Deprecated' } as const;
export type Show = keyof typeof shows;
export const isShow = (text: string | undefined): text is Show => text !== undefined && Object.hasOwn(shows, text);
export const sorts = { match: 'Best match', name: 'Name', updated: 'Last updated' } as const;
/** The orders that Artifact Hub has for a category. */
export const hubSorts = { stars: 'Most stars', updated: 'Last updated' } as const;
/** The categories of Artifact Hub by their numbers. */
const categories = { 2: 'Databases', 4: 'Monitoring', 5: 'Networking', 6: 'Security', 3: 'Delivery', 7: 'Storage', 8: 'Messaging', 1: 'AI', 10: 'Data processing', 9: 'Analytics', 11: 'Web apps' } as const;
export const EVERYTHING = 'all';
/** What a person can browse. The names are part of the plugin, so nobody is asked for them. */
export const shelves: readonly { readonly id: string; readonly label: string; readonly question: HubQuestion }[] = [
  { id: 'official', label: 'Official', question: { official: true } },
  ...[2, 4, 5, 6, 3, 7, 8, 1, 10, 9, 11].map(category => ({ id: String(category), label: categories[category as keyof typeof categories], question: { category } })),
];
export const shelfIn = (id: string | undefined) => id === EVERYTHING ? { id, label: 'Artifact Hub', question: {} } : shelves.find(shelf => shelf.id === id);
export type Sort = keyof typeof sorts;
export const isSort = (text: string | undefined): text is Sort => text !== undefined && Object.hasOwn(sorts, text);
/** How many charts are asked for at first, and with each press of Show more. A table draws only what is in sight, and cards are all in the page. */
export const STEP = { cards: 200, list: 1000 } as const;

const tabs = ['readme', 'values', 'templates', 'dependencies', 'crds', 'images', 'versions'] as const;
export type ChartTab = (typeof tabs)[number];
export const tabIn = (text: string | undefined): ChartTab => tabs.find(tab => tab === text) ?? 'readme';
