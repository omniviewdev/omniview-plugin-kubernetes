import type { IconName } from '@omniviewdev/kit';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { isObject } from '../../kinds/object';

import { cleaned, isColor, type Color } from './identities';
import { itemsOf, keyOf, ruleOf, type Rule } from './rules';
import { movedPast, readDocument, writable, type Way } from './schema';
import { changeIn, useStored, type Admission, type Kind } from './store';

// The person's folders, `folders.v1`: `{ version: 1, folders: [{ id, name, members: [connection key], color?, icon?, rules?: { mode: 'all', items: [{ field, op, value }] } }] }`, by the rule of `schema.ts` (`rules.ts` says what is unavailable: carried as written, never evaluated, never written over). A name is free text: no contributor is given it and nothing logs it.

export const FOLDERS_KEY = 'folders.v1';
const VERSION = 1;

/** What binds a writer. `members` counts the connections in all the folders together; `rules` and `value` (its characters) are for one folder: with them, 32 folders in the worst case stay under 85% of the cap (`folders.test.ts`; the plan's 16 rules of 256 would not). */
export const FOLDER_LIMITS = { folders: 32, name: 80, members: 1_024, rules: 8, value: 64 } as const;

/** A folder's colors are an avatar's (`COLORS`); its icons are the mock's eight presets, all in the kit's registry. A value this build does not know reads as none and is kept as it was. */
export const ICONS = ['folder', 'boxes', 'server', 'flask-conical', 'shield', 'globe', 'wrench', 'archive'] as const satisfies readonly IconName[];
export type Icon = (typeof ICONS)[number];
const isIcon = (value: unknown): value is Icon => ICONS.some((icon) => icon === value);

/** A folder this build reads; `stored` and `held` are the object and its members as stored, so that a change writes back what it does not know. */
export type Folder = {
  readonly id: string;
  readonly name: string;
  readonly members: ReadonlySet<string>;
  readonly color?: Color | undefined;
  readonly icon?: Icon | undefined;
  /** Whether its card on the home page is collapsed (`collapsed: true`; any other value reads as open and is kept as it was). */
  readonly collapsed?: true | undefined;
  readonly stored: Readonly<Record<string, unknown>>;
  readonly held: readonly unknown[];
  /** The `items` of `rules` as stored (none: no rules), or `undefined` when `rules` is not `{ mode: 'all', items }`: it is unavailable as a whole, carried as written, never evaluated (not known) and never written over. */
  readonly rules: readonly unknown[] | undefined;
};

export type FoldersV1 = {
  /** The `folders` member as stored: an item this build cannot read (no object, no id, a name with no text, no list of members, a second folder of one id) stays where it was, and is unavailable. */
  readonly stored: readonly unknown[];
  readonly folders: readonly Folder[];
  readonly carried: Readonly<Record<string, unknown>>;
};

function make(carried: Readonly<Record<string, unknown>>, stored: readonly unknown[]): FoldersV1 {
  const folders = new Map<string, Folder>();
  for (const item of stored) {
    if (!isObject(item)) {
      continue;
    }

    const { id, name, members } = item;
    if (typeof id === 'string' && id !== '' && !folders.has(id) && typeof name === 'string' && cleaned(name) !== '' && Array.isArray(members)) {
      folders.set(id, { id, name: cleaned(name), members: new Set(members.filter((key) => typeof key === 'string' && key !== '')), color: isColor(item.color) ? item.color : undefined, icon: isIcon(item.icon) ? item.icon : undefined, collapsed: item.collapsed === true ? true : undefined, stored: item, held: members, rules: itemsOf(item.rules) });
    }
  }

  return { stored, folders: [...folders.values()], carried };
}

export const EMPTY: FoldersV1 = make({}, []);

export function admit(value: unknown): Admission<FoldersV1> {
  const read = readDocument(value, 'folders', VERSION);
  return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved folders were written by a newer version of this plugin, so they are not shown and cannot be changed here.',
  malformed: 'Your saved folders could not be read, so they are not shown and cannot be changed.',
};

export const REFUSED = {
  key: 'That connection cannot be put in a folder.',
  folder: 'That folder is not available.',
  id: 'That folder could not be made. Try again.',
  name: `A folder needs a name of 1 to ${FOLDER_LIMITS.name} characters.`,
  duplicate: 'A folder with that name already exists.',
  folders: `You can have at most ${FOLDER_LIMITS.folders} folders. Remove one to make room.`,
  members: `Your folders hold ${FOLDER_LIMITS.members.toLocaleString('en-US')} connections in all, which is the most. Take a connection out of a folder to make room.`,
  full: 'Your saved folders are full. Remove a folder, or take connections out of one, to make room.',
  rule: `A rule needs a field and an operator from the lists, and a value of 1 to ${FOLDER_LIMITS.value} characters.`,
  rules: `A folder can have at most ${FOLDER_LIMITS.rules} rules. Remove one to make room.`,
  locked: 'The saved rules of this folder could not be read, so they cannot be changed here.',
} as const;

export const documentOf = ({ stored, carried }: FoldersV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, folders: stored });

/** What an operation answers: the folders it makes (`current` itself when there is nothing to change), or the sentence of why not. */
export type Operation = (current: FoldersV1) => FoldersV1 | string;

/** Why a folder (`own`, where it is one that is there) cannot be named `text` (cleaned): no text or too long, or another folder has the name, without regard to case. */
const nameProblem = (current: FoldersV1, text: string, own?: string): string | undefined =>
  text === '' || text.length > FOLDER_LIMITS.name ? REFUSED.name : current.folders.some((folder) => folder.id !== own && folder.name.toLowerCase() === text.toLowerCase()) ? REFUSED.duplicate : undefined;

/** A name another folder has (without regard to case) and an id that is already used are refused; `member`, when given, is in the new folder, in one change. */
export const createFolder =
  (id: string, name: string, member?: string): Operation =>
  (current) => {
    const text = cleaned(name);
    const refused = nameProblem(current, text);
    if (refused !== undefined) {
      return refused;
    }

    if (current.stored.some((item) => isObject(item) && item.id === id)) {
      return REFUSED.id;
    }

    return member !== undefined && !writable(member) ? REFUSED.key : make(current.carried, [...current.stored, { id, name: text, members: member === undefined ? [] : [member] }]);
  };

export const setMember =
  (id: string, key: string, member: boolean): Operation =>
  (current) => {
    const folder = current.folders.find((candidate) => candidate.id === id);
    if (folder === undefined) {
      return REFUSED.folder;
    }

    if (folder.members.has(key) === member) {
      return current;
    }

    const held = member ? [...folder.held, key] : folder.held.filter((item) => item !== key);
    return member && !writable(key) ? REFUSED.key : make(current.carried, current.stored.map((item) => (item === folder.stored ? { ...folder.stored, members: held } : item)));
  };

/** What the person changed of a folder: only the fields named are written (`null`: the default), and the members and the rules are the ones put in and the ones taken out, never the whole set, so that two windows that change different ones both keep theirs. */
export type Patch = { readonly name?: string; readonly color?: Color | null; readonly icon?: Icon | null; readonly collapsed?: true | null; readonly add?: readonly string[]; readonly remove?: readonly string[]; readonly rules?: { readonly add?: readonly unknown[]; readonly remove?: readonly unknown[] } };

/** Writes the fields `patch` names of a folder as it is NOW, and leaves every other member as stored. A folder another window took out is refused and never brought back. Nothing to change: `current` itself. */
export const editFolder =
  (id: string, patch: Patch): Operation =>
  (current) => {
    const folder = current.folders.find((candidate) => candidate.id === id);
    if (folder === undefined) {
      return REFUSED.folder;
    }

    const { add = [], remove = [] } = patch;
    const name = patch.name === undefined ? undefined : cleaned(patch.name);
    const refused = name === undefined || name === folder.name ? undefined : nameProblem(current, name, id);
    if (refused !== undefined || add.some((key) => !folder.members.has(key) && !writable(key))) {
      return refused ?? REFUSED.key;
    }

    const { add: more = [], remove: less = [] } = patch.rules ?? {};
    if (patch.rules !== undefined && (folder.rules === undefined || more.some((item) => (ruleOf(item)?.value.length ?? Infinity) > FOLDER_LIMITS.value))) {
      return folder.rules === undefined ? REFUSED.locked : REFUSED.rule;
    }

    const gone = new Set<unknown>(remove);
    const kept = (folder.rules ?? []).filter((item) => !less.some((other) => keyOf(other) === keyOf(item)));
    const items = patch.rules === undefined ? undefined : [...new Map([...kept, ...more].map((item): [string, unknown] => [keyOf(item), item])).values()];
    const rules = items === undefined ? undefined : items.length === 0 && folder.stored.rules === undefined ? null : { ...(isObject(folder.stored.rules) ? folder.stored.rules : {}), mode: 'all', items };
    const next: Record<string, unknown> = { ...folder.stored, members: [...folder.held.filter((item) => !gone.has(item)), ...new Set(add.filter((key) => !folder.members.has(key)))] };
    for (const [member, value] of Object.entries({ name, color: patch.color, icon: patch.icon, collapsed: patch.collapsed, rules })) {
      if (value === null) {
        delete next[member];
      } else if (value !== undefined) {
        next[member] = value;
      }
    }

    return JSON.stringify(next) === JSON.stringify(folder.stored) ? current : make(current.carried, current.stored.map((item) => (item === folder.stored ? next : item)));
  };

/** Takes a folder out and no connection with it. Not there (another window took it out): nothing to change. */
export const deleteFolder =
  (id: string): Operation =>
  (current) => {
    const folder = current.folders.find((candidate) => candidate.id === id);
    return folder === undefined ? current : make(current.carried, current.stored.filter((item) => item !== folder.stored));
  };

/** Puts a folder on the `way` side of the folder the person saw beside it (`schema.ts`, `movedPast`): one place, and no other folder moves. Nothing to change when either is gone, or when it is there already: the order the person saw is not assumed. */
export const moveFolder =
  (id: string, way: Way, next: string): Operation =>
  (current) => {
    const stored = movedPast(current.stored, current.folders, id, way, next);
    return stored === undefined ? current : make(current.carried, stored);
  };

/** A whole folder an import makes: its members, look and rules (`rules` are its items; none: it has no `rules`). */
export type Made = { readonly id: string; readonly name: string; readonly members: readonly string[]; readonly color?: Color | undefined; readonly icon?: Icon | undefined; readonly collapsed?: true | undefined; readonly rules?: readonly Rule[] | undefined };

/** Adds whole folders after the ones there, in this order and in one write. One whose name another folder has, without regard to case, is not added and adds nothing to that folder. Nothing to add: `current` itself. */
export const addFolders =
  (made: readonly Made[]): Operation =>
  (current) => {
    const names = new Set(current.folders.map(({ name }) => name.toLowerCase()));
    const fresh: Made[] = [];
    for (const folder of made) {
      if (!names.has(folder.name.toLowerCase())) {
        names.add(folder.name.toLowerCase());
        fresh.push(folder);
      }
    }

    if (fresh.length === 0) {
      return current;
    }

    const items = fresh.map(({ id, name, members, color, icon, collapsed, rules = [] }) => ({ id, name, members: [...new Set(members)], ...(color && { color }), ...(icon && { icon }), ...(collapsed && { collapsed }), ...(rules.length > 0 && { rules: { mode: 'all', items: rules } }) }));
    return fresh.some(({ members }) => !members.every(writable)) ? REFUSED.key : make(current.carried, [...current.stored, ...items]);
  };

/** Every operation: `folders.test.ts` makes each over a document full of what the build does not know, and fails when one is added here and not there. */
export const operations = { createFolder, setMember, editFolder, deleteFolder, moveFolder, addFolders } as const;

export const memberships = ({ folders }: FoldersV1): number => folders.reduce((sum, folder) => sum + folder.members.size, 0);

const ruleCount = (folder: Folder | undefined): number => folder?.rules?.length ?? 0;

/** A write past a limit that makes it no larger than it was is allowed, so that a person can take things out. */
export const refusal = (before: FoldersV1, after: FoldersV1): string | undefined =>
  after.folders.length > FOLDER_LIMITS.folders && after.folders.length > before.folders.length ? REFUSED.folders : memberships(after) > FOLDER_LIMITS.members && memberships(after) > memberships(before) ? REFUSED.members : after.folders.some((folder) => ruleCount(folder) > FOLDER_LIMITS.rules && ruleCount(folder) > ruleCount(before.folders.find((was) => was.id === folder.id))) ? REFUSED.rules : undefined;

const kind: Kind<FoldersV1> = { admit, written: documentOf, refusal, unreadable: UNREADABLE, tooLarge: REFUSED.full };

export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, kind, operation);

/** What a page has of the folders: `unreadable` counts the stored items this build cannot read, `sentence` says why none is read (a later version, or not this shape), and `loading` holds until the first read answers, while a folder the route names is not missing yet. */
export type Folders = {
  readonly folders: readonly Folder[];
  readonly unreadable: number;
  readonly sentence: string | undefined;
  readonly loading: boolean;
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

export function useFolders(plugin: string, enabled = true): Folders | undefined {
  const { store, snapshot } = useStored(plugin, FOLDERS_KEY, enabled);
  const loading = snapshot.phase === 'loading';
  return useMemo(() => {
    if (store === undefined) {
      return undefined;
    }

    const admitted = admit(snapshot.value);
    const { folders, stored } = admitted.kind === 'ready' ? admitted.document : EMPTY;
    return { folders, unreadable: stored.length - folders.length, sentence: admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : undefined, loading, change: (operation: Operation) => change(store, operation) };
  }, [store, snapshot.value, loading]);
}
