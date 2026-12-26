import { valueOf, type Edge, type Member, type Neighbour, type ObjectId, type ReleaseFacts } from './facts';
import { isPod } from './objects';

// What a person looks at stays what it was until they look at something else, also when the cluster takes it away.

export const edgeId = ({ from, to }: Edge) => `${from}>${to}`;

/** Why the page does not show it as it is now. An object that a list leaves out can still be there. */
export type Lost = 'Deleted' | 'Not listed';
export type Looked = {
  readonly on: string; readonly lost?: Lost | undefined; readonly uid?: string | undefined;
  /** As it was seen last. */
  readonly object?: Member | Neighbour | undefined; readonly edge?: Edge | undefined;
};

const ownerOf = (id: ObjectId, members: readonly Member[]): Member | undefined => {
  let at = members.find(item => item.id === id);
  while (at?.relation === 'controller') { const { owner } = at; at = members.find(item => item.id === owner); }
  return at;
};
/** Every Pod that is there is listed, so one that is not listed is not there. */
function listsPodsOf(object: Member | Neighbour, { members, pods }: ReleaseFacts) {
  const read = pods.state === 'known' ? pods.value : undefined;
  return object.relation === 'controller' && isPod(object.ref) && read !== undefined && !read.more && !read.ended && !read.gap && ownerOf(object.owner, members)?.live.state === 'known';
}

/** The facts are made anew with each answer. What did not change in them is no news. */
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function lookAt(kept: Looked | undefined, facts: ReleaseFacts | undefined, on: string | undefined): Looked | undefined {
  if (!on) return undefined;
  const before = kept?.on === on ? kept : undefined;
  if (!facts || before?.lost === 'Deleted') return before;
  const edge = valueOf(facts.traffic)?.find(item => edgeId(item) === on);
  if (edge) return before && !before.lost && before.edge?.field === edge.field ? before : { on, edge };
  const object = facts.members.find(item => item.id === on) ?? facts.neighbours.find(item => item.id === on);
  if (!object) return before && (before.lost ? before : { ...before, lost: before.object && listsPodsOf(before.object, facts) ? 'Deleted' : 'Not listed' });
  const { live } = object, uid = live.state === 'known' ? live.value.uid : undefined;
  // Another one under the same name is not the one that was looked at.
  if (before?.uid && (live.state === 'absent' || (uid && uid !== before.uid))) return { ...before, lost: 'Deleted' };
  return before && !before.lost && same(before.object, object) ? before : { on, object, uid: uid ?? before?.uid };
}
