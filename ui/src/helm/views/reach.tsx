import { Badge, Chip } from '@omniviewdev/kit';

import type { ObjectId } from './facts';
import { grantIds, grantWord, some, type Grant, type Reached, type Unjudged } from './operations';
import { Unknown } from './parts';
import styles from './views.module.css';

// How far a change reaches: beyond the namespace of the release, and into what its rights open. What nobody could judge is said as such.

/** What of the reach a person can look for. */
export type Risk = Grant | 'others' | 'unknown';
const riskIds: readonly Risk[] = [...grantIds, 'others', 'unknown'];
const riskWord = (risk: Risk) => risk === 'others' ? 'Other namespace' : risk === 'unknown' ? 'Unknown rights' : grantWord(risk);

/** The reach of a plan, by object. */
export type ReachIndex = { readonly of: (id: ObjectId) => ObjectReach | undefined; readonly some: boolean };
type ObjectReach = { readonly everywhere: boolean; readonly others: boolean; readonly grants: readonly Grant[]; readonly to: readonly string[]; readonly unknown?: Unjudged['why'] | undefined };
export function reachIndex(reach: Reached | undefined): ReachIndex {
  const cluster = new Set(reach?.cluster), others = new Set(reach?.others), rights = new Map(reach?.rights.map(right => [right.id, right])), unknown = new Map(reach?.unknown.map(({ id, why }) => [id, why]));
  return {
    some: cluster.size + others.size + rights.size + unknown.size > 0,
    of: id => cluster.has(id) || others.has(id) || rights.has(id) || unknown.has(id) ? { everywhere: cluster.has(id), others: others.has(id), grants: rights.get(id)?.grants ?? [], to: rights.get(id)?.to ?? [], unknown: unknown.get(id) } : undefined,
  };
}
export const hasRisk = (reach: ObjectReach | undefined, risk: Risk) => reach !== undefined && (risk === 'others' ? reach.others : risk === 'unknown' ? reach.unknown !== undefined : reach.grants.includes(risk));
/** What a person looks at first. That an operator decides over its own objects is ordinary. */
export const isWeighty = (reach: ObjectReach | undefined) => reach !== undefined && (reach.grants.length > 0 || reach.others || (reach.unknown !== undefined && reach.unknown !== 'operator'));
/** Each risk with the number of the objects that have it, the heaviest first. */
export const risksIn = (index: ReachIndex, ids: readonly ObjectId[]) => riskIds.map(risk => ({ risk, count: ids.filter(id => hasRisk(index.of(id), risk)).length })).filter(({ count }) => count > 0)
  .map(({ risk, count }) => ({ risk, label: `${count} ${riskWord(risk)}` }));

const reasons: Record<Unjudged['why'], string> = { role: 'Its role could not be read', account: 'The bindings of its account could not be read', operator: 'Its operator decides what it makes', other: 'Its rights were not judged' };
/** The reach of one object. Two words have room, and the others are in the tip of the count. `grown`: the object is there already, and gets these rights besides. */
export function Reach({ reach, grown = false }: { readonly reach: ObjectReach; readonly grown?: boolean }) {
  const { everywhere, others, grants, to, unknown } = reach, tip = to.length ? `For ${some(to.map(name => name.replace('/', ' ')), 3)}` : undefined;
  const words = [...(everywhere ? [{ word: 'Cluster-wide' }] : []), ...(others ? [{ word: 'Other namespace', tone: 'warning' as const }] : []), ...grants.map(grant => ({ word: `${grown ? '+ ' : ''}${grantWord(grant)}`, tone: 'warning' as const, tip }))];
  const rest = words.slice(2).map(({ word }) => word);
  return <span className={styles.reach}>
    {words.slice(0, 2).map(({ word, ...looks }) => <Chip key={word} size="small" {...looks}>{word}</Chip>)}
    {rest.length > 0 && <Badge icon="plus" tone="warning" label={rest.join(', ')} count={rest.length} />}
    {unknown && <Unknown word={words.length < 2} why={reasons[unknown]} />}
  </span>;
}
