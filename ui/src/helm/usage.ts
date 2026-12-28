import { useSignalQuery, type HostRecord, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

import { currentRead, lastRead, OFF, RESOURCES, SIGNALS, UNREAD, usageText } from './host';
import { homeOf, valueOf, type Member, type ObjectId, type ReleaseFacts, type Usage, type Used } from './views/facts';

// What the Pods of one release use now. The answer about the release names its Pods, so nothing is read to ask for them.

const EVERY_MS = 30_000;
/** The Pods of a restart come and go one after the other. They are asked for once, when it is quiet. */
const QUIET_MS = 3_000;
/** As many as one question of the host may have. */
const MOST = 256;
const PENDING: Used = { state: 'pending' };
const UNITS = { cpu: 'cores', memory: 'bytes' } as const;
const format: Usage['format'] = (amount, of) => usageText(amount, UNITS[of]);

type Asked = { /** The cluster and the release. */ readonly place: string; readonly key: string; readonly subjects: ReadonlyMap<ObjectId, SignalSubjectRequest> };
/** The Pods as the host's signals name them: at the address of the release's own cluster, each with the UID that tells it from a later one of its name. */
function askedOf(plugin: string, record: Pick<HostRecord, 'route' | 'record'> | undefined, facts: Pick<ReleaseFacts, 'members' | 'release'> | undefined): Asked {
  const subjects = new Map<ObjectId, SignalSubjectRequest>();
  for (const { id, ref, live } of record && facts ? facts.members : []) {
    const uid = ref.kind === 'Pod' && ref.group === '' ? valueOf(live)?.uid : undefined;
    if (!uid || subjects.size === MOST) continue;
    const { provider, authority } = record!.record.reference.address;
    subjects.set(id, { pluginId: plugin, route: record!.route, reference: { address: { provider, authority, type: 'k8s:/pods', scope: [{ dimension: 'namespace', value: ref.namespace ?? homeOf(facts!.release) }], id: ref.name }, incarnation: uid } });
  }
  const place = JSON.stringify([record?.route.connection, record?.record.reference.address]);
  return { place, key: JSON.stringify([place, [...subjects].map(([id, { reference }]) => [id, reference?.incarnation]).sort()]), subjects };
}
/** The last one, once it is the same for a while. The first Pods are not waited for, nor those of another cluster or release. */
function useQuiet(next: Asked): Asked {
  // The compiler passed this over while the hook-dependency suppression below was one it reads; it still must.
  'use no memo';
  const [settled, settle] = useState(next);
  const first = settled.key !== next.key && (settled.subjects.size === 0 || settled.place !== next.place);
  if (first) settle(next);
  const { key } = next, waits = !first && settled.key !== key;
  // A later answer about the same Pods is no change.
  useEffect(() => {
    if (!waits) return undefined;
    const timer = setTimeout(() => { settle(next); }, QUIET_MS);
    return () => { clearTimeout(timer); };
    // oxlint-disable-next-line react/exhaustive-deps -- `key` says all of `next`.
  }, [waits, key]);
  return first ? next : settled;
}

export function useUsage(plugin: string, record: Pick<HostRecord, 'route' | 'record'> | undefined, facts: Pick<ReleaseFacts, 'members' | 'release'> | undefined, shown: boolean): Usage | undefined {
  const now = useMemo(() => askedOf(plugin, record, facts), [plugin, record, facts]), { subjects } = useQuiet(now);
  const enabled = shown && subjects.size > 0, list = useMemo(() => [...subjects.values()], [subjects]);
  const query = useSignalQuery({ subjects: list, signals: SIGNALS, intervalMs: EVERY_MS, enabled });
  return useMemo(() => {
    if (!enabled) return undefined;
    let measured = false;
    const used = (subject: SignalSubjectRequest, signal: string): Used => {
      const result = query.resultOf(subject, signal), read = result && currentRead(result);
      // Where nothing measures Pods, no column says so in every row.
      measured ||= result !== undefined && result.status !== 'unsupported';
      if (read) return read.kind === 'value' ? { state: 'value', value: read.value } : { state: 'none', reason: read.kind === 'none' ? read.reason : UNREAD };
      const last = lastRead(query.lastOf(subject, signal));
      measured ||= last !== undefined;
      return last ? { state: 'value', ...last } : query.off ? { state: 'none', reason: OFF } : query.phase === 'loading' ? { state: 'pending' } : { state: 'none', reason: UNREAD };
    };
    // Only of the Pods that are on the page now. One that came since is on its way: its name can be that of a Pod before it, and the value of that one is not its own.
    const reads = new Map([...now.subjects].map(([id, { reference }]) => {
      const subject = subjects.get(id), same = subject !== undefined && subject.reference?.incarnation === reference?.incarnation;
      return [id, same ? { cpu: used(subject, RESOURCES[0].signal), memory: used(subject, RESOURCES[1].signal) } : { cpu: PENDING, memory: PENDING }] as const;
    }));
    if (!measured) return undefined;
    let cpu = 0, memory = 0, pods = 0;
    for (const read of reads.values()) {
      // A value of long ago says so in its row, and is no part of what they use now.
      if (read.cpu.state !== 'value' || read.memory.state !== 'value' || read.cpu.age || read.memory.age) continue;
      cpu += read.cpu.value; memory += read.memory.value; pods += 1;
    }
    return { of: (pod: Member['id']) => reads.get(pod), together: pods ? { cpu, memory, pods } : undefined, format };
  }, [enabled, now, subjects, query]);
}
