import { useConnections, type PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { connectionName, type Nameable } from '../../connection';

import { admit, change as changeRecord, dismiss, MIGRATION_KEY, recorded, type MigrationV1 } from './migration';
import { LIMITS, ORGANIZATION_KEY, pinAll } from './schema';
import { useAnswered, useOrganization, useStored, type Organization } from './store';

// The import of the previous version's pins (`docs/status/LK16-design-k8s.md`; the first kind, which the others append to). The previous version kept its pins under `cluster_favorites`: a list of text, each a kubeconfig CONTEXT NAME, in the order they were pinned. A context
// name is never a key here (a key is `<slug>-<10 hex>`, `pkg/connid`): each is looked up, exactly, in the `data.context` of the plugin's own connections and is applied only when ONE connection has it. The previous key is only READ, as a snapshot (`useStored` gives
// this file no way to write it); what is written is `organization.v1` and the record, and the record holds old ids and no name.

/** The previous version's key of the pins. */
export const LEGACY_PINS = 'cluster_favorites';
const MARK = 'pin';
const KEYS = [ORGANIZATION_KEY, MIGRATION_KEY, LEGACY_PINS];

/** The old key's value as a list of old ids, each once, in order. What is not stored, not JSON (the store then holds no value), or not a list of text holds none: nothing to import, never an error. */
export const legacyIds = (value: unknown): readonly string[] => (Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id !== ''))] : []);

/** An old id that one connection answers to: the connection's key, and the name the pages call it. */
export type Found = { readonly id: string; readonly key: string; readonly name: string };

/** What an import would do now. */
export type Plan = {
  /** Pinned by the import, in the old order. */
  readonly add: readonly Found[];
  /** Pinned already: kept as they are, and recorded all the same, so that one the person unpins later is not pinned again. */
  readonly kept: readonly Found[];
  /** Past the limit of pins, and so left out. */
  readonly left: readonly Found[];
  /** Old ids that no connection listed has as its context, and that two or more have (applied to none). */
  readonly none: readonly string[];
  readonly many: readonly string[];
  /** How many old ids were read, done or not. */
  readonly read: number;
};

/** The plan for the old `ids`, over the connections `listed` now, the keys `pinned` and the record: an id the record holds is done and is nowhere in it. */
export function planOf(ids: readonly string[], listed: ReadonlyArray<Nameable & { readonly id: string }>, pinned: readonly string[], record: MigrationV1): Plan {
  const byContext = new Map<string, Array<(typeof listed)[number]>>();
  for (const connection of listed) {
    const context = connection.data?.context;
    if (typeof context === 'string') {
      byContext.set(context, [...(byContext.get(context) ?? []), connection]);
    }
  }

  const held = new Set(pinned);
  const [add, kept, left, none, many]: [Found[], Found[], Found[], string[], string[]] = [[], [], [], [], []];
  for (const id of ids) {
    const found = byContext.get(id) ?? [];
    const [only] = found;
    if (record.marks.get(id)?.includes(MARK)) {
      continue;
    }

    if (only === undefined || found.length > 1) {
      (only === undefined ? none : many).push(id);
    } else {
      const one = { id, key: only.id, name: connectionName(only, listed) };
      (held.has(one.key) ? kept : add.length < LIMITS.pins - pinned.length ? add : left).push(one);
    }
  }

  return { add, kept, left, none, many, read: ids.length };
}

/**
 * Brings a plan across: the pins first, as ONE union written to `organization.v1` as the host holds it now (the ones pinned already stay where they are), and THEN the record of every old id the plan names. Whatever fails stops the run and says why. A run again over what is
 * there now adds no pin and writes the record, and one with nothing new writes nothing: both operations return the document itself when there is nothing to change.
 */
export async function run(organization: Pick<Organization, 'change'>, record: PluginData, plan: Plan): Promise<string | undefined> {
  return (await organization.change(pinAll(plan.add.map(({ key }) => key)))) ?? changeRecord(record, recorded([...plan.add, ...plan.kept].map(({ id }) => id), MARK, Date.now()));
}

export type Importing = {
  readonly plan: Plan;
  readonly record: MigrationV1;
  /** The record's store: what "Not now" is remembered by until the page is loaded again. */
  readonly store: PluginData;
  readonly dismiss: () => Promise<string | undefined>;
  readonly run: () => Promise<string | undefined>;
};

/** The import as a page has it, once the host has answered the pins, the record and the previous key and the plugin's connections are listed. Nothing where the host keeps no saved data, and where the pins or the record cannot be read (a later version, another shape, a read that failed): nothing would be written. */
export function useImport(plugin: string): Importing | undefined {
  const { connections } = useConnections({ plugin });
  const organization = useOrganization(plugin);
  const { store: older, snapshot: old } = useStored(plugin, LEGACY_PINS);
  const { store, snapshot } = useStored(plugin, MIGRATION_KEY);
  const answered = useAnswered(plugin, KEYS);
  const listed = connections.data;
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  return useMemo(() => {
    if (older === undefined || store === undefined || organization === undefined || organization.sentence !== undefined || snapshot.phase === 'error' || !answered || listed === undefined || admitted.kind !== 'ready') {
      return undefined;
    }

    const plan = planOf(legacyIds(old.value), listed, organization.pins, admitted.document);
    return { plan, record: admitted.document, store, dismiss: () => changeRecord(store, dismiss), run: () => run(organization, store, plan) };
  }, [older, store, organization, snapshot.phase, answered, listed, admitted, old.value]);
}
