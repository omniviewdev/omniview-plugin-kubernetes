import type { ResourceRecord, Value } from '@omniviewdev/runtime/ui/v2';

import type { ResourceDraft } from './draft';
import { CLUSTER_METADATA, equal, parseSource, pointer, readDraftSource, resourceSourceBody, type SourceIdentity } from './source';
import { sameRepresentation, sameResource } from './sourceIdentity';

// A draft is the person's changes to the object it was started from, not a copy to write back. The server moves an object's revision for every write, a status
// report included, so what is sent is the latest object with those changes made to it: nothing the person did not edit is taken from the draft. A change the
// server made to a member the person also edited stops it. A list is one value: a change inside it is a change of the list.

type MapValue = Extract<Value, { kind: 'map' }>;
type Change = { readonly path: readonly string[]; readonly value: Value | undefined };

/** A field the person and the server both changed: its JSON Pointer, and the live value that stood in the way. */
export type Conflict = { readonly pointer: string; readonly seen: Value | undefined };

export type DraftPlan =
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'unchanged' }
  /** The live object already holds every change of the draft. */
  | { readonly kind: 'present' }
  | { readonly kind: 'conflict'; readonly conflicts: readonly Conflict[] }
  | {
    readonly kind: 'ready';
    /** The latest object with the person's changes. */
    readonly object: Value;
    readonly revision: string;
    /** The write stores what is already there: no newer object follows it. */
    readonly noop: boolean;
  };

function memberOf(map: MapValue, key: string): Value | undefined {
  return Object.hasOwn(map.value, key) ? map.value[key] : undefined;
}

function changesBetween(before: MapValue, after: MapValue, path: readonly string[], changes: Change[]): Change[] {
  for (const key of new Set([...Object.keys(before.value), ...Object.keys(after.value)])) {
    const was = memberOf(before, key);
    const is = memberOf(after, key);
    if (was?.kind === 'map' && is?.kind === 'map') changesBetween(was, is, [...path, key], changes);
    else if (!equal(was, is)) changes.push({ path: [...path, key], value: is });
  }
  return changes;
}

function changedUnderneath(before: Value, after: Value, path: readonly string[]): boolean {
  let was: Value | undefined = before;
  let is: Value | undefined = after;
  for (const key of path) {
    if (was?.kind !== 'map' || is?.kind !== 'map') return true;
    was = memberOf(was, key);
    is = memberOf(is, key);
  }
  return !equal(was, is);
}

/** What `value` holds at `path`: nothing below a member that is no map. */
function valueAt(value: Value, path: readonly string[]): Value | undefined {
  let at: Value | undefined = value;
  for (const key of path) at = at?.kind === 'map' ? memberOf(at, key) : undefined;
  return at;
}

/** `map` with one change made. A parent the server has since removed holds the person's member alone. */
function withChange(map: MapValue, [key, ...rest]: readonly string[], value: Value | undefined): MapValue {
  const child = rest.length === 0 ? undefined : memberOf(map, key);
  const next = rest.length === 0 ? value : withChange(child?.kind === 'map' ? child : { kind: 'map', value: {} }, rest, value);
  return {
    kind: 'map',
    value: next === undefined
      ? Object.fromEntries(Object.entries(map.value).filter(([name]) => name !== key))
      : { ...map.value, [key]: next },
  };
}

/** What saving `draft` over `current`, the record on screen, would write. */
export function planDraft(draft: ResourceDraft, current: ResourceRecord, identity: SourceIdentity): DraftPlan {
  const read = readDraftSource(draft.text, draft.baseline, identity);
  if (read.kind === 'invalid') return read;
  const revision = current.sourceRevision;
  if (!sameResource(draft.baseline, current) || revision === undefined) return { kind: 'invalid', message: `This draft belongs to the previous ${identity.kind}.` };
  if (!sameRepresentation(draft.baseline, current)) return { kind: 'invalid', message: `The live ${identity.kind} is read in another version. Reset the draft first.` };
  // Both sides are read by the same parser, so that only what the person typed differs.
  const changes = changesBetween(parseSource(draft.original) as MapValue, read.input as MapValue, [], []);
  if (changes.length === 0) return { kind: 'unchanged' };
  const newer = revision !== draft.baseline.sourceRevision;
  const latest = resourceSourceBody(current, identity) as MapValue;
  // A save that was not confirmed may have landed, someone made the same change, or Review took it from the latest: what is already stored is no change any more.
  const wanted = newer ? changes.filter(({ path, value }) => !equal(value, valueAt(latest, path), true)) : changes;
  if (wanted.length === 0) return { kind: 'present' };
  // Over the revision it was read at, the object goes as typed and the host refuses what the cluster owns. Over a newer one nothing of that is taken from the draft.
  if (newer) {
    const owned = wanted.filter(({ path: [member, name] }) => member === 'metadata' && CLUSTER_METADATA.has(name));
    if (owned.length > 0) {
      return { kind: 'invalid', message: `The cluster owns ${owned.map(({ path }) => pointer(path)).join(', ')}. Put it back as it was read to save over the newer ${identity.kind}. Nothing was sent.` };
    }
  }
  const conflicts: Conflict[] = [];
  for (const { path } of wanted) {
    if (!changedUnderneath(read.saved, latest, path)) continue;
    const at = pointer(path);
    const seen = valueAt(latest, path);
    // The person kept their value over this one; a value that changed again stands in the way anew.
    if (draft.accepted?.has(at) !== true || !equal(draft.accepted.get(at), seen)) conflicts.push({ pointer: at, seen });
  }
  if (conflicts.length > 0) return { kind: 'conflict', conflicts };
  const object = wanted.reduce((map, { path, value }) => withChange(map, path, value), latest);
  return { kind: 'ready', object, revision, noop: equal(object, latest, true) };
}
