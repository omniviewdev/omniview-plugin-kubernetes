import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useConnections, type PluginData } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useSyncExternalStore } from 'react';

import { connectionName, type Nameable } from '../../connection';
import { isObject } from '../../kinds/object';
import { SENTENCES, useAnswered, useStored, type Admission } from '../../saved/store';

import { addFolders, admit as admitFolders, change as changeFolders, FOLDER_LIMITS, FOLDERS_KEY, memberships, UNREADABLE as FOLDERS_UNREADABLE, type FoldersV1, type Icon, type Made } from './folders';
import { admit as admitIdentities, change as changeIdentities, cleaned, fill, holds, IDENTITIES_KEY, IDENTITY_LIMITS, UNREADABLE as IDENTITIES_UNREADABLE, type Color, type IdentitiesV1, type Patch } from './identities';
import { translated, type Alike } from './legacyRules';
import { admit, change as changeRecord, dismiss, EMPTY as NO_RECORD, MIGRATION_KEY, recorded, UNREADABLE as RECORD_UNREADABLE, type MigrationV1 } from './migration';
import { admit as admitRecent, change as changeRecent, merge, RECENT_KEY, RECENT_LIMITS, SENTENCES as RECENT_SENTENCES, type RecentV1 } from './recent';
import type { Rule } from './rules';
import { LIMITS, newId, ORGANIZATION_KEY, pinAll } from './schema';
import { useOrganization, type Organization } from './store';

// The import from the previous version (`docs/status/LK16-design-k8s.md`): the names the person gave its connections, its pins, what it kept of each connection (tags, description as a note, avatar color, last opening) and its folders, each kind one more list of `Old`, `Plan` and `run`. The previous version names a connection by its kubeconfig CONTEXT NAME,
// never a key here (`<slug>-<10 hex>`, `pkg/connid`): each is looked up, exactly, in the `data.context` of the plugin's own connections and is applied only when ONE has it; a name is applied to EVERY one that has it, because the previous version showed two contexts of one name as one connection. A name is the host's to keep: it goes through `rename`. The previous keys are only READ (`useImport` keeps their snapshots, never their stores); the record holds old ids and nothing the person wrote.

/** The previous version's keys: the pins, the overrides of each connection (its display name, tags, description and avatar color are all that is taken), the recent connections, and the folders (`cluster_groups`) with the collapse and order of their cards of Home (`hub_sections`). */
export const LEGACY_PINS = 'cluster_favorites';
const [LEGACY_OVERRIDES, LEGACY_RECENT, LEGACY_GROUPS, LEGACY_SECTIONS] = ['cluster_overrides', 'cluster_recent', 'cluster_groups', 'hub_sections'];
/** Read only to name what is not imported: this build has no saved lenses. */
const LEGACY_LENSES = 'cluster_saved_lenses';
/** The settings of a connection that are not brought over, by the override's member: only whether it is there is read. A node shell's image and namespace can be set per connection here, by hand. */
const LOST_SETTINGS = [['metricConfig', 'Prometheus settings'], ['nodeShellConfig', 'Node shell settings · Set them again in the connection\'s settings']] as const;
/** One thing of the previous version that does not come over, as the sheet lists it. */
export type Lost = { readonly id: string; readonly title: string; readonly detail: string };
/** The kinds of a plan, which are the marks of the record (a folder's, by its old id), in the order an import writes them. */
export const MARKS = ['name', 'pin', 'tags', 'note', 'color', 'recent', 'folder'] as const;
const KEYS = [ORGANIZATION_KEY, MIGRATION_KEY, IDENTITIES_KEY, RECENT_KEY, FOLDERS_KEY];

/** The old key's value as a list of old ids, each once, in order. What is not stored, not JSON (the store then holds no value), or not a list of text holds none: nothing to import, never an error. */
export const legacyIds = (value: unknown): readonly string[] => (Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id !== ''))] : []);

/** What the previous version said, as it wrote it: the old ids it pinned and, for each other kind, the old ids it says something of, with what, and its folders. Nothing is cleaned or limited here. */
export type Old = {
  readonly pins: readonly string[];
  readonly tags: ReadonlyArray<readonly [string, readonly string[]]>;
  readonly notes: ReadonlyArray<readonly [string, string]>;
  readonly colors: ReadonlyArray<readonly [string, string]>;
  readonly recent: ReadonlyArray<readonly [string, number]>;
  /** The display names (of old ids that have one): what is imported as a connection's name, and what the folders' `name` rules are checked against. */
  readonly names: ReadonlyArray<readonly [string, string]>;
  readonly folders: readonly OldFolder[];
  readonly lost: readonly Lost[];
};

/** A folder of the previous version (a group of `cluster_groups`): its old id and name, the old ids of its members, its color (a hex) and icon, whether `hub_sections` kept its card collapsed, and its rule set as it was (`rules` none: no rule set; `undefined`: not a list of rules). Its image is never read. */
export type OldFolder = {
  readonly id: string;
  readonly name: string;
  readonly members: readonly string[];
  readonly color: string | undefined;
  readonly icon: string | undefined;
  readonly collapsed: boolean;
  readonly logic: unknown;
  readonly rules: readonly unknown[] | undefined;
};

/**
 * The folders of `cluster_groups` in the order the previous version's navigator showed them (by the place of `group:<id>` in `hub_sections`, the ones it has none for after those, each in the order of the list), whatever the two values are: never throws. A group with no text for an id or a name is
 * none, an id counts once, and a card is collapsed when the first section of its group says so.
 */
export function legacyFolders(groups: unknown, sections: unknown): readonly OldFolder[] {
  const cards = new Map<string, readonly [at: number, collapsed: boolean]>();
  for (const [at, section] of (Array.isArray(sections) ? sections : []).entries()) {
    if (isObject(section) && typeof section.type === 'string' && section.type.startsWith('group:') && !cards.has(section.type.slice(6))) {
      cards.set(section.type.slice(6), [at, section.collapsed === true]);
    }
  }

  const seen = new Set<string>();
  const folders = (Array.isArray(groups) ? groups : []).flatMap((group: unknown): OldFolder[] => {
    if (!isObject(group)) {
      return [];
    }

    const { id, name, color, icon, connectionIds, ruleSet } = group;
    if (typeof id !== 'string' || id === '' || typeof name !== 'string' || seen.has(id)) {
      return [];
    }

    seen.add(id);
    return [{ id, name, members: legacyIds(connectionIds), color: typeof color === 'string' ? color : undefined, icon: typeof icon === 'string' ? icon : undefined, collapsed: cards.get(id)?.[1] === true, logic: isObject(ruleSet) ? ruleSet.logic : undefined, rules: ruleSet === undefined || ruleSet === null ? [] : isObject(ruleSet) && Array.isArray(ruleSet.rules) ? ruleSet.rules : undefined }];
  });
  return folders.toSorted((a, b) => (cards.get(a.id)?.[0] ?? Number.MAX_SAFE_INTEGER) - (cards.get(b.id)?.[0] ?? Number.MAX_SAFE_INTEGER));
}

/**
 * `Old` from the previous values as the host holds them: anything, or nothing; never throws. Of an override only its display name (for the `name` rules), tags (the texts among them), description and avatar color are read, never its avatar image or what its metric, node shell and debug settings hold, in one pass
 * over the entries whatever one embeds. A recent entry says `lastAccessed` when that is a time in milliseconds (from 2015 on, so not seconds taken for them, and not after `now`); `accessCount` is not read. The folders come from `groups` and `sections` (`legacyFolders`).
 */
export function legacy(pins: unknown, overrides: unknown, recent: unknown, now: number = Date.now(), groups?: unknown, sections?: unknown, lenses?: unknown): Old {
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
    names: told.flatMap(([id, { displayName }]) => (typeof displayName === 'string' && displayName !== '' ? [[id, displayName] as const] : [])),
    folders: legacyFolders(groups, sections),
    lost: [
      ...told.flatMap(([id, row]) => {
        const title = typeof row.displayName === 'string' && row.displayName !== '' ? row.displayName : id;
        return LOST_SETTINGS.flatMap(([member, detail]) => (member in row ? [{ id: `${member}:${id}`, title, detail }] : []));
      }),
      ...(Array.isArray(lenses) ? lenses : []).flatMap((lens: unknown, at) => (isObject(lens) && typeof lens.name === 'string' && lens.name !== '' ? [{ id: `lens:${String(at)}`, title: lens.name, detail: 'Saved lens' }] : [])),
    ],
  };
}

/** The previous version's ten swatches (by hex, as it wrote them) and what each comes to: the color of this palette that it is or is the closest to, and the label the sheet gives it (none for pink and brown). A key is upper case, so never a name an object has of its own. */
const SWATCH: Partial<Record<string, readonly [Color | undefined, string]>> = {
  '#2196F3': ['blue', 'Blue'], '#4CAF50': ['green', 'Green'], '#F44336': ['red', 'Red'], '#9C27B0': ['purple', 'Purple'], '#E91E63': [undefined, 'Pink'], '#795548': [undefined, 'Brown'],
  '#FF9800': ['amber', 'Closest: Amber'], '#FFC107': ['amber', 'Closest: Amber'], '#009688': ['cyan', 'Closest: Cyan'], '#607D8B': ['gray', 'Closest: Gray'],
};

/** Why a row is left out when a limit has no room for it. */
const OVER = 'Over the limit';

/** The tags of one old override as this build keeps them, whole and in order: each `cleaned`; one empty then, or over a tag's limit, is left out and never cut; of two that differ only in case the first stays; past a connection's limit the rest are left out. Why, as counts, and whether a tag was cut (too long, or past the limit). */
function tagsOf(raw: readonly string[]): { readonly kept: string[]; readonly why: string | undefined; readonly cut: boolean } {
  const kept: string[] = [];
  const seen = new Set<string>();
  let [empty, long, past] = [0, 0, 0];
  for (const tag of raw.map(cleaned)) {
    if (tag === '') { empty += 1; } else if (tag.length > IDENTITY_LIMITS.tag) { long += 1; } else if (!seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      if (kept.length < IDENTITY_LIMITS.tags) { kept.push(tag); } else { past += 1; }
    }
  }

  const said = ([[empty, 'empty'], [long, 'too long'], [past, 'over the limit']] as const).filter(([count]) => count > 0).map(([count, what]) => `${String(count)} ${what}`);
  return { kept, why: said.length === 0 ? undefined : said.join(', '), cut: long + past > 0 };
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
  readonly name: Part<string>;
  readonly pin: Part;
  readonly tags: Part<readonly string[]>;
  readonly note: Part<string>;
  readonly color: Part<Color>;
  readonly recent: Part<number>;
  readonly folder: Part<Draft>;
  /** Old ids that no connection listed has as its context. */
  readonly none: readonly string[];
  /** Old ids that two or more have, with the kinds that are applied to none of them. A name is not one: it goes to all of them. */
  readonly many: ReadonlyArray<readonly [id: string, marks: ReadonlyArray<(typeof MARKS)[number]>]>;
  /** How many old ids were read, done or not. */
  readonly read: number;
  /** The previous keys that could not be read, by what the sheet calls them: nothing of them is imported, and the record is not dated, so that the offer can return. */
  readonly unread: readonly string[];
  /** What this build has no place for. */
  readonly lost: readonly Lost[];
};

/** What is here now, as the host holds it. `renaming`: the keys of the connections the person has named here; none where the host cannot rename. */
export type Held = { readonly pins: readonly string[]; readonly identities: IdentitiesV1; readonly recent: RecentV1; readonly folders: FoldersV1; readonly renaming?: { readonly named: ReadonlySet<string> } | undefined };

/** The longest name the host keeps of a connection. */
const NAME_LIMIT = 200;

const part = <V = undefined>(): Part<V> => ({ add: [], kept: [], left: [] });

/** What one old folder becomes here: its members (connection keys), color, icon and collapse, its rules, and why it has none when it has none (`refused`, a label). */
export type Draft = Omit<Made, 'id' | 'name' | 'rules'> & { readonly rules: readonly Rule[]; readonly refused?: string | undefined };

/** The previous version's icons that have a preset here, by the preset: the others of its 25 take the default. */
const ICON: Readonly<Record<string, Icon>> = { LuFolder: 'folder', LuServer: 'server', LuShield: 'shield', LuGlobe: 'globe', LuWrench: 'wrench', LuTestTube: 'flask-conical', LuBox: 'boxes' };

/** The folders to bring, whole and in the old order (a folder has no key before it is made: its old id stands for it in the plan); the ones the record holds are done. One whose name a folder here has, without regard to case (an earlier one of this plan too), is KEPT as it is and gets nothing, its members either. One whose members do not each name exactly one connection is left out, unrecorded: a later import brings it once they do. One that does not fit under 32 folders, or whose members would take all the folders past 1,024 connections (counting what is here), is left out with every later one. */
function planFolders(old: readonly OldFolder[], byContext: ReadonlyMap<string, ReadonlyArray<{ readonly id: string }>>, held: FoldersV1, record: MigrationV1, alike: Alike): Part<Draft> {
  const out = part<Draft>();
  const names = new Set(held.folders.map(({ name }) => name.toLowerCase()));
  let [count, total] = [held.folders.length, memberships(held)];
  let full: string | undefined;
  for (const { id, name: raw, members, color, icon, collapsed, logic, rules } of old) {
    const name = cleaned(raw);
    const one = { id, key: id, name };
    if (record.marks.get(id)?.includes('folder') === true) {
      continue;
    }

    if (name === '' || name.length > FOLDER_LIMITS.name) {
      out.left.push({ ...one, text: 'Name not allowed' });
      continue;
    }

    if (names.has(name.toLowerCase())) {
      out.kept.push(one);
      continue;
    }

    const found = members.map((member) => byContext.get(member) ?? []);
    if (found.some((matches) => matches.length !== 1)) {
      out.left.push({ ...one, text: found.some((matches) => matches.length === 0) ? 'Members not found' : 'Members in two kubeconfigs' });
      continue;
    }

    const keys = found.map(([connection]) => connection.id);
    full ??= count >= FOLDER_LIMITS.folders || total + keys.length > FOLDER_LIMITS.members ? OVER : undefined;
    if (full !== undefined) {
      out.left.push({ ...one, text: full });
      continue;
    }

    [count, total] = [count + 1, total + keys.length];
    names.add(name.toLowerCase());
    const items = translated(logic, rules, alike);
    const value: Draft = { members: keys, color: SWATCH[(color ?? '').toUpperCase()]?.[0], icon: icon !== undefined && Object.hasOwn(ICON, icon) ? ICON[icon] : undefined, collapsed: collapsed ? true : undefined, rules: typeof items === 'string' ? [] : items, refused: typeof items === 'string' ? items : undefined };
    out.add.push({ ...one, value, text: [`${String(keys.length)} ${keys.length === 1 ? 'connection' : 'connections'}`, ...(value.rules.length > 0 ? [`${String(value.rules.length)} ${value.rules.length === 1 ? 'rule' : 'rules'}`] : [])].join(', ') });
  }

  return out;
}

/** The plan for what the previous version said (`old`), over the connections `listed` now and what `now` holds: what the record holds for an old id and a kind is done, and is nowhere in the plan. What a connection has already wins, field by field. */
export function planOf(old: Old, listed: ReadonlyArray<Nameable & { readonly id: string }>, now: Held, record: MigrationV1, unread: readonly string[] = []): Plan {
  const byContext = new Map<string, Array<(typeof listed)[number]>>();
  for (const connection of listed) {
    const context = connection.data?.context;
    if (typeof context === 'string') {
      byContext.set(context, [...(byContext.get(context) ?? []), connection]);
    }
  }

  const [name, pin, tags, note, color, recent] = [part<string>(), part(), part<readonly string[]>(), part<string>(), part<Color>(), part<number>()];
  const [seen, none, many] = [new Set<string>(), new Set<string>(), new Map<string, Array<(typeof MARKS)[number]>>()];
  for (const [id, raw] of old.names) {
    const to = cleaned(raw);
    // A connection is called by its context until it is named: that name says nothing.
    if (to === '' || to === id) { continue; }
    seen.add(id);
    if (record.marks.get(id)?.includes('name') === true) { continue; }
    const found = byContext.get(id) ?? [];
    if (found.length === 0) { none.add(id); }
    for (const connection of found) {
      const one = { id, key: connection.id, name: connectionName(connection, listed) };
      if (connection.name === to || now.renaming?.named.has(connection.id) === true) {
        name.kept.push(one);
      } else if (now.renaming === undefined) {
        name.left.push({ ...one, text: 'Cannot be renamed here' });
      } else if (to.length > NAME_LIMIT) {
        name.left.push({ ...one, text: 'Too long' });
      } else {
        name.add.push({ ...one, value: to, text: to });
      }
    }
  }

  const each = <X>(mark: (typeof MARKS)[number], rows: ReadonlyArray<readonly [string, X]>, visit: (one: Found, x: X) => void): void => {
    for (const [id, x] of rows) {
      seen.add(id);
      const found = byContext.get(id) ?? [];
      if (record.marks.get(id)?.includes(mark) !== true) {
        if (found.length === 1) { visit({ id, key: found[0].id, name: connectionName(found[0], listed) }, x); } else if (found.length === 0) { none.add(id); } else { many.set(id, [...(many.get(id) ?? []), mark]); }
      }
    }
  };
  // A connection with no entry among the identities takes a place of the 1,024 when it is given its first field.
  const entried = new Set(Object.keys(now.identities.stored));
  const give = <V>(to: Part<V>, one: Found, value: V, text?: string): void => {
    if (entried.has(one.key) || entried.size < IDENTITY_LIMITS.entries) { entried.add(one.key); to.add.push({ ...one, value, text }); } else { to.left.push({ ...one, text: OVER }); }
  };
  const has = (one: Found) => holds(now.identities, one.key);
  // What the connection has is kept as it is: an entry this build cannot read is never written over, and is listed as that, not as what the person has.
  const keep = (to: Part<unknown>, one: Found) => (Object.hasOwn(now.identities.stored, one.key) && !now.identities.identities.has(one.key) ? to.left.push({ ...one, text: 'Not readable' }) : to.kept.push(one));
  const pinned = new Set(now.pins);

  each('pin', old.pins.map((id) => [id, null] as const), (one) => {
    if (pinned.has(one.key)) {
      pin.kept.push(one);
    } else if (pin.add.length < LIMITS.pins - now.pins.length) {
      pin.add.push({ ...one, value: undefined });
    } else {
      pin.left.push({ ...one, text: OVER });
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
      note.left.push({ ...one, text: 'Too long' });
    } else if (text !== '') {
      give(note, one, text, text);
    }
  });
  each('color', old.colors, (one, raw) => {
    const [to, words = 'Other'] = SWATCH[raw.toUpperCase()] ?? [];
    if (has(one).color) {
      keep(color, one);
    } else if (to === undefined) {
      color.left.push({ ...one, text: `No match: ${words}` });
    } else {
      give(color, one, to, words);
    }
  });

  const logged = new Set(now.recent.entries.map(({ key }) => key));
  each('recent', old.recent, (one, at) => { if (logged.has(one.key)) { recent.kept.push(one); } else { recent.add.push({ ...one, value: at }); } });
  // What the person holds is never pushed out of the log: what is offered takes the places that are free, the newest first.
  recent.add.sort((a, b) => b.value - a.value);
  recent.left.push(...recent.add.splice(Math.max(0, RECENT_LIMITS.entries - logged.size)).map((one) => ({ ...one, text: 'Log is full' })));

  const renamed = new Map(name.add.map(({ key, value }) => [key, value]));
  const after = listed.map((connection) => (renamed.has(connection.id) ? { ...connection, name: renamed.get(connection.id) } : connection));
  // What the `name` rules of the previous version matched was its display name, or else the context, and its `tag` rules matched every tag a connection had: they come across only when every connection is called the same here, once the names are imported, and no tag was cut. Nothing listed: no folder waits on none.
  const display = new Map(old.names);
  const once = (check: () => boolean) => { let got: boolean | undefined; return () => (got ??= check()); };
  const alike = {
    name: once(() => after.every((connection) => { const context = connection.data?.context; return typeof context === 'string' && (display.get(context) ?? context) === connectionName(connection, after); })),
    tag: once(() => !old.tags.some(([id, raw]) => byContext.has(id) && tagsOf(raw).cut)),
  };
  const folder = listed.length === 0 ? part<Draft>() : planFolders(old.folders, byContext, now.folders, record, alike);

  return { name, pin, tags, note, color, recent, folder, none: [...none], many: [...many], read: seen.size + old.folders.length, unread, lost: old.lost };
}

/** Where a run writes: the host's names, the pins, the identities, the recent log, the folders and the record. */
export type Targets = { readonly rename?: ConnectionsHostV1['rename']; readonly organization: Pick<Organization, 'change'>; readonly identities: PluginData; readonly recent: PluginData; readonly folders: PluginData; readonly record: PluginData };

/** `op` as the engine applies it (to the document the host holds NOW, again on a conflict) that notes in `wrote` how much the application that is written added, by `size`: what was WRITTEN, which a plan made before, or in another window, may say more of. */
const noting =
  <D extends object>(wrote: number[], op: (doc: D) => D | string, size: (doc: D) => number[]) =>
  (doc: D): D | string => {
    const next = op(doc);
    if (typeof next !== 'string') { size(next).forEach((count, at) => { wrote[at] = count - size(doc)[at]; }); }
    return next;
  };

/** Brings a plan across: first each name, through the host; then each document whole by compare-and-swap and in this order: the pins, the identities (the tags, notes and colors of all the connections, in one write), the recent connections, the folders (in one write, after the ones there), and THEN the record of every old id the plan names, once, with the mark of each kind (and dated only when every previous key was read). Whatever fails stops the run and says why; else it says what it WROTE, a count for each of `MARKS`. A run again adds nothing twice (each operation skips what is held), and one with nothing new writes nothing. */
export async function run({ rename, organization, identities, recent, folders, record }: Targets, plan: Plan): Promise<string | readonly number[]> {
  // One at a time, as the host takes them. A plan has names to add only where the host can rename.
  for (const { key, value } of plan.name.add) {
    const answer = await rename?.(key, value);
    if (answer?.ok === false) { return answer.reason; }
  }

  const patches = new Map<string, Patch>();
  for (const [field, { add }] of [['tags', plan.tags], ['note', plan.note], ['color', plan.color]] as const) {
    for (const { key, value } of add) { patches.set(key, { ...patches.get(key), [field]: value }); }
  }

  const wrote: number[][] = [[], [], [], []];
  const failed =
    (await organization.change(noting(wrote[0], pinAll(plan.pin.add.map(({ key }) => key)), (doc) => [doc.pins.length]))) ??
    (await changeIdentities(identities, noting(wrote[1], fill(patches), (doc) => (['tags', 'note', 'color'] as const).map((field) => [...doc.identities.keys()].filter((key) => holds(doc, key)[field]).length)))) ??
    (await changeRecent(recent, noting(wrote[2], merge(plan.recent.add.map(({ key, value: at }) => ({ key, at }))), (doc) => [doc.entries.length]))) ??
    (await changeFolders(folders, noting(wrote[3], addFolders(plan.folder.add.map(({ name, value }) => ({ ...value, id: newId(), name }))), (doc) => [doc.folders.length]))) ??
    (await changeRecord(record, recorded(MARKS.map((mark) => [mark, [...plan[mark].add, ...plan[mark].kept].map(({ id }) => id)] as const), plan.unread.length === 0 ? Date.now() : undefined)));
  return failed ?? [plan.name.add.length, ...wrote.flat()];
}

export type Importing = {
  /** What an import would do now: not known while a previous key or the list of connections has not been read, and none while a document it writes cannot be read (`blocked`). */
  readonly plan: Plan | undefined;
  readonly record: MigrationV1;
  /** The sentences of the documents that cannot be read (a later version, another shape, or a read that failed), each the store's own: while there is one, nothing is imported. */
  readonly blocked: readonly string[];
  readonly dismiss: () => Promise<string | undefined>;
  readonly run: (plan: Plan) => Promise<string | readonly number[]>;
};

/** The import as a page has it, where its header item is to be offered (a previous key holds something or could not be read, or the person decided, or an import was done, or a document it writes cannot be read) and the pins, the identities, the recent connections, the folders and the record have answered. */
export function useImport(plugin: string, reviewing: boolean, host: ConnectionsHostV1): Importing | undefined {
  const { connections } = useConnections({ plugin });
  // Which connections the person named here, and whether the host can give one a name, are the window's to say.
  const view = useSyncExternalStore(host.subscribe, host.getSnapshot);
  const organization = useOrganization(plugin);
  const { store, snapshot } = useStored(plugin, MIGRATION_KEY);
  const { store: identityStore, snapshot: identitySnapshot } = useStored(plugin, IDENTITIES_KEY);
  const { store: recentStore, snapshot: recentSnapshot } = useStored(plugin, RECENT_KEY);
  const { store: folderStore, snapshot: folderSnapshot } = useStored(plugin, FOLDERS_KEY);
  const answered = useAnswered(plugin, KEYS);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const record = admitted.kind === 'ready' ? admitted.document : undefined;
  const undecided = answered && record !== undefined && !record.dismissed && !record.done;
  // The previous keys are read until the person has decided, and while the sheet is open: a decision leaves them unread (a later kind's key may be large) and the plan unknown. Nor is a plan made over connections not listed yet: an empty list would say every id is gone.
  const reading = reviewing || undecided;
  const { snapshot: pins } = useStored(plugin, LEGACY_PINS, reading);
  const { snapshot: overrides } = useStored(plugin, LEGACY_OVERRIDES, reading);
  const { snapshot: opened } = useStored(plugin, LEGACY_RECENT, reading);
  const { snapshot: groups } = useStored(plugin, LEGACY_GROUPS, reading);
  const { snapshot: sections } = useStored(plugin, LEGACY_SECTIONS, reading);
  const { snapshot: lenses } = useStored(plugin, LEGACY_LENSES, reading);
  const listed = connections.data;
  return useMemo(() => {
    const [tags, log, filed] = [admitIdentities(identitySnapshot.value), admitRecent(recentSnapshot.value), admitFolders(folderSnapshot.value)];
    if (store === undefined || identityStore === undefined || recentStore === undefined || folderStore === undefined || organization === undefined || !answered) {
      return undefined;
    }

    const writing = { dismiss: () => changeRecord(store, dismiss), run: (made: Plan) => run({ rename: host.rename, organization, identities: identityStore, recent: recentStore, folders: folderStore, record: store }, made) };
    // What cannot be read, for whatever reason, blocks the whole import (there is no half import), and the sheet says each store's own sentence.
    const sentence = (admission: Admission<object>, words: Readonly<Record<'newer' | 'malformed', string>>, phase: string) => (admission.kind === 'unreadable' ? words[admission.why] : phase === 'error' ? SENTENCES.unread : undefined);
    const blocked = [...new Set([organization.sentence, sentence(tags, IDENTITIES_UNREADABLE, identitySnapshot.phase), sentence(log, RECENT_SENTENCES, recentSnapshot.phase), sentence(filed, FOLDERS_UNREADABLE, folderSnapshot.phase), sentence(admitted, RECORD_UNREADABLE, snapshot.phase)].flatMap((text) => (text === undefined ? [] : [text])))];
    if (blocked.length > 0 || tags.kind !== 'ready' || log.kind !== 'ready' || filed.kind !== 'ready' || record === undefined) {
      return { plan: undefined, record: record ?? NO_RECORD, blocked, ...writing };
    }

    const olds = [pins, overrides, opened, groups, sections, lenses];
    // A key that could not be read says nothing (its snapshot may still hold what an earlier read gave), and the sheet says so. The folders need both of theirs: one brought without its order or collapse would be recorded as done.
    const [a, b, c, d, e, f] = olds.map(({ phase, value }) => (phase === 'ready' ? value : undefined));
    const unfiled = olds[3].phase === 'error' || olds[4].phase === 'error';
    const unread = ['Pins', 'Tags, notes and colours', 'Recent connections'].filter((_, at) => olds[at].phase === 'error').concat(unfiled ? ['Folders'] : [], olds[5].phase === 'error' ? ['Saved lenses'] : []);
    const renaming = host.rename === undefined || view.failed ? undefined : { named: new Set(view.connections.flatMap(({ key, sourceName }) => (sourceName === undefined ? [] : [key]))) };
    const plan = listed === undefined || !view.loaded || olds.some(({ phase }) => phase === 'loading') ? undefined : planOf(legacy(a, b, c, undefined, unfiled ? undefined : d, unfiled ? undefined : e, f), listed, { pins: organization.pins, identities: tags.document, recent: log.document, folders: filed.document, renaming }, record, unread);
    return record.dismissed || record.done || (plan?.read ?? 0) + (plan?.lost.length ?? 0) + (plan?.unread.length ?? 0) > 0 ? { plan, record, blocked, ...writing } : undefined;
  }, [store, identityStore, recentStore, folderStore, organization, snapshot, identitySnapshot, recentSnapshot, folderSnapshot, answered, admitted, record, listed, pins, overrides, opened, groups, sections, lenses, host, view]);
}
