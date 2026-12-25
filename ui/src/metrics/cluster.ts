import { useSignalQuery, type SignalQuery, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { nodeRecord, type NodeRow } from '../kinds/nodes/row';
import type { ClusterRow, Value } from '../overview/model';

import { nodeReferences } from './bounds';
import { amount, CURRENT_WORDS, currentRead, lastRead, OFF, RESOURCES, shareOf, SIGNALS, UNREAD, type MetricRead } from './words';

// The CPU and memory of the cluster: what its Nodes use over what they can allocate. A total is said only when every Node answered: one that leaves a Node out is not the cluster's.

const INTERVAL_MS = 30_000;
/** The subjects of one query, the most the host takes. */
const PER_QUERY = 256;
/** A fixed number of queries, so this is the most Nodes that are totalled. */
const MAX_NODES = 4 * PER_QUERY;

/** The Nodes the page holds, as their list's read says them. */
type Nodes = { readonly rows: readonly NodeRow[]; readonly complete: boolean };

function useCurrent(subjects: readonly SignalSubjectRequest[]): SignalQuery {
  return useSignalQuery({ subjects, signals: SIGNALS, intervalMs: INTERVAL_MS, enabled: subjects.length > 0 });
}

function totalOf(queries: ReadonlyArray<{ readonly query: SignalQuery; readonly subjects: readonly SignalSubjectRequest[] }>, rows: readonly NodeRow[], { id, label, signal, unit }: (typeof RESOURCES)[number]): Value {
  let used = 0;
  let allocatable = 0;
  let without = 0;
  let at = 0;
  for (const { query, subjects } of queries) {
    for (const subject of subjects) {
      const result = query.resultOf(subject, signal);
      let read: MetricRead;
      if (result !== undefined) {
        read = currentRead(result);
      } else if (query.off) {
        // Off, a total is said of what a person has just asked for, never of old values.
        const last = lastRead(query.lastOf(subject, signal));
        if (last === undefined || last.age !== undefined) {
          return { kind: 'words', text: OFF };
        }

        read = { kind: 'value', value: last.value };
      } else {
        return query.phase === 'ready' || query.phase === 'error' ? { kind: 'words', text: UNREAD } : { kind: 'loading' };
      }

      if (read.kind === 'value') {
        used += read.value;
      } else if (result === undefined || result.status === 'ok' || result.status === 'missing') {
        without += 1;
      } else {
        return { kind: 'words', text: CURRENT_WORDS[result.status] };
      }

      const row = rows[at];
      at += 1;
      const [of] = row === undefined ? [] : nodeReferences(nodeRecord(row), id);
      if (of === undefined) {
        return { kind: 'words', text: 'Not totalled: a node reports no allocatable amount.' };
      }

      allocatable += of.value;
    }
  }

  if (without > 0) {
    return { kind: 'words', text: `${without.toLocaleString('en-US')} of ${rows.length.toLocaleString('en-US')} nodes ${without === 1 ? 'has' : 'have'} no sample` };
  }

  // `3.2 of 16 cores`: the unit is said once where both figures have it.
  const whole = amount(allocatable, unit);
  const [figure, word] = amount(used, unit).split(' ');
  const text = whole.endsWith(` ${word}`) ? `${figure} of ${whole}` : `${figure} ${word} of ${whole}`;
  const { tone } = shareOf(used, { role: 'ceiling', name: 'Allocatable', value: allocatable }, unit);
  return { kind: 'ratio', value: used / allocatable, label, text, ...(tone === undefined ? {} : { tone }) };
}

/** The Cluster section's CPU and Memory rows. None of a cluster with no Node. */
export function useClusterUsage(pluginID: string, { rows, complete }: Nodes): readonly ClusterRow[] {
  const countable = complete && rows.length <= MAX_NODES;
  const subjects = useMemo(
    () =>
      (countable ? rows : []).flatMap((row) => {
        const record = nodeRecord(row);
        return record === undefined ? [] : [{ pluginId: pluginID, route: record.route, reference: record.record.reference }];
      }),
    [pluginID, rows, countable],
  );
  const [first, second, third, fourth] = useMemo(() => [0, 1, 2, 3].map((part) => subjects.slice(part * PER_QUERY, (part + 1) * PER_QUERY)), [subjects]) as [
    SignalSubjectRequest[],
    SignalSubjectRequest[],
    SignalSubjectRequest[],
    SignalSubjectRequest[],
  ];
  const queries = [
    { query: useCurrent(first), subjects: first },
    { query: useCurrent(second), subjects: second },
    { query: useCurrent(third), subjects: third },
    { query: useCurrent(fourth), subjects: fourth },
  ];
  if (rows.length === 0 && complete) {
    return [];
  }

  return RESOURCES.map((resource) => {
    let value: Value;
    if (rows.length > MAX_NODES) {
      value = { kind: 'words', text: 'Not totalled: more than 1,024 nodes.' };
    } else if (!complete) {
      value = rows.length === 0 ? { kind: 'loading' } : { kind: 'words', text: 'Not totalled: the list of nodes is not complete.' };
    } else {
      value = totalOf(queries, rows, resource);
    }

    return { id: resource.id, label: resource.label, value };
  });
}
