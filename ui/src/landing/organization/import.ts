import { useConnections, type PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { connectionName, type Nameable } from '../../connection';
import { isObject } from '../../kinds/object';

import { admit as admitIdentities, change as changeIdentities, cleaned, fill, holds, IDENTITIES_KEY, IDENTITY_LIMITS, REFUSED as TAGS_REFUSED, type Color, type IdentitiesV1, type Patch } from './identities';
import { admit, change as changeRecord, dismiss, MIGRATION_KEY, recorded, type MigrationV1 } from './migration';
import { admit as admitRecent, change as changeRecent, merge, RECENT_KEY, RECENT_LIMITS, type RecentV1 } from './recent';
import { LIMITS, ORGANIZATION_KEY, pinAll, REFUSED } from './schema';
import { useAnswered, useOrganization, useStored, type Organization } from './store';

// The import from the previous version (`docs/status/LK16-design-k8s.md`): its pins and what it kept of each connection (tags, description as a note, avatar color, last opening), each kind one more list of `Old`, `Plan` and `run`. The previous version names a connection by its kubeconfig CONTEXT NAME,
// never a key here (`<slug>-<10 hex>`, `pkg/connid`): each is looked up, exactly, in the `data.context` of the plugin's own connections and is applied only when ONE has it. The previous keys are only READ (`useImport` keeps their snapshots, never their stores); the record holds old ids and nothing the person wrote.

/** The previous version's keys: the pins, the overrides of each connection (its tags, description and avatar color are all that is taken) and the recent connections. */
export const LEGACY_PINS = 'cluster_favorites';
const [LEGACY_OVERRIDES, LEGACY_RECENT] = ['cluster_overrides', 'cluster_recent'];
/** The kinds of a plan, which are the marks of the record, in the order an import writes them. */
export const MARKS = ['pin', 'tags', 'note', 'color', 'recent'] as const;
const KEYS = [ORGANIZATION_KEY, MIGRATION_KEY, IDENTITIES_KEY, RECENT_KEY];

/** The old key's value as a list of old ids, each once, in order. What is not stored, not JSON (the store then holds no value), or not a list of text holds none: nothing to import, never an error. */
export const legacyIds = (value: unknown): readonly string[] => (Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id !== ''))] : []);

/** What the previous version said, as it wrote it: the old ids it pinned and, for each other kind, the old ids it says something of, with what. Nothing is cleaned or limited here. */
export type Old = {
  readonly pins: readonly string[];
  readonly tags: ReadonlyArray<readonly [string, readonly string[]]>;
  readonly notes: ReadonlyArray<readonly [string, string]>;
  readonly colors: ReadonlyArray<readonly [string, string]>;
  readonly recent: ReadonlyArray<readonly [string, number]>;
};

/**
 * `Old` from the three previous values as the host holds them: anything, or nothing; never throws. Of an override only its tags (the texts among them), description and avatar color are read, never its name, its avatar image or its metric, node shell and debug settings, in one pass
 * over the entries whatever one embeds. A recent entry says `lastAccessed` when that is a time in milliseconds (from 2015 on, so not seconds taken for them, and not after `now`); `accessCount` is not read.
 */
export function legacy(pins: unknown, overrides: unknown, recent: unknown, now: number = Date.now()): Old {
  const rows = (value: unknown) => (isObject(value) ? Object.entries(value).flatMap(([id, row]) => (id !== '' && isObject(row) ? [[id, row] as const] : [])) : []);
  const told = rows(overrides);
  return {
    pins: legacyIds(pins),
    tags: told.flatMap(([id, { tags }]) => {
      const texts = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : [];
      return texts.length === 0 ? [] : [[id, texts] as const];
    }),
    notes: told.flatMap(([id, { description }]) => (typeof description === 'string' && description !== '' ? [[id, description] as const] : [])),
    colors: told.flatMap(([id, { avatarColor }]) => (typeof avatarColor === 'string' && avatarColor !== '' ? [[id, avatarColor] as const] : [])),
    recent: rows(recent).flatMap(([id, { lastAccessed: at }]) => (typeof at === 'number' && at >= Date.UTC(2015, 0, 1) && at <= now ? [[id, at] as const] : [])),
  };
}

/** The previous version's ten swatches (by hex, as it wrote them) and what each comes to: the color of this palette that it is or is the closest to, and the words the sheet says it in (none for pink and brown). A key is upper case, so never a name an object has of its own. */
const SWATCH: Partial<Record<string, readonly [Color | undefined, string]>> = {
  '#2196F3': ['blue', 'Blue'], '#4CAF50': ['green', 'Green'], '#F44336': ['red', 'Red'], '#9C27B0': ['purple', 'Purple'], '#E91E63': [undefined, 'Pink'], '#795548': [undefined, 'Brown'],
  '#FF9800': ['amber', 'Amber, the closest colour to Orange'], '#FFC107': ['amber', 'Amber, the closest colour to Yellow'], '#009688': ['cyan', 'Cyan, the closest colour to Teal'], '#607D8B': ['gray', 'Gray, the closest colour to Slate'],
};

/** The tags of one old override as this build keeps them, whole and in order: each `cleaned`; one empty then, or over a tag's limit, is left out and never cut; of two that differ only in case the first stays; past a connection's limit the rest are left out. Why, as counts. */
function tagsOf(raw: readonly string[]): { readonly kept: string[]; readonly why: string | undefined } {
  const kept: string[] = [];
  const seen = new Set<string>();
  let [empty, long, past] = [0, 0, 0];
  for (const tag of raw.map(cleaned)) {
    if (tag === '') { empty += 1; } else if (tag.length > IDENTITY_LIMITS.tag) { long += 1; } else if (!seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      if (kept.length < IDENTITY_LIMITS.tags) { kept.push(tag); } else { past += 1; }
    }
  }

  const said = ([[empty, 'empty'], [long, `over ${String(IDENTITY_LIMITS.tag)} characters`], [past, `past the ${String(IDENTITY_LIMITS.tags)} a connection can have`]] as const).filter(([count]) => count > 0).map(([count, what]) => `${String(count)} ${what}`);
  return { kept, why: said.length === 0 ? undefined : `Left out of the tags: ${said.join(', ')}.` };
}

/** An old id that one connection answers to: the connection's key, and the name the pages call it. */
export type Found = { readonly id: string; readonly key: string; readonly name: string };

/** One kind of a plan: what is added (with the value written and the words the sheet says it in), what the connection has already (kept as it is, and recorded), and what is left out, with why. */
export type Part<V = undefined> = {
  readonly add: Array<Found & { readonly value: V; readonly text?: string | undefined }>;
  readonly kept: Found[];
  readonly left: Array<Found & { readonly text: string }>;
};

/** What an import would do now. */
export type Plan = {
  readonly pin: Part;
  readonly tags: Part<readonly string[]>;
  readonly note: Part<string>;
  readonly color: Part<Color>;
  readonly recent: Part<number>;
  /** Old ids that no connection listed has as its context, and that two or more have (applied to none). */
  readonly none: readonly string[];
  readonly many: readonly string[];
  /** How many old ids were read, done or not. */
  readonly read: number;
  /** The previous keys that could not be read, by what the sheet calls them: nothing of them is imported, and the record is not dated, so that the offer can return. */
  readonly unread: readonly string[];
};

/** What is here now, as the host holds it. */
export type Held = { readonly pins: readonly string[]; readonly identities: IdentitiesV1; readonly recent: RecentV1 };

const part = <V = undefined>(): Part<V> => ({ add: [], kept: [], left: [] });

/** The plan for what the previous version said (`old`), over the connections `listed` now and what `now` holds: what the record holds for an old id and a kind is done, and is nowhere in the plan. What a connection has already wins, field by field. */
export function planOf(old: Old, listed: ReadonlyArray<Nameable & { readonly id: string }>, now: Held, record: MigrationV1, unread: readonly string[] = []): Plan {
  const byContext = new Map<string, Array<(typeof listed)[number]>>();
  for (const connection of listed) {
    const context = connection.data?.context;
    if (typeof context === 'string') {
      byContext.set(context, [...(byContext.get(context) ?? []), connection]);
    }
  }

  const [pin, tags, note, color, recent] = [part(), part<readonly string[]>(), part<string>(), part<Color>(), part<number>()];
  const [seen, none, many] = [new Set<string>(), new Set<string>(), new Set<string>()];
  const each = <X>(mark: string, rows: ReadonlyArray<readonly [string, X]>, visit: (one: Found, x: X) => void): void => {
    for (const [id, x] of rows) {
      seen.add(id);
      const found = byContext.get(id) ?? [];
      if (record.marks.get(id)?.includes(mark) !== true) {
        if (found.length === 1) { visit({ id, key: found[0].id, name: connectionName(found[0], listed) }, x); } else { (found.length === 0 ? none : many).add(id); }
      }
    }
  };
  // A connection with no entry among the identities takes a place of the 1,024 when it is given its first field.
  const entried = new Set(Object.keys(now.identities.stored));
  const give = <V>(to: Part<V>, one: Found, value: V, text?: string): void => {
    if (entried.has(one.key) || entried.size < IDENTITY_LIMITS.entries) { entried.add(one.key); to.add.push({ ...one, value, text }); } else { to.left.push({ ...one, text: TAGS_REFUSED.entries }); }
  };
  const has = (one: Found) => holds(now.identities, one.key);
  // What the connection has is kept as it is: an entry this build cannot read is never written over, and is listed as that, not as what the person has.
  const keep = (to: Part<unknown>, one: Found) => (Object.hasOwn(now.identities.stored, one.key) && !now.identities.identities.has(one.key) ? to.left.push({ ...one, text: TAGS_REFUSED.entry }) : to.kept.push(one));
  const pinned = new Set(now.pins);

  each('pin', old.pins.map((id) => [id, null] as const), (one) => {
    if (pinned.has(one.key)) {
      pin.kept.push(one);
    } else if (pin.add.length < LIMITS.pins - now.pins.length) {
      pin.add.push({ ...one, value: undefined });
    } else {
      pin.left.push({ ...one, text: REFUSED.pins });
    }
  });
  each('tags', old.tags, (one, raw) => {
    if (has(one).tags) { keep(tags, one); return; }
    const { kept, why } = tagsOf(raw);
    if (kept.length > 0) { give(tags, one, kept, kept.join(', ')); }
    if (why !== undefined) { tags.left.push({ ...one, text: why }); }
  });
  each('note', old.notes, (one, raw) => {
    if (has(one).note) { keep(note, one); return; }
    const text = cleaned(raw);
    if (text.length > IDENTITY_LIMITS.note) {
      note.left.push({ ...one, text: `The note has ${String(text.length)} characters, and at most ${String(IDENTITY_LIMITS.note)} are kept: it is not cut.` });
    } else if (text !== '') {
      give(note, one, text, text);
    }
  });
  each('color', old.colors, (one, raw) => {
    const [to, words = 'This colour'] = SWATCH[raw.toUpperCase()] ?? [];
    if (has(one).color) {
      keep(color, one);
    } else if (to === undefined) {
      color.left.push({ ...one, text: `${words} has no match among the colours here.` });
    } else {
      give(color, one, to, words);
    }
  });

  const logged = new Set(now.recent.entries.map(({ key }) => key));
  each('recent', old.recent, (one, at) => { if (logged.has(one.key)) { recent.kept.push(one); } else { recent.add.push({ ...one, value: at }); } });
  // What the person holds is never pushed out of the log: what is offered takes the places that are free, the newest first.
  recent.add.sort((a, b) => b.value - a.value);
  recent.left.push(...recent.add.splice(Math.max(0, RECENT_LIMITS.entries - logged.size)).map((one) => ({ ...one, text: `No place is free among the ${String(RECENT_LIMITS.entries)} recent connections, and yours are kept.` })));

  return { pin, tags, note, color, recent, none: [...none], many: [...many], read: seen.size, unread };
}

/** Where a run writes: the pins, the identities, the recent log and the record. */
export type Targets = { readonly organization: Pick<Organization, 'change'>; readonly identities: PluginData; readonly recent: PluginData; readonly record: PluginData };

/** `op` as the engine applies it (to the document the host holds NOW, again on a conflict) that notes in `wrote` how much the application that is written added, by `size`: what was WRITTEN, which a plan made before, or in another window, may say more of. */
const noting =
  <D extends object>(wrote: number[], op: (doc: D) => D | string, size: (doc: D) => number[]) =>
  (doc: D): D | string => {
    const next = op(doc);
    if (typeof next !== 'string') { size(next).forEach((count, at) => { wrote[at] = count - size(doc)[at]; }); }
    return next;
  };

/**
 * Brings a plan across, each document whole by compare-and-swap and in this order: the pins, the identities (the tags, notes and colors of all the connections, in one write), the recent connections, and THEN the record of every old id the plan names, once, with the
 * mark of each kind (and dated only when every previous key was read). Whatever fails stops the run and says why; else it says what it WROTE, a count for each of `MARKS`. A run again adds nothing twice (each operation skips what is held), and one with nothing new writes nothing.
 */
export async function run({ organization, identities, recent, record }: Targets, plan: Plan): Promise<string | readonly number[]> {
  const patches = new Map<string, Patch>();
  for (const [field, { add }] of [['tags', plan.tags], ['note', plan.note], ['color', plan.color]] as const) {
    for (const { key, value } of add) { patches.set(key, { ...patches.get(key), [field]: value }); }
  }

  const wrote: number[][] = [[], [], []];
  const failed =
    (await organization.change(noting(wrote[0], pinAll(plan.pin.add.map(({ key }) => key)), (doc) => [doc.pins.length]))) ??
    (await changeIdentities(identities, noting(wrote[1], fill(patches), (doc) => (['tags', 'note', 'color'] as const).map((field) => [...doc.identities.keys()].filter((key) => holds(doc, key)[field]).length)))) ??
    (await changeRecent(recent, noting(wrote[2], merge(plan.recent.add.map(({ key, value: at }) => ({ key, at }))), (doc) => [doc.entries.length]))) ??
    (await changeRecord(record, recorded(MARKS.map((mark) => [mark, [...plan[mark].add, ...plan[mark].kept].map(({ id }) => id)] as const), plan.unread.length === 0 ? Date.now() : undefined)));
  return failed ?? wrote.flat();
}

export type Importing = {
  /** What an import would do now: not known while a previous key or the list of connections has not been read. */
  readonly plan: Plan | undefined;
  readonly record: MigrationV1;
  readonly dismiss: () => Promise<string | undefined>;
  readonly run: (plan: Plan) => Promise<string | readonly number[]>;
};

/** The import as a page has it, where its header item is to be offered (a previous key holds something or could not be read, or the person decided, or an import was done) and the pins, the identities, the recent connections and the record have answered and can be written (not a later version, another shape, or a read that failed). */
export function useImport(plugin: string, reviewing: boolean): Importing | undefined {
  const { connections } = useConnections({ plugin });
  const organization = useOrganization(plugin);
  const { store, snapshot } = useStored(plugin, MIGRATION_KEY);
  const { store: identityStore, snapshot: identitySnapshot } = useStored(plugin, IDENTITIES_KEY);
  const { store: recentStore, snapshot: recentSnapshot } = useStored(plugin, RECENT_KEY);
  const answered = useAnswered(plugin, KEYS);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const record = admitted.kind === 'ready' ? admitted.document : undefined;
  const undecided = answered && record !== undefined && !record.dismissed && !record.done;
  // The previous keys are read until the person has decided, and while the sheet is open: a decision leaves them unread (a later kind's key may be large) and the plan unknown. Nor is a plan made over connections not listed yet: an empty list would say every id is gone.
  const reading = reviewing || undecided;
  const { snapshot: pins } = useStored(plugin, LEGACY_PINS, reading);
  const { snapshot: overrides } = useStored(plugin, LEGACY_OVERRIDES, reading);
  const { snapshot: opened } = useStored(plugin, LEGACY_RECENT, reading);
  const listed = connections.data;
  return useMemo(() => {
    const [tags, log] = [admitIdentities(identitySnapshot.value), admitRecent(recentSnapshot.value)];
    if (store === undefined || identityStore === undefined || recentStore === undefined || organization === undefined || organization.sentence !== undefined || tags.kind !== 'ready' || log.kind !== 'ready' || record === undefined || !answered || [snapshot, identitySnapshot, recentSnapshot].some(({ phase }) => phase === 'error')) {
      return undefined;
    }

    const olds = [pins, overrides, opened];
    // A key that could not be read says nothing (its snapshot may still hold what an earlier read gave), and the sheet says so.
    const [a, b, c] = olds.map(({ phase, value }) => (phase === 'ready' ? value : undefined));
    const unread = ['The pins', 'The tags, notes and colours', 'The recent connections'].filter((_, at) => olds[at].phase === 'error');
    const plan = listed === undefined || olds.some(({ phase }) => phase === 'loading') ? undefined : planOf(legacy(a, b, c), listed, { pins: organization.pins, identities: tags.document, recent: log.document }, record, unread);
    return record.dismissed || record.done || (plan?.read ?? 0) + (plan?.unread.length ?? 0) > 0 ? { plan, record, dismiss: () => changeRecord(store, dismiss), run: (made: Plan) => run({ organization, identities: identityStore, recent: recentStore, record: store }, made) } : undefined;
  }, [store, identityStore, recentStore, organization, snapshot, identitySnapshot, recentSnapshot, answered, record, listed, pins, overrides, opened]);
}
