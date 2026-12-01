import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import { legacyIds, planOf, run } from './import';
import { admit, type MigrationV1 } from './migration';
import { admit as admitPins, LIMITS } from './schema';
import { change, SENTENCES } from './store';
import { diskOf, type Disk } from './testing';

// The import of the pins (`import.ts`): how an old id is matched to a connection, what a plan keeps and leaves out, and what a run writes and in what order. The host's saved data is a stand-in with the host's own rules (`testing.ts`).

const conn = (id: string, context: unknown) => ({ id, name: id, data: context === undefined ? undefined : { context } });
const LISTED = [conn('use1-1', 'prod-use1'), conn('apse2-1', 'prod-apse2'), conn('apse2-2', 'prod-apse2'), conn('dev-1', 'kind-dev'), conn('none-1', undefined), conn('num-1', 7), conn('case-1', 'Prod-Eu'), conn('proto-1', '__proto__'), conn('cafe-1', 'caf\u00e9')];
const IDS = ['prod-use1', 'kind-dev', 'gone'];
const record = (stored?: unknown): MigrationV1 => {
  const admitted = admit(stored);
  if (admitted.kind !== 'ready') {
    throw new Error('the record was not read');
  }

  return admitted.document;
};
const keys = (found: readonly { readonly key: string }[]) => found.map(({ key }) => key);
const pinsOf = (disk: Disk) => {
  const admitted = admitPins(disk.stored());
  return admitted.kind === 'ready' ? admitted.organization.pins : [];
};

describe('the old ids', () => {
  it('are the old key\'s list of text, each once and in order; what is not stored, not a list or not text holds none, and never throws', () => {
    expect(legacyIds(['b', 'a', 'b', '', 7, null, { a: 1 }, 'c'])).toEqual(['b', 'a', 'c']);
    expect([undefined, null, 'a', 7, true, {}, { 0: 'a' }].flatMap((value) => legacyIds(value))).toEqual([]);
  });

  it('are applied to the one connection whose `data.context` is exactly the id, and to none otherwise: no match is not found, two are applied to neither, and nothing is folded, trimmed, normalized or taken from a prototype', () => {
    const plan = planOf(['prod-use1', 'prod-apse2', 'gone', 'PROD-EU', ' kind-dev', 'kind-dev', '__proto__', 'constructor', 'toString', 'none-1', '7', 'caf\u00e9', 'cafe\u0301'], LISTED, [], record());
    expect(keys(plan.add)).toEqual(['use1-1', 'dev-1', 'proto-1', 'cafe-1']);
    expect([plan.none, plan.many, plan.read]).toEqual([['gone', 'PROD-EU', ' kind-dev', 'constructor', 'toString', 'none-1', '7', 'cafe\u0301'], ['prod-apse2'], 13]);
  });

  it('are left out of a plan that the record holds for the pin, kept when pinned already (at the limit too), and counted against the limit: what does not fit is left out whole, in order', () => {
    const held = record({ version: 1, imported: { connections: { 'prod-use1': ['pin'], 'kind-dev': ['tags'] } } });
    const plan = planOf(['prod-use1', 'kind-dev', '__proto__'], LISTED, ['proto-1'], held);
    expect([keys(plan.add), keys(plan.kept), plan.none]).toEqual([['dev-1'], ['proto-1'], []]);
    const fill = (...more: string[]) => [...Array.from({ length: LIMITS.pins - 1 }, (_, at) => `k${String(at)}`), ...more];
    const [near, full] = [planOf(['prod-use1', 'kind-dev', '__proto__'], LISTED, fill(), record()), planOf(['prod-use1', 'kind-dev', '__proto__'], LISTED, fill('use1-1'), record())];
    expect([keys(near.add), keys(near.left)]).toEqual([['use1-1'], ['dev-1', 'proto-1']]);
    expect([keys(full.add), keys(full.kept), keys(full.left)]).toEqual([[], ['use1-1'], ['dev-1', 'proto-1']]);
  });
});

/** The host's two keys as a run writes them, each over a disk of its own: every swap is logged by key, and refused while its key is made to fail. */
function rig(pinned: readonly string[] = ['keep']) {
  const disks = { organization: diskOf({ version: 1, pins: pinned }), migration: diskOf() };
  const log: string[] = [];
  const failing = new Set<string>();
  const store = (key: 'organization' | 'migration'): PluginData => {
    const window = disks[key].window();
    return {
      ...window,
      swap: (revision, value) => {
        log.push(key);
        return failing.has(key) ? Promise.resolve({ kind: 'failed', error: new Error('disk') }) : window.swap(revision, value);
      },
    };
  };
  const [organization, migration] = [store('organization'), store('migration')];
  const plan = (ids: readonly string[]) => planOf(ids, LISTED, pinsOf(disks.organization), record(disks.migration.stored()));
  const go = (ids: readonly string[], made = plan(ids)) => run({ change: (operation) => change(organization, operation) }, migration, made);
  return { disks, log, failing, plan, go };
}

describe('a run', () => {
  it('writes the pins as one union over what is there and THEN the record, each key whole by one swap: the pins stay where they were, the record names every old id of the plan, with when, and none that is not, and a second run with nothing new writes nothing', async () => {
    const { disks, log, go } = rig(['dev-1', 'keep']);
    expect(await go(IDS)).toBeUndefined();
    expect(log).toEqual(['organization', 'migration']);
    expect(pinsOf(disks.organization)).toEqual(['dev-1', 'keep', 'use1-1']);
    expect(disks.migration.stored()).toEqual({ version: 1, at: expect.any(Number), imported: { connections: { 'prod-use1': ['pin'], 'kind-dev': ['pin'] } } });
    log.length = 0;
    expect([await go(IDS), log]).toEqual([undefined, []]);
  });

  it('writes what the plan names and no more: the record never holds what the limit left out (a later run retries it), and a pin that was there when the plan was made and is gone now is not pinned again', async () => {
    const full = rig(Array.from({ length: LIMITS.pins - 1 }, (_, at) => `k${String(at)}`));
    expect(await full.go(IDS)).toBeUndefined();
    expect([[...record(full.disks.migration.stored()).marks.keys()], keys(full.plan(IDS).left)]).toEqual([['prod-use1'], ['dev-1']]);

    const stale = rig(['keep', 'use1-1']);
    const made = stale.plan(IDS);
    stale.disks.organization.plant({ version: 1, pins: ['keep'] });
    expect(await stale.go(IDS, made)).toBeUndefined();
    expect([pinsOf(stale.disks.organization), [...record(stale.disks.migration.stored()).marks.keys()]]).toEqual([['keep', 'dev-1'], ['kind-dev', 'prod-use1']]);
  });

  it('a failed write leaves a state that a run again completes: a failed pins write records nothing, and a failure past the pins and before the record leaves the pins, adds no pin the next time, writes the record, and then nothing is written', async () => {
    const first = rig();
    first.failing.add('organization');
    expect([await first.go(IDS), first.log, first.disks.migration.writes()]).toEqual([SENTENCES.unsaved, ['organization'], 0]);

    const { disks, log, failing, plan, go } = rig();
    failing.add('migration');
    expect([await go(IDS), log, disks.organization.writes(), disks.migration.writes()]).toEqual([SENTENCES.unsaved, ['organization', 'migration'], 1, 0]);
    failing.clear();
    log.length = 0;
    expect([keys(plan(IDS).add), keys(plan(IDS).kept)]).toEqual([[], ['use1-1', 'dev-1']]);
    expect([await go(IDS), log, disks.organization.writes(), pinsOf(disks.organization), [...record(disks.migration.stored()).marks.keys()]]).toEqual([undefined, ['migration'], 1, ['keep', 'use1-1', 'dev-1'], ['prod-use1', 'kind-dev']]);
    log.length = 0;
    expect([await go(IDS), log]).toEqual([undefined, []]);
  });
});
