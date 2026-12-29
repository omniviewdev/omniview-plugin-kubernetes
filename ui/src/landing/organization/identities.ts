import type { DataColor, SwatchOption } from '@omniviewdev/kit';
import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { isObject } from '../../kinds/object';
import { bytesOf, readRecordDocument } from '../../saved/document';
import { changeIn, SENTENCES, useStored, type Admission, type Kind } from '../../saved/store';

import type { Environment } from './environments';
import { LIMITS } from './schema';

// What the person says of each connection that a kubeconfig cannot: tags, a note and the environment it is (`environments.ts`), and the color it had before the host kept one (`colors.ts`), under their own key (`organization.v1` cannot hold them: `schema.ts`). It is the person's free text: nothing of it is given to another
// plugin or logged. It keeps the rule of `schema.ts`: reading is shape (an entry too: one that cannot be read is carried as it was and never written over), writing is limits, and what is not known is carried at every depth.
//
//   { "version": 1, "entries": { "<connection key>": { "tags": ["prod", "team-payments"], "note": "…", "color": "purple", "environment": "production" } } }

/** The key of the plugin's saved data that holds the document. */
export const IDENTITIES_KEY = 'identities.v1';

const VERSION = 1;

/** The colors of a folder, and of a connection before the host kept its color: the names of the kit's data palette (a test holds the list to it), never CSS. */
export const COLORS = ['blue', 'green', 'amber', 'red', 'purple', 'cyan', 'gray'] as const satisfies readonly DataColor[];

export type Color = (typeof COLORS)[number];

export const isColor = (value: unknown): value is Color => COLORS.some((color) => color === value);

/** What chooses the color of a folder: each of `COLORS`, named. */
export const SWATCHES: readonly SwatchOption[] = COLORS.map((color) => ({ color, label: `${color.charAt(0).toUpperCase()}${color.slice(1)}` }));

/** What binds a WRITER and never a reader (one that makes none of them larger than it was is allowed): the plan's and the mock's numbers. The size has no limit of its own: the host refuses a value over 512 KiB (`REFUSED.full`). */
export const IDENTITY_LIMITS = { entries: 1_024, tags: 16, tag: 64, note: 512 } as const;

/** What the editor of a connection's tags, note and environment is called, and the row of the connection's page that opens it. */
export const SHEET_TITLE = 'Tags and note';

/** What one connection's entry says, as this build reads it: its tags in order, its note (none when empty), the color an earlier version gave it and the id of its environment as stored, whether this build knows it or not (none when not set). */
export type Identity = {
  readonly tags: readonly string[];
  readonly note: string | undefined;
  readonly color: Color | undefined;
  readonly environment?: string | undefined;
};

/** What the host drops from the text it shows (`ui-next/shell/core/fields/text.ts`): control, format (bidirectional overrides, zero width, tags) and private-use characters and lone surrogates; but not ZWNJ and ZWJ, which Persian and emoji sequences are spelled with. */
const DROPPED = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;

/** Text as the host cleans the text it shows, in one form (NFC): runs of white space are one space, what is dropped is gone, trimmed. */
export const cleaned = (text: string): string => text.normalize('NFC').replace(/\s+/g, ' ').replace(DROPPED, '').replace(/ {2,}/g, ' ').trim();

/** Two tags are one tag when they differ only in case (or in how an accent is spelled): the case is kept for display and never compared. */
const sameTag = (a: string, b: string): boolean => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

/** An item of a stored `tags` list that this build reads as a tag: text with something in it. The others keep their place and are no tag. */
const isTag = (item: unknown): item is string => typeof item === 'string' && cleaned(item) !== '';

function identityOf(entry: unknown): Identity | undefined {
  if (!isObject(entry)) {
    return undefined;
  }

  const { tags = [], note, color, environment } = entry;
  if (!Array.isArray(tags) || (note !== undefined && typeof note !== 'string') || (color !== undefined && typeof color !== 'string') || (environment !== undefined && typeof environment !== 'string')) {
    return undefined;
  }

  return { tags: tags.filter(isTag), note: note === '' ? undefined : note, color: isColor(color) ? color : undefined, environment: environment === '' ? undefined : environment };
}

export type IdentitiesV1 = {
  readonly version: typeof VERSION;
  /** The `entries` member as it was read: each connection's entry as stored, whether this build reads it or not. */
  readonly stored: Readonly<Record<string, unknown>>;
  /** What each connection's entry says, for the entries this build reads. */
  readonly identities: ReadonlyMap<string, Identity>;
  /** The members of the document that this build has no meaning for, as they were read. */
  readonly carried: Readonly<Record<string, unknown>>;
};

function make(carried: Readonly<Record<string, unknown>>, stored: Readonly<Record<string, unknown>>): IdentitiesV1 {
  const identities = new Map<string, Identity>();
  for (const [key, entry] of Object.entries(stored)) {
    const identity = identityOf(entry);
    if (identity !== undefined) {
      identities.set(key, identity);
    }
  }

  return { version: VERSION, stored, identities, carried };
}

export const EMPTY: IdentitiesV1 = make({}, {});

/** What admission makes of a stored value (`readRecordDocument`): the identities, or the reason they are not read (and so never written over). */
export function admit(value: unknown): Admission<IdentitiesV1> {
  const read = readRecordDocument(value, 'entries', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  return { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

/** What the pages say when they cannot change what is stored: one sentence for each reason it could not be read. */
export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Saved tags and notes are from a newer version.',
  malformed: 'Saved tags and notes cannot be read. Reset to continue.',
};

/** What a write says when a limit or a rule refuses it. */
export const REFUSED = {
  key: 'Tags cannot be saved for that connection.',
  entry: 'The tags and note of this connection cannot be read.',
  tags: `A connection can have at most ${IDENTITY_LIMITS.tags} tags.`,
  tag: `A tag can have at most ${IDENTITY_LIMITS.tag} characters.`,
  duplicate: 'That tag is already there.',
  note: `A note can have at most ${IDENTITY_LIMITS.note} characters.`,
  entries: `Tags and notes can be saved for at most ${IDENTITY_LIMITS.entries.toLocaleString('en-US')} connections.`,
  full: 'Tags and notes are too large to save. Remove a note or tags.',
} as const;

/** The JSON that the store holds for the identities: the members of a later slice as they were read, the version and the entries as they were read and changed. */
export const documentOf = ({ stored, carried }: IdentitiesV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, entries: stored });

/** What an operation answers: the document it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: IdentitiesV1) => IdentitiesV1 | string;

/** The document with one connection's entry as `apply` leaves it (given a copy of the entry as stored); an entry with nothing left is taken out. The key must be one a writer may write, and an entry that is stored and not read is never written over. */
function changed(current: IdentitiesV1, key: string, apply: (entry: Record<string, unknown>) => void): IdentitiesV1 | string {
  if (key === '' || bytesOf(key) - 2 > LIMITS.key) {
    return REFUSED.key;
  }

  const held: unknown = Object.hasOwn(current.stored, key) ? current.stored[key] : undefined;
  if (held !== undefined && !current.identities.has(key)) {
    return REFUSED.entry;
  }

  const entry: Record<string, unknown> = isObject(held) ? { ...held } : {};
  apply(entry);
  const others = Object.entries(current.stored).filter(([other]) => other !== key);
  return make(current.carried, Object.keys(entry).length === 0 ? Object.fromEntries(others) : { ...current.stored, [key]: entry });
}

/** The tags a writer keeps of `wanted`, as `cleaned` makes them: an empty one goes, of two that differ only in case the first stays, and a tag stored as it is stays whatever its text (so that the others can change); a new tag over its limit is a sentence. */
function tidy(was: readonly string[], wanted: readonly string[]): string[] | string {
  const kept: string[] = [];
  for (const tag of wanted) {
    const text = was.includes(tag) ? tag : cleaned(tag);
    if (text.length > IDENTITY_LIMITS.tag && !was.includes(text)) {
      return REFUSED.tag;
    }

    if (text !== '' && !kept.some((other) => sameTag(other, text))) {
      kept.push(text);
    }
  }

  return kept;
}

/** What the person changed of one connection: only the fields named are written; a color or an environment of `null` is none. */
export type Patch = { readonly tags?: readonly string[]; readonly note?: string; readonly color?: Color | null; readonly environment?: Environment | null };

/**
 * Writes the fields `patch` names of a connection and leaves every other member of its entry as stored, so that two windows that change different fields of one connection both keep their change. An entry with nothing left is taken out; one
 * with a member this build does not know keeps it. Nothing to change: `current` itself.
 */
export const edit =
  (key: string, patch: Patch): Operation =>
  (current) => {
    const tags = patch.tags === undefined ? undefined : tidy(current.identities.get(key)?.tags ?? [], patch.tags);
    const note = patch.note === undefined ? undefined : cleaned(patch.note);
    if (typeof tags === 'string') {
      return tags;
    }

    if (note !== undefined && note.length > IDENTITY_LIMITS.note) {
      return REFUSED.note;
    }

    const next = changed(current, key, (entry) => {
      const put = (member: string, value: unknown): void => {
        if (value === undefined) {
          delete entry[member];
        } else {
          entry[member] = value;
        }
      };

      if (tags !== undefined) {
        // What the stored list holds that is no tag keeps its place; the tags take the places of the stored tags, in order, and the rest follow.
        const merged: unknown[] = [];
        let at = 0;
        for (const item of Array.isArray(entry.tags) ? (entry.tags as unknown[]) : []) {
          if (!isTag(item)) {
            merged.push(item);
          } else if (at < tags.length) {
            merged.push(tags[at]);
            at += 1;
          }
        }

        merged.push(...tags.slice(at));
        put('tags', merged.length === 0 ? undefined : merged);
      }

      if (note !== undefined) {
        put('note', note === '' ? undefined : note);
      }

      if (patch.color !== undefined) {
        put('color', patch.color ?? undefined);
      }

      if (patch.environment !== undefined) {
        put('environment', patch.environment ?? undefined);
      }
    });
    return typeof next !== 'string' && JSON.stringify(next.stored) === JSON.stringify(current.stored) ? current : next;
  };

/** What a connection's entry holds already, as stored: tags, a note, a color. What this build cannot read counts as held (an entry it cannot read holds all three, a color it does not know is one), so that an import never writes over it. */
export function holds(current: IdentitiesV1, key: string): Readonly<Record<'tags' | 'note' | 'color', boolean>> {
  const entry: unknown = Object.hasOwn(current.stored, key) ? current.stored[key] : undefined;
  const read = current.identities.get(key);
  const unread = entry !== undefined && read === undefined;
  return { tags: unread || (read?.tags.length ?? 0) > 0, note: unread || read?.note !== undefined, color: unread || (isObject(entry) && typeof entry.color === 'string' && entry.color !== '') };
}

/** Writes what another source says of connections (the import's), each field only where the entry holds none (`holds`), by `edit`, whose rules bind it. Nothing to write: `current` itself. */
export const fill =
  (patches: ReadonlyMap<string, Patch>): Operation =>
  (current) => {
    let next: IdentitiesV1 | string = current;
    for (const [key, { tags, note, color }] of patches) {
      const has = holds(current, key);
      const give = { tags: has.tags ? undefined : tags, note: has.note ? undefined : note, color: has.color ? undefined : color };
      next = typeof next === 'string' || Object.values(give).every((value) => value === undefined) ? next : edit(key, give)(next);
    }

    return next;
  };

/** The colors the host was not offered yet (`colors.ts`), by connection. `offered` in an entry is the color that it was: another one, chosen in an earlier version since, is not that one. */
export const unoffered = ({ identities, stored }: IdentitiesV1): ReadonlyMap<string, Color> =>
  new Map([...identities].flatMap(([key, { color }]) => (color === undefined || (stored[key] as { readonly offered?: unknown }).offered === color ? [] : [[key, color] as const])));

/** Marks the colors the host was offered, each where it is still the connection's. The color itself stays: an earlier version of the plugin reads it. */
export const offered =
  (colors: ReadonlyMap<string, Color>): Operation =>
  (current) => {
    const marked = [...unoffered(current)].filter(([key, color]) => colors.get(key) === color);
    return marked.length === 0 ? current : make(current.carried, { ...current.stored, ...Object.fromEntries(marked.map(([key, color]) => [key, { ...(current.stored[key] as object), offered: color }])) });
  };

/** Every operation, by name: `identities.test.ts` makes each over a document full of what this build does not know, and fails when one is added here and not there. */
export const operations = { edit, fill, offered } as const;

/** The tags with one more, as a writer keeps the text (`cleaned`): the list itself when there is nothing to add, else the sentence of why it cannot be added (there already, or one too many). The editor uses it for a tag typed. */
export function withTag(tags: readonly string[], text: string): readonly string[] | string {
  const tag = cleaned(text);
  if (tag === '') {
    return tags;
  }

  if (tags.some((other) => sameTag(other, tag))) {
    return REFUSED.duplicate;
  }

  return tags.length >= IDENTITY_LIMITS.tags ? REFUSED.tags : [...tags, tag];
}

/** Whether a write may be made: the counts bind the WRITER. One that makes the connections with an entry, or the tags of one, pass their limit and makes it larger than it was is refused; one that makes neither larger is allowed, so that a person can get out of a document a limit was passed in. */
export function refusal(before: IdentitiesV1, after: IdentitiesV1): string | undefined {
  const entries = Object.keys(after.stored).length;
  if (entries > IDENTITY_LIMITS.entries && entries > Object.keys(before.stored).length) {
    return REFUSED.entries;
  }

  for (const [key, { tags }] of after.identities) {
    if (tags.length > IDENTITY_LIMITS.tags && tags.length > (before.identities.get(key)?.tags.length ?? 0)) {
      return REFUSED.tags;
    }
  }

  return undefined;
}

const kind: Kind<IdentitiesV1> = { admit, written: documentOf, refusal, unreadable: UNREADABLE, tooLarge: REFUSED.full };

/** A change of the identities (`changeIn`): an operation applied to what the host holds NOW and written by compare-and-swap. Answers the sentence of why not, or nothing when it came to be. */
export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, kind, operation);

/** What a page has of the identities. */
export type Identities = {
  /** What each connection's entry says, by key, for the entries this build reads. None while the first read has not answered, and none when what is stored is not read. */
  readonly entries: ReadonlyMap<string, Identity>;
  /** What each connection's entry says once the key has been READ and can be read: none until then (the first read has not answered) and none while it cannot be. No tag is known before that, so no rule that reads one is true or false (`rules.ts`). */
  readonly known: ReadonlyMap<string, Identity> | undefined;
  /** The one sentence a page tells when what is stored is not read (a later version, or not the shape of this version). */
  readonly sentence: string | undefined;
  /** Why the tags of a connection cannot be edited now: what is stored is not read, or its own entry is not. Nothing when they can. */
  readonly unavailable: (key: string) => string | undefined;
  /** Reads the key once more when the store has not answered or its last read failed, and says why what the page shows cannot be taken for what is stored: nothing when it can. */
  readonly settle: () => Promise<string | undefined>;
  /** Applies an operation to what the host holds and saves it: answers the sentence of why not, or nothing when it came to be. */
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

async function settle(store: PluginData): Promise<string | undefined> {
  if (store.getSnapshot().phase !== 'ready') {
    await store.refresh();
  }

  const { phase } = store.getSnapshot();
  return phase === 'ready' ? undefined : phase === 'loading' ? SENTENCES.reading : SENTENCES.unread;
}

/** The identities of this plugin's connections, from the host's saved data and followed across windows, or nothing where the host has no `pluginData` (or the caller is not `enabled`: a page that does not read the key subscribes to nothing): then the pages draw no control of them. */
export function useIdentities(plugin: string, enabled = true): Identities | undefined {
  const { store, snapshot } = useStored(plugin, IDENTITIES_KEY, enabled);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  return useMemo(() => {
    if (store === undefined) {
      return undefined;
    }

    const { identities, stored } = admitted.kind === 'ready' ? admitted.document : EMPTY;
    const sentence = admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : undefined;
    return {
      entries: identities,
      known: snapshot.phase === 'ready' && admitted.kind === 'ready' ? identities : undefined,
      sentence,
      unavailable: (key: string) => sentence ?? (Object.hasOwn(stored, key) && !identities.has(key) ? REFUSED.entry : undefined),
      settle: () => settle(store),
      change: (operation: Operation) => change(store, operation),
    };
  }, [store, admitted, snapshot.phase]);
}
