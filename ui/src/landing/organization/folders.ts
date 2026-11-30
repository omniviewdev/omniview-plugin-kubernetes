import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { isObject } from '../../kinds/object';

import { cleaned } from './identities';
import { readDocument, writable } from './schema';
import { changeIn, useStored, type Admission, type Kind } from './store';

// The person's folders, `folders.v1`: `{ version: 1, folders: [{ id, name, members: [connection key] }] }`, by the rule of `schema.ts`. A name is free text: no contributor is given it and nothing logs it.

export const FOLDERS_KEY = 'folders.v1';
const VERSION = 1;

/** What binds a writer. `members` counts the connections in all the folders together; the size has no limit of its own (the worst case is far under the host's). */
export const FOLDER_LIMITS = { folders: 32, name: 80, members: 1_024 } as const;

/** A folder this build reads; `stored` and `held` are the object and its members as stored, so that a change writes back what it does not know. */
export type Folder = {
  readonly id: string;
  readonly name: string;
  readonly members: ReadonlySet<string>;
  readonly stored: Readonly<Record<string, unknown>>;
  readonly held: readonly unknown[];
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
      folders.set(id, { id, name: cleaned(name), members: new Set(members.filter((key) => typeof key === 'string' && key !== '')), stored: item, held: members });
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
} as const;

export const documentOf = ({ stored, carried }: FoldersV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, folders: stored });

/** What an operation answers: the folders it makes (`current` itself when there is nothing to change), or the sentence of why not. */
export type Operation = (current: FoldersV1) => FoldersV1 | string;

/** A name another folder has (without regard to case) and an id that is already used are refused; `member`, when given, is in the new folder, in one change. */
export const createFolder =
  (id: string, name: string, member?: string): Operation =>
  (current) => {
    const text = cleaned(name);
    if (text === '' || text.length > FOLDER_LIMITS.name) {
      return REFUSED.name;
    }

    if (current.folders.some((folder) => folder.name.toLowerCase() === text.toLowerCase())) {
      return REFUSED.duplicate;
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

/** Every operation: `folders.test.ts` makes each over a document full of what the build does not know, and fails when one is added here and not there. */
export const operations = { createFolder, setMember } as const;

export const memberships = ({ folders }: FoldersV1): number => folders.reduce((sum, folder) => sum + folder.members.size, 0);

/** A write past a limit that makes it no larger than it was is allowed, so that a person can take things out. */
export const refusal = (before: FoldersV1, after: FoldersV1): string | undefined =>
  after.folders.length > FOLDER_LIMITS.folders && after.folders.length > before.folders.length ? REFUSED.folders : memberships(after) > FOLDER_LIMITS.members && memberships(after) > memberships(before) ? REFUSED.members : undefined;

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
