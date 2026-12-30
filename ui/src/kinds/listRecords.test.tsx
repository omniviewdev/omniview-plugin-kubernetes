import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { useConnections, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listReads, type KindDefinition, type KindRow } from './definition';
import { listPage } from './list';
import { checkListRecords } from './listRecords.testing';
import { objectsOf, recordOf, type Captured } from './objects.testing';
import { podDefinition } from './pods/definition';
import { rowModel } from './rows';
import { hostRecord } from './testing';

import { detailTarget, PAGED_KINDS } from './index';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => (await import('./listRecords.testing')).noData(await load<typeof runtime>()));

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T10:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

const SEVERAL = ['nodes', 'namespaces', 'pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'services', 'ingresses'];

const workload = (uid: string, spec: object, status: object): Captured => ({ metadata: { name: 'made', namespace: 'shop', uid }, spec, status } as Captured);

/** Objects that show what none of the fixtures does: a choice of a filter that no object matches is not proven. */
const MADE: Readonly<Record<string, readonly Captured[]>> = {
  pods: [workload('guaranteed', { containers: [{ name: 'app' }] }, { phase: 'Running', qosClass: 'Guaranteed' })],
  deployments: [workload('recreate', { replicas: 1, strategy: { type: 'Recreate' } }, { replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 })],
  statefulsets: [workload('on-delete', { replicas: 3, updateStrategy: { type: 'OnDelete' } }, { replicas: 3, updatedReplicas: 1, readyReplicas: 3, availableReplicas: 3 })],
  daemonsets: [
    workload('updating', { updateStrategy: { type: 'OnDelete' } }, { desiredNumberScheduled: 3, currentNumberScheduled: 3, updatedNumberScheduled: 1, numberReady: 3, numberAvailable: 3 }),
    workload('partial', { updateStrategy: { type: 'RollingUpdate' } }, { desiredNumberScheduled: 3, currentNumberScheduled: 3, updatedNumberScheduled: 3, numberReady: 1, numberAvailable: 1 }),
  ],
  cronjobs: [workload('replace', { schedule: '* * * * *', concurrencyPolicy: 'Replace' }, {})],
};

/** The objects of the kind, and one of them that is being deleted. */
function recordsOf(kind: KindDefinition<KindRow>): readonly HostRecord[] {
  const { resource } = kind.identity;
  const [first] = objectsOf(resource);
  const leaving = { ...first, metadata: { ...first?.metadata, uid: 'leaving', deletionTimestamp: '2026-12-30T09:59:50Z' } };
  return [...objectsOf(resource), ...(MADE[resource] ?? []), leaving].map((object) => recordOf(kind, object));
}

it('is offered for these kinds and no other', () => {
  expect(PAGED_KINDS.filter((kind) => 'records' in listPage(kind, detailTarget)).map(({ identity }) => identity.resource).toSorted()).toEqual(SEVERAL.toSorted());
});

describe.each(PAGED_KINDS.filter(({ identity }) => SEVERAL.includes(identity.resource)).map((kind) => [kind.kind, kind] as const))('one list of %s over several connections', (_, kind) => {
  const page = listPage(kind, detailTarget);

  it('is drawn from its records alone', () => {
    expect(checkListRecords(page, recordsOf(kind))).toEqual([]);
  });

  it('asks for the fields of the list of one connection, and has no usage', () => {
    expect(page.records?.reads).toEqual(listReads(kind));
    expect(page.records?.columns).not.toEqual(expect.arrayContaining(['cpu']));
    expect(page.records?.columns).not.toEqual(expect.arrayContaining(['memory']));
  });
});

describe('the check finds', () => {
  const page = listPage(podDefinition, detailTarget);
  const pods = recordsOf(podDefinition as never);
  const records = page.records ?? { reads: [], row: podDefinition.model.row, columns: [] };

  it('a field that is read and not named, and the cell that is wrong for it', () => {
    const found = checkListRecords({ ...page, records: { ...records, reads: records.reads.filter((pointer) => pointer !== '/spec/nodeName') } }, pods);
    expect(found).toContain('reads /spec/nodeName, which "reads" does not name');
    expect(found).toContain('the cell node is another from the fields that are sent');
  });

  it('a column that is read beside the list', () => {
    expect(checkListRecords({ ...page, records: { ...records, columns: ['name', 'cpu'] } }, pods)).toEqual(['not proven: cpu']);
  });

  it('a cell that asks the runtime for data', () => {
    const Asks = () => String(useConnections({ plugin: 'kubernetes' }));
    const columns = page.definition.columns.map((column) => (column.id === 'node' ? { ...column, cell: () => <Asks /> } : column));
    expect(checkListRecords({ ...page, definition: { ...page.definition, columns } }, pods)).toContain('useConnections asks the runtime for data');
  });

  it('a column that the page does not have, a dash in every row, and a waiver that is not needed', () => {
    const row = (record: HostRecord) => ({ ...records.row(record), ip: undefined });
    expect(checkListRecords({ ...page, records: { ...records, row, columns: ['ip', 'none'] } }, pods, ['node'])).toEqual(
      expect.arrayContaining(['the definition has no column none', 'not proven: ip', 'proven, and need not be waived: node']),
    );
  });

  it('a row that is of its connection', () => {
    const row = (record: HostRecord) => ({ ...records.row(record), node: record.route.connection });
    expect(checkListRecords({ ...page, records: { ...records, row } }, pods)).toContain('a row is another in another connection');
  });
});

describe('a development build', () => {
  it('fails on a field that the list reads and does not name, also of an object that does not have it and one that is frozen', () => {
    const { row } = rowModel((host) => ({ key: host.key, name: '', namespace: '', nameTail: 0, createdAt: undefined, phase: (host.record.body as { status?: { phase?: string } }).status?.phase }), ({ phase }) => [phase]);
    const of = (reads: string[]) => listPage({ ...podDefinition, reads, model: { ...podDefinition.model, row } } as never, detailTarget).records?.row;
    const frozen = hostRecord({ metadata: { name: 'web' }, status: {} });
    Object.freeze((frozen.record.body as { status: object }).status);
    Object.freeze(frozen.record.body);
    expect(() => of([])?.(frozen)).toThrow('Pods reads /status, which "reads" does not name');
    expect(() => of(['/status/reason'])?.(frozen)).toThrow('Pods reads /status/phase, which "reads" does not name');
    expect(of(['/status/phase'])?.(frozen)).toMatchObject({ phase: undefined });
  });
});
