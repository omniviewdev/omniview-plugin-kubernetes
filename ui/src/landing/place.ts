import type { DataTableSort } from '@omniviewdev/kit';

import { SCOPES, type Narrowing, type Scope } from './model';

// The place of the page of all the connections, as its route says it. The window keeps a place for a tab (its page and its parameters) and saves it with the tab, so what is in the route survives a reload, is what the
// sidebar's entries open the page with and what Back and Forward step through: the values of the State filter (the route's `state`: Connected, Needs attention, Pinned, Recent), the folder, the values of the other filters, the search, how the connections
// are drawn (the table or the cards), the order of the table, and the saved view the page is tied to (`view`, `organization/views.ts`: a view holds the others, under these names). A change of the parameters alone keeps the page's Body (`context.setParams`, a link,
// an entry of the sidebar, Back and Forward all give the same Body the new `context.route.params`), so the Body keeps only what is not a place: the focus, a picker that is open.

export type Presentation = 'table' | 'cards';

/** The order the connections come in unless the route says another: by name, as the mock's default view and the host's list. */
export const BY_NAME: DataTableSort = { column: 'name', direction: 'ascending' };

/** Everything the route says of the page of all the connections. What it does not say is the default: no search, the table, by name, no view. */
export type Place = Narrowing & { readonly query?: string | undefined; readonly presentation?: Presentation | undefined; readonly sort?: DataTableSort | undefined; readonly view?: string | undefined };

/** The names of the route's parameters. */
const STATE = 'state';
const FOLDER = 'folder';
const SEARCH = 'search';
const PLATFORM = 'platform';
const REGION = 'region';
const ENVIRONMENT = 'environment';
const PRESENTATION = 'presentation';
const SORT = 'sort';
const VIEW = 'view';

/** What a saved view holds: every parameter but its own, `view`. */
export const CAPTURED = [STATE, FOLDER, SEARCH, PLATFORM, REGION, ENVIRONMENT, PRESENTATION, SORT] as const;

/** The columns the table sorts by (`collection.tsx`). */
const SORTABLE: readonly string[] = ['name', 'status'];

const decoded = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    // Text that was typed into an address by hand: it is read as it was written.
    return value;
  }
};

/** The values of a facet as a parameter holds them: each encoded, so that no value can pass for two, and separated by commas. */
const valuesOf = (text: string | undefined): readonly string[] => (text === undefined ? [] : text.split(',').filter((value) => value !== '').map(decoded));

/** The values of the State filter a parameter names, separated by commas, each once and in the filter's order; what is not one of them is left out. */
function statesOf(text: string | undefined): readonly Scope[] {
  const named = new Set(text?.split(','));
  return SCOPES.filter((scope) => named.has(scope));
}

/** The sort a text names, `<column>:<direction>`: a column of `SORTABLE` and a direction, and otherwise none (by name). */
function sortOf(text: string | undefined): DataTableSort | undefined {
  const [column = '', direction] = (text ?? '').split(':');
  return SORTABLE.includes(column) && (direction === 'ascending' || direction === 'descending') ? { column, direction } : undefined;
}

/** The place a route's parameters say. A route with none says every connection; what is not known is left out: a state that is not one. */
export function placeOf(params: Readonly<Record<string, string>>): Place {
  const text = (name: string): string | undefined => (params[name] === '' ? undefined : params[name]);
  return { states: statesOf(params[STATE]), folder: text(FOLDER), platform: valuesOf(params[PLATFORM]), region: valuesOf(params[REGION]), environment: valuesOf(params[ENVIRONMENT]), query: text(SEARCH), presentation: params[PRESENTATION] === 'cards' ? 'cards' : undefined, sort: sortOf(params[SORT]), view: text(VIEW) };
}

/** The route parameters that say a place: only what is not the default, so that every connection has none. */
export function paramsOf({ states, folder, platform, region, environment, query, presentation, sort, view }: Place): Readonly<Record<string, string>> {
  const encode = (values: readonly string[]): string => values.map(encodeURIComponent).join(',');
  return {
    ...(states.length === 0 ? {} : { [STATE]: states.join(',') }),
    ...(folder === undefined ? {} : { [FOLDER]: folder }),
    ...(query === undefined || query === '' ? {} : { [SEARCH]: query }),
    ...(platform.length === 0 ? {} : { [PLATFORM]: encode(platform) }),
    ...(region.length === 0 ? {} : { [REGION]: encode(region) }),
    ...(environment.length === 0 ? {} : { [ENVIRONMENT]: encode(environment) }),
    ...(presentation === 'cards' ? { [PRESENTATION]: presentation } : {}),
    ...(sort === undefined || (sort.column === BY_NAME.column && sort.direction === BY_NAME.direction) ? {} : { [SORT]: `${sort.column}:${sort.direction}` }),
    ...(view === undefined ? {} : { [VIEW]: view }),
  };
}

/** The page of all the connections narrowed to one folder and to nothing else: where the home page's link to a folder goes. */
export const folderParams = (folder: string): Readonly<Record<string, string>> => paramsOf({ states: [], folder, platform: [], region: [], environment: [] });

/** The page as a saved view opens it: the view's own parameters, read through the route's parser, and its id. */
export const viewParams = ({ id, params }: { readonly id: string; readonly params: Readonly<Record<string, string>> }): Readonly<Record<string, string>> => paramsOf({ ...placeOf(params), view: id });
