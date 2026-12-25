import { useTableSignalDemand, type HostRecord, type TableSignalDemand } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react';

import type { KindDefinition, KindRow } from '../kinds/definition';

import { currentRead, lastRead, OFF, SIGNALS, UNREAD, type MetricRead } from './words';

// The CPU and memory of a list's rows. The host draws the table, so the list's page asks the host for the rows on screen (the runtime's table signal demand) and makes the
// answers known to the cells by row, not by React context.

/** The host asks again this often. A current value has no window. */
const INTERVAL_MS = 30_000;
const NONE: readonly string[] = [];

const PENDING: MetricRead = { kind: 'pending' };

// Each list on screen holds its latest demand in one ref, and its rows point at that ref. A row two lists show is read by the one that listed it last.
const listed = new WeakMap<object, RefObject<TableSignalDemand | undefined>>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const publish = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

/** The list page's part: the two signals of the rows whose cells are mounted. A kind without metrics asks nothing. */
export function useListMetrics<TRow extends KindRow>(kind: KindDefinition<TRow>, pluginID: string, connectionID: string | undefined, rows: readonly TRow[]): void {
  const measured = kind.metrics !== undefined;
  const recordsByBody = useMemo(() => {
    const records = new WeakMap<object, HostRecord>();
    if (kind.metrics !== undefined) {
      for (const row of rows) {
        const record = kind.model.record?.(row);
        if (record !== undefined) {
          records.set(row, record);
        }
      }
    }

    return records;
  }, [kind, rows]);
  const demand = useTableSignalDemand({
    ownerPluginID: pluginID,
    ownerConnectionID: connectionID ?? '',
    resourceKey: kind.type,
    signalIDs: measured ? SIGNALS : NONE,
    recordsByBody,
    intervalMs: INTERVAL_MS,
    enabled: measured && connectionID !== undefined,
  });
  const latest = useRef<TableSignalDemand | undefined>(undefined);
  useEffect(() => {
    if (measured) {
      latest.current = demand;
      publish();
    }
  }, [measured, demand]);
  useEffect(() => {
    if (measured) {
      for (const row of rows) {
        listed.set(row, latest);
      }

      publish();
    }
  }, [measured, rows]);
}

function readOf(demand: TableSignalDemand | undefined, row: object, signal: string): MetricRead {
  if (demand === undefined) {
    return PENDING;
  }

  const token = demand.tokenFor(row);
  const result = token === undefined ? undefined : demand.metrics.get(token)?.get(signal);
  if (result === undefined) {
    const last = lastRead(demand.lastOf(row, signal));
    if (last !== undefined) {
      return { kind: 'value', ...last };
    }

    if (demand.off) {
      return { kind: 'none', reason: OFF };
    }

    return demand.isLoadingFor(row, signal) ? PENDING : { kind: 'none', reason: UNREAD };
  }

  return currentRead(result);
}

/** A cell's reader of its row: the row is one of the list's demand while the cell is mounted. */
export function useMetricRead(row: object, signal: string): MetricRead {
  const demand = useSyncExternalStore(subscribe, () => listed.get(row)?.current);
  const register = demand?.register;
  useEffect(() => register?.(row), [register, row]);
  return readOf(demand, row, signal);
}
