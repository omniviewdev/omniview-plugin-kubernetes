import { useMemo } from 'react';

import type { PersistentVolumeClaimRow } from '../kinds/persistentvolumeclaims/row';
import { storageClassDefinition } from '../kinds/storageclasses/definition';
import { useKindRows } from '../kinds/useKindRows';
import type { Rule } from '../kinds/verdicts';

// A claim that waits and names a StorageClass that does not exist: no check reads two objects, and the page can. The classes, one small list, are read only while such a claim is among the rows.

const waits = (row: PersistentVolumeClaimRow): boolean => row.status?.word === 'Pending' && row.storageClass !== undefined;

/**
 * The rule by which a claim of `claims` fails for its class, and whether the classes that say it are still on their way. Where they cannot be read, no claim is said to fail.
 */
export function useMissingClass(pluginID: string, connectionID: string | undefined, claims: readonly PersistentVolumeClaimRow[]): { readonly rule: Rule<PersistentVolumeClaimRow>; readonly reading: boolean } {
  const wanted = useMemo(() => claims.some(waits), [claims]);
  const classes = useKindRows(storageClassDefinition, { pluginID, connectionID: wanted ? connectionID : undefined });
  const whole = classes.complete && classes.failure === undefined;
  const names = useMemo(() => (whole ? new Set(classes.rows.map(({ name }) => name)) : undefined), [whole, classes.rows]);
  const rule = useMemo((): Rule<PersistentVolumeClaimRow> => (row) => (names !== undefined && waits(row) && !names.has(row.storageClass!) ? { word: 'No such StorageClass', role: 'error' } : undefined), [names]);
  const reading = wanted && !whole && classes.failure === undefined && classes.state.kind !== 'denied' && classes.state.kind !== 'unsupported';
  return { rule, reading };
}
