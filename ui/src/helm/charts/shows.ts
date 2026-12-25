// What a person can choose on the pages of charts. All of it stands in their addresses.

export const shows = { all: 'All charts', installed: 'Installed', updates: 'Updates', current: 'Not deprecated', deprecated: 'Deprecated' } as const;
export type Show = keyof typeof shows;
export const isShow = (text: string | undefined): text is Show => text !== undefined && Object.hasOwn(shows, text);
export const sorts = { match: 'Best match', name: 'Name', updated: 'Last updated' } as const;
export type Sort = keyof typeof sorts;
export const isSort = (text: string | undefined): text is Sort => text !== undefined && Object.hasOwn(sorts, text);
/** How many charts are asked for at first, and with each press of Show more. A table draws only what is in sight, and cards are all in the page. */
export const STEP = { cards: 200, list: 1000 } as const;

const tabs = ['readme', 'values', 'templates', 'dependencies', 'crds', 'images', 'versions'] as const;
export type ChartTab = (typeof tabs)[number];
export const tabIn = (text: string | undefined): ChartTab => tabs.find(tab => tab === text) ?? 'readme';
