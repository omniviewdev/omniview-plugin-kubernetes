import { readsAsText } from './bytes';
import { bytesOfContent, sameContent, sizeOfContent, textContent, type Content } from './content';
import type { ContentType } from './detect';
import { storedContent, type ObjectData } from './entries';

// What a person has changed and not saved: the keys they edited, added, renamed and removed, each with what they saw of it when they began. A draft is a plain value: every operation here takes one and answers another, so the
// rules (what is a change, what is wrong with it, what the cluster has done meanwhile) are tested without a page. The draft lives above the tab (`useDataSource.ts`) so that it survives a change of tab and keeps the page's
// unsaved mark.

/** One key of the draft. */
export type Working = {
  /** What names it in the draft: the key it has in the cluster, or a number for a key the person added. */
  readonly id: string;
  /** The key it has in the cluster. Undefined for a key the person added. */
  readonly origin: string | undefined;
  /** What the person saw of its value when they began (a ConfigMap's is in the record, a Secret's was revealed). Undefined when they never saw it, which is a value replaced without being read. */
  readonly base: Content | undefined;
  /** The key it has now, as the person typed it. */
  readonly key: string;
  /** Its value now. Undefined for a key that is only to be removed, and not yet read. */
  readonly value: Content | undefined;
  readonly removed: boolean;
  /** The person chose their value over the cluster's for this key: it is written over what the cluster holds at the draft's version, the one that answer named, and over nothing written since. */
  readonly forced: boolean;
  /** The cluster refused the key at a save, because it holds something else, and the person has not answered. */
  readonly conflict: boolean;
  /** This change was sent by a save that did not say whether it was written. A further change of the key is not that one. */
  readonly sent?: boolean;
  /** The language the person chose for the key, over the one its content says. */
  readonly language: ContentType | undefined;
  /** The name of the file the value was read from, when the person uploaded one: the value is a file's, and it is replaced by another file and not typed over. */
  readonly file: string | undefined;
};

export type Draft = {
  /** The version of the object the person began from: what a save is made against. */
  readonly version: string;
  /** The incarnation of that object. A draft belongs to one object: another that took its name is not the one it was made for. */
  readonly incarnation: string;
  readonly items: ReadonlyMap<string, Working>;
  /** Numbers the keys the person adds. */
  readonly added: number;
};

export function beginDraft(version: string, incarnation: string): Draft {
  return { version, incarnation, items: new Map(), added: 0 };
}

const withItem = (draft: Draft, item: Working): Draft => ({ ...draft, items: new Map(draft.items).set(item.id, item) });

function withoutItem(draft: Draft, id: string): Draft {
  const items = new Map(draft.items);
  items.delete(id);
  return { ...draft, items };
}

/** A key of the cluster, opened for editing with what the person saw of its value. */
export function openKey(draft: Draft, key: string, seen: Content | undefined, language?: ContentType): Draft {
  const existing = draft.items.get(key);
  return withItem(draft, existing ?? { id: key, origin: key, base: seen, key, value: seen, removed: false, forced: false, conflict: false, language, file: undefined });
}

/** A key the person adds: empty, and named by them. */
export function addKey(draft: Draft, key = '', value: Content = textContent(''), file?: string): { readonly draft: Draft; readonly id: string } {
  const id = `new:${String(draft.added + 1)}`;
  return {
    draft: withItem({ ...draft, added: draft.added + 1 }, { id, origin: undefined, base: undefined, key, value, removed: false, forced: false, conflict: false, language: undefined, file }),
    id,
  };
}

function change(draft: Draft, id: string, update: Partial<Working>): Draft {
  const item = draft.items.get(id);
  return item === undefined ? draft : withItem(draft, { ...item, sent: false, ...update });
}

// Typing is no answer to a refusal. A key the person added is refused only for its name, so another name is one.
export const renameKey = (draft: Draft, id: string, key: string): Draft => change(draft, id, draft.items.get(id)?.origin === undefined ? { key, conflict: false } : { key });
export const setValue = (draft: Draft, id: string, value: Content, file?: string): Draft => change(draft, id, { value, file });
export const setLanguage = (draft: Draft, id: string, language: ContentType | undefined): Draft => change(draft, id, { language });
export const keepMine = (draft: Draft, id: string): Draft => change(draft, id, { forced: true, conflict: false });

/** A key of the cluster that the person removes. A key that was only added is simply dropped. */
export function removeKey(draft: Draft, key: string, seen: Content | undefined): Draft {
  const existing = draft.items.get(key);
  if (existing?.origin === undefined && existing !== undefined) {
    return withoutItem(draft, key);
  }

  return withItem(draft, { ...(existing ?? { id: key, origin: key, base: seen, key, value: seen, forced: false, conflict: false, language: undefined, file: undefined }), removed: true, sent: false });
}

/** Puts back what the person had removed. */
export const restoreKey = (draft: Draft, id: string): Draft => change(draft, id, { removed: false });

/** Drops what the person did to one key: it is as the cluster has it again. */
export const revertKey = (draft: Draft, id: string): Draft => withoutItem(draft, id);

/**
 * Marks the keys the cluster refused to overwrite, and takes the version it holds as the one the draft is made against: a key that was not named is checked again by the next save against what the person
 * saw of it. One that is held to the version instead (the person chose theirs, or never saw its value) is marked too when the version moved: it may not have been sent, and a refusal names a bounded number of keys.
 */
export function markConflicts(draft: Draft, keys: readonly string[], version: string): Draft {
  const moved = version !== draft.version;
  const items = new Map<string, Working>();
  for (const [id, item] of draft.items) {
    const refused = keys.includes(item.origin ?? '') || keys.includes(item.key) || (moved && (item.forced || (item.origin !== undefined && item.base === undefined)));
    items.set(id, refused ? { ...item, forced: false, conflict: true } : item);
  }

  return { ...draft, version, items };
}

/** Marks what a save of `sent` wrote or may have written: the changes of it that are still as they were sent. */
export function markSent(draft: Draft, sent: Draft): Draft {
  return { ...draft, items: new Map([...draft.items].map(([id, item]) => [id, item === sent.items.get(id) && isChanged(item) ? { ...item, sent: true } : item])) };
}

/** The draft without the keys that a save of `sent` wrote: what the person did since stays. None when nothing did. */
export function sinceSent(draft: Draft, sent: Draft): Draft | undefined {
  const items = [...draft.items].filter(([id, item]) => item !== sent.items.get(id));
  return items.length === 0 ? undefined : { ...draft, items: new Map(items) };
}

/** Whether the record shows the change as made. A value the record does not hold (a Secret's) cannot be told; its removal can. */
function written(item: Working, now: ObjectData): boolean {
  if (item.origin !== undefined && (item.removed || item.key !== item.origin) && now.entries.some((entry) => entry.key === item.origin)) {
    return false;
  }

  if (item.removed) {
    return true;
  }

  const entry = now.entries.find((one) => one.key === item.key);
  const current = entry === undefined ? undefined : storedContent(entry.stored);
  return current !== undefined && item.value !== undefined && sameContent(current, item.value);
}

/** The draft without what a save sent, did not hear of, and the record shows as written: the draft itself when there is nothing of that, and none when nothing is left. */
export function withoutWritten(draft: Draft, now: ObjectData): Draft | undefined {
  const items = [...draft.items].filter(([, item]) => item.sent !== true || !written(item, now));
  if (items.length === draft.items.size) {
    return draft;
  }

  return items.length === 0 ? undefined : { ...draft, items: new Map(items) };
}

/** Whether the key differs from what the cluster has: removed, renamed, a new value, or a key that is new. */
export function isChanged(item: Working): boolean {
  if (item.origin === undefined || item.removed || item.key !== item.origin) {
    return true;
  }

  return item.value !== undefined && (item.base === undefined || !sameContent(item.value, item.base));
}

/** Whether there is anything to save or to give up. */
export const isDirty = (draft: Draft | undefined): boolean => draft !== undefined && [...draft.items.values()].some(isChanged);

/** What the page does with the draft's keys, in the order a person reads them. */
export const itemsOf = (draft: Draft | undefined): readonly Working[] => (draft === undefined ? [] : [...draft.items.values()].filter(isChanged));

// --- what a save sends -----------------------------------------------------------------------------------------------------------------------------------------------------

/** One key of a save, as the draft says it. */
export type Change =
  | { readonly op: 'set'; readonly key: string; readonly value: Content; readonly base: Content | 'absent' | undefined; readonly force: boolean; readonly field: 'data' | 'binaryData' | undefined }
  | { readonly op: 'remove'; readonly key: string; readonly base: Content | undefined; readonly force: boolean };

/** What the draft writes: a removed key, a key that has a new value or a new name (the old name removed and the new one set), and a key that is new. A rename whose value was never read cannot be written: it is in the problems. */
export function changesOf(draft: Draft, data: ObjectData): readonly Change[] {
  const fields = new Map(data.entries.map((entry) => [entry.key, entry.field]));
  const changes: Change[] = [];
  for (const item of draft.items.values()) {
    if (!isChanged(item)) {
      continue;
    }

    if (item.origin === undefined) {
      if (item.value !== undefined) {
        changes.push({ op: 'set', key: item.key, value: item.value, base: 'absent', force: item.forced, field: undefined });
      }

      continue;
    }

    if (item.removed) {
      changes.push({ op: 'remove', key: item.origin, base: item.base, force: item.forced });
      continue;
    }

    if (item.key !== item.origin) {
      changes.push({ op: 'remove', key: item.origin, base: item.base, force: item.forced });
      if (item.value !== undefined) {
        changes.push({ op: 'set', key: item.key, value: item.value, base: 'absent', force: item.forced, field: fields.get(item.origin) });
      }

      continue;
    }

    if (item.value !== undefined) {
      changes.push({ op: 'set', key: item.key, value: item.value, base: item.base, force: item.forced, field: fields.get(item.origin) });
    }
  }

  return changes;
}

/** How the value of a set is written: as text, or as base64 of its bytes. A key keeps the field it is in (`binaryData` stays bytes); a new key is text when its value reads as text. */
export function encodingOf(change: Extract<Change, { readonly op: 'set' }>): 'text' | 'base64' {
  if (change.field === 'binaryData') {
    return 'base64';
  }

  return change.value.kind === 'text' || readsAsText(bytesOfContent(change.value)) ? 'text' : 'base64';
}

// --- what is wrong with it --------------------------------------------------------------------------------------------------------------------------------------------------

export type Problem = {
  /** The key of the draft it is about; undefined for the whole draft. */
  readonly id: string | undefined;
  readonly kind: 'empty' | 'invalid' | 'duplicate' | 'required' | 'size' | 'unread' | 'replaced' | 'locked' | 'conflict';
  readonly message: string;
};

/** The most an object may hold: its keys and their values together. */
export const MAX_BYTES = 1 << 20;

const KEY = /^[-._a-zA-Z0-9]+$/u;

/** What the API accepts as a key: letters, digits, dash, underscore and dot, at most 253 characters, and not `.` or `..`. */
export const isKey = (key: string): boolean => key.length > 0 && key.length <= 253 && KEY.test(key) && key !== '.' && key !== '..';

/** The keys a Secret of a type must hold, by the rule of the API server: every key of the list, or (the second) at least one of them. */
export type RequiredKeys = { readonly all: readonly string[]; readonly any: readonly string[] };

export function requiredKeys(type: string | undefined): RequiredKeys {
  switch (type) {
    case 'kubernetes.io/tls':
      return { all: ['tls.crt', 'tls.key'], any: [] };
    case 'kubernetes.io/dockerconfigjson':
      return { all: ['.dockerconfigjson'], any: [] };
    case 'kubernetes.io/dockercfg':
      return { all: ['.dockercfg'], any: [] };
    case 'kubernetes.io/ssh-auth':
      return { all: ['ssh-privatekey'], any: [] };
    case 'kubernetes.io/basic-auth':
      return { all: [], any: ['username', 'password'] };
    case 'bootstrap.kubernetes.io/token':
      return { all: ['token-id', 'token-secret'], any: [] };
    default:
      return { all: [], any: [] };
  }
}

/**
 * What stops a save: a key the cluster refused that the person has not answered, a key without a name or with one the API refuses, two keys with one name (a new key beside a key of the cluster counts), a key a Secret of its type
 * must hold, a rename whose value was never read, and more than an object may hold. The cluster is asked only when none of these is true. `type` is a Secret's type.
 */
export function problemsOf(draft: Draft, data: ObjectData): readonly Problem[] {
  const problems: Problem[] = [];
  const finals = new Map<string, number>();
  const sizes = new Map(data.entries.map((entry) => [entry.key, entry.size]));
  let total = 0;
  // A key of the cluster that the draft does not change stays as it is; one it changes is counted below, under the name it will have.
  for (const entry of data.entries) {
    const item = draft.items.get(entry.key);
    if (item === undefined || !isChanged(item)) {
      finals.set(entry.key, 1);
      total += entry.key.length + entry.size;
    }
  }

  for (const item of draft.items.values()) {
    if (!isChanged(item)) {
      continue;
    }

    if (item.conflict) {
      problems.push({ id: item.id, kind: 'conflict', message: 'Keep yours or use the cluster\'s' });
    }

    if (item.removed) {
      continue;
    }

    if (item.key === '') {
      problems.push({ id: item.id, kind: 'empty', message: 'Name the key' });
    } else if (!isKey(item.key)) {
      problems.push({ id: item.id, kind: 'invalid', message: 'Letters, digits, - _ . only' });
    }

    if (item.origin !== undefined && item.key !== item.origin && item.value === undefined) {
      problems.push({ id: item.id, kind: 'unread', message: 'Read the value to rename it' });
    }

    finals.set(item.key, (finals.get(item.key) ?? 0) + 1);
    total += item.key.length + (item.value === undefined ? (sizes.get(item.origin ?? '') ?? 0) : sizeOfContent(item.value));
  }

  for (const item of draft.items.values()) {
    if (isChanged(item) && !item.removed && item.key !== '' && (finals.get(item.key) ?? 0) > 1) {
      problems.push({ id: item.id, kind: 'duplicate', message: 'Another key has this name' });
    }
  }

  const need = requiredKeys(data.type);
  for (const key of need.all) {
    if (!finals.has(key) && (sizes.has(key) || draft.items.has(key))) {
      problems.push({ id: undefined, kind: 'required', message: `${data.type ?? 'This type'} needs ${key}` });
    }
  }

  if (need.any.length > 0 && !need.any.some((key) => finals.has(key)) && need.any.some((key) => sizes.has(key))) {
    problems.push({ id: undefined, kind: 'required', message: `${data.type ?? 'This type'} needs ${need.any.join(' or ')}` });
  }

  if (total > MAX_BYTES) {
    problems.push({ id: undefined, kind: 'size', message: 'Over 1 MiB' });
  }

  return problems;
}

// --- the cluster, meanwhile -------------------------------------------------------------------------------------------------------------------------------------------------

/** What the cluster has done to a key the person is changing. */
export type Standing = 'clean' | 'changed' | 'removed' | 'taken' | 'replaced';

/**
 * Whether the cluster has moved under a key of the draft, from the record the page now has. A key whose value the page holds is compared with what the person saw; a Secret's is not here, so it is told only by its size (a
 * different size is a different value; the same size may not be, and the cluster says so when the draft is saved). A key the person never saw is held to the version. A key the person added is taken when the cluster has one by that name.
 */
export function standingOf(item: Working, draft: Draft, now: ObjectData, incarnation: string | undefined): Standing {
  if (incarnation !== undefined && incarnation !== draft.incarnation) {
    return 'replaced';
  }

  if (item.forced && now.version === draft.version) {
    return 'clean';
  }

  const live = now.entries.find((entry) => entry.key === (item.origin ?? item.key));
  if (item.origin === undefined) {
    return live === undefined ? 'clean' : 'taken';
  }

  if (live === undefined) {
    return 'removed';
  }

  if (item.key !== item.origin && now.entries.some((entry) => entry.key === item.key)) {
    return 'taken';
  }

  if (item.base === undefined) {
    return now.version !== undefined && now.version !== draft.version ? 'changed' : 'clean';
  }

  const current = storedContent(live.stored);
  if (current !== undefined) {
    return sameContent(current, item.base) ? 'clean' : 'changed';
  }

  return live.size === sizeOfContent(item.base) ? 'clean' : 'changed';
}
