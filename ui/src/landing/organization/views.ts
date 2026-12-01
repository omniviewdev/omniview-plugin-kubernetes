import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { isObject } from '../../kinds/object';
import { CAPTURED } from '../place';

import { cleaned } from './identities';
import { movedPast, readDocument, type Way } from './schema';
import { changeIn, useStored, type Admission, type Kind } from './store';

// The person's saved views, `views.v1`: `{ version: 1, views: [{ id, name, state?, folder?, search?, platform?, region?, environment?, presentation?, sort? }] }`, by the rule of `schema.ts`. A view holds what the route of the page holds (`place.ts`), as text and under the route's own
// names, so that applying one is opening the page at them: a value this build has no meaning for is ignored then and kept as it was. A name and a search are free text: no contributor is given them and nothing logs them.

export const VIEWS_KEY = 'views.v1';
const VERSION = 1;

/** What binds a writer: the count and the name as the mock has them; `value` is one member's text (a search, the values of a facet), the most that keeps 32 views of the dearest text JSON has (a control character is six bytes) under 85% of the cap (`views.test.ts`). */
export const VIEW_LIMITS = { views: 32, name: 80, value: 128 } as const;

export type Params = Readonly<Record<string, string>>;

/** A view this build reads: `params` are its members that are text, `stored` the object as stored, so that a change writes back what it does not know. */
export type View = { readonly id: string; readonly name: string; readonly params: Params; readonly stored: Readonly<Record<string, unknown>> };

export type ViewsV1 = {
  /** The `views` member as stored: an item this build cannot read (no object, no id, a name with no text, a second view of one id) stays where it was, and is unavailable. */
  readonly stored: readonly unknown[];
  readonly views: readonly View[];
  readonly carried: Readonly<Record<string, unknown>>;
};

/** The members of `source` that the route has a name for and that hold text. */
const membersOf = (source: Readonly<Record<string, unknown>>): Params =>
  Object.fromEntries(
    CAPTURED.flatMap((name) => {
      const value = source[name];
      return typeof value === 'string' && value !== '' ? [[name, value] as const] : [];
    }),
  );

function make(carried: Readonly<Record<string, unknown>>, stored: readonly unknown[]): ViewsV1 {
  const views = new Map<string, View>();
  for (const item of stored) {
    if (isObject(item) && typeof item.id === 'string' && item.id !== '' && !views.has(item.id) && typeof item.name === 'string' && cleaned(item.name) !== '') {
      views.set(item.id, { id: item.id, name: cleaned(item.name), params: membersOf(item), stored: item });
    }
  }

  return { stored, views: [...views.values()], carried };
}

export const EMPTY: ViewsV1 = make({}, []);

export function admit(value: unknown): Admission<ViewsV1> {
  const read = readDocument(value, 'views', VERSION);
  return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved views were written by a newer version of this plugin, so they are not shown and cannot be changed here.',
  malformed: 'Your saved views could not be read, so they are not shown and cannot be changed.',
};

export const REFUSED = {
  view: 'That view is not available.',
  id: 'That view could not be made. Try again.',
  name: `A view needs a name of 1 to ${VIEW_LIMITS.name} characters.`,
  duplicate: 'A view with that name already exists.',
  views: `You can have at most ${VIEW_LIMITS.views} saved views. Delete one to make room.`,
  full: 'Your saved views are full. Delete a view to make room.',
} as const;

export const documentOf = ({ stored, carried }: ViewsV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, views: stored });

/** What an operation answers: the views it makes (`current` itself when there is nothing to change), or the sentence of why not. */
export type Operation = (current: ViewsV1) => ViewsV1 | string;

/** Why a view (`own`, where it is one that is there) cannot be named `text` (cleaned): no text or too long, or another view has the name, without regard to case. */
const nameProblem = (current: ViewsV1, text: string, own?: string): string | undefined =>
  text === '' || text.length > VIEW_LIMITS.name ? REFUSED.name : current.views.some((view) => view.id !== own && view.name.toLowerCase() === text.toLowerCase()) ? REFUSED.duplicate : undefined;

/** What the person calls each member of the page, for the sentence that says one is too long. */
const CALLED = { state: 'The state filter', folder: 'The folder', search: 'The search', platform: 'The platform filter', region: 'The region filter', environment: 'The environment filter', presentation: 'The presentation', sort: 'The order' } as const satisfies Record<(typeof CAPTURED)[number], string>;

/** Why a member of the page cannot be written, when one is longer than a writer may write it: the sentence names the filter and says what to do. */
const tooLong = (members: Params): string | undefined => {
  const name = CAPTURED.find((member) => member in members && members[member].length > VIEW_LIMITS.value);
  return name === undefined ? undefined : `${CALLED[name]} is longer than ${String(VIEW_LIMITS.value)} characters. Shorten it to save this page as a view.`;
};

/** Saves the page's parameters as a view after the others. A name another view has (without regard to case) and an id that is used (also of an item that failed admission) are refused. */
export const saveView =
  (id: string, name: string, params: Params): Operation =>
  (current) => {
    const text = cleaned(name);
    const members = membersOf(params);
    const refused = nameProblem(current, text) ?? tooLong(members) ?? (current.stored.some((item) => isObject(item) && item.id === id) ? REFUSED.id : undefined);
    return refused ?? make(current.carried, [...current.stored, { id, name: text, ...members }]);
  };

/** Writes the name of a view as it is NOW and nothing else; the view's own name in another case is fine. A view another window took out is refused and never brought back. Nothing to change: `current` itself. */
export const renameView =
  (id: string, name: string): Operation =>
  (current) => {
    const view = current.views.find((candidate) => candidate.id === id);
    const text = cleaned(name);
    if (view === undefined) {
      return REFUSED.view;
    }

    return text === view.name ? current : (nameProblem(current, text, id) ?? make(current.carried, current.stored.map((item) => (item === view.stored ? { ...view.stored, name: text } : item))));
  };

/** Writes the page's parameters over the ones the view holds (the members of the route, all of them: one the page does not have is taken out) and keeps its name, its id and every member this build does not know. */
export const replaceView =
  (id: string, params: Params): Operation =>
  (current) => {
    const view = current.views.find((candidate) => candidate.id === id);
    const members = membersOf(params);
    if (view === undefined) {
      return REFUSED.view;
    }

    const next = { ...Object.fromEntries(Object.entries(view.stored).filter(([name]) => !CAPTURED.some((known) => known === name))), ...members };
    return tooLong(members) ?? (JSON.stringify(next) === JSON.stringify(view.stored) ? current : make(current.carried, current.stored.map((item) => (item === view.stored ? next : item))));
  };

/** Takes a view out and no other item. Not there (another window took it out): nothing to change. */
export const deleteView =
  (id: string): Operation =>
  (current) => {
    const view = current.views.find((candidate) => candidate.id === id);
    return view === undefined ? current : make(current.carried, current.stored.filter((item) => item !== view.stored));
  };

/** Puts a view on the `way` side of the view the person saw beside it (`schema.ts`, `movedPast`): one place, and no other view moves. Nothing to change when either is gone, or when it is there already: the order the person saw is not assumed. */
export const moveView =
  (id: string, way: Way, next: string): Operation =>
  (current) => {
    const stored = movedPast(current.stored, current.views, id, way, next);
    return stored === undefined ? current : make(current.carried, stored);
  };

/** Every operation: `views.test.ts` makes each over a document full of what the build does not know, and fails when one is added here and not there. */
export const operations = { saveView, renameView, replaceView, deleteView, moveView } as const;

/** A write past the count that makes it no larger is allowed, so that a person can take views out. */
export const refusal = (before: ViewsV1, after: ViewsV1): string | undefined => (after.views.length > VIEW_LIMITS.views && after.views.length > before.views.length ? REFUSED.views : undefined);

const kind: Kind<ViewsV1> = { admit, written: documentOf, refusal, unreadable: UNREADABLE, tooLarge: REFUSED.full };

export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, kind, operation);

/** What a page has of the views: `unreadable` counts the stored items this build cannot read, `sentence` says why none is read, and `loading` holds until the first read answers (a view the route names is not missing yet). */
export type Views = {
  readonly views: readonly View[];
  readonly unreadable: number;
  readonly sentence: string | undefined;
  readonly loading: boolean;
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

export function useViews(plugin: string, enabled = true): Views | undefined {
  const { store, snapshot } = useStored(plugin, VIEWS_KEY, enabled);
  const loading = snapshot.phase === 'loading';
  return useMemo(() => {
    if (store === undefined) {
      return undefined;
    }

    const admitted = admit(snapshot.value);
    const { views, stored } = admitted.kind === 'ready' ? admitted.document : EMPTY;
    return { views, unreadable: stored.length - views.length, sentence: admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : undefined, loading, change: (operation: Operation) => change(store, operation) };
  }, [store, snapshot.value, loading]);
}
