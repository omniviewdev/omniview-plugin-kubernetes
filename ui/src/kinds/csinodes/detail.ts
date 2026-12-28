import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { refCell } from '../display';
import { isObject, type Json } from '../object';

import { csiNodeObject, type CSINodeDriver } from './object';
import { csiNodeRow } from './row';

// The page of one CSINode: its Node (a link) and each driver that runs there, with what the node takes of it.

const NOTHING: Json = {};

const driverRows = (drivers: readonly CSINodeDriver[], resolve: Resolve | undefined): readonly DetailListRow[] =>
  drivers.map((driver, index) => ({
    id: `driver-${index}`,
    title: refCell(driver.name === undefined ? undefined : { kind: 'CSIDriver', name: driver.name }, driver.name, 'The entry names no driver.', resolve),
    detail: [
      driver.nodeID === undefined ? undefined : `Node ID ${driver.nodeID}`,
      driver.volumes === undefined ? undefined : `At most ${driver.volumes.toLocaleString('en-US')} volumes`,
      driver.topologyKeys.length === 0 ? undefined : `Topology ${driver.topologyKeys.join(', ')}`,
    ].filter((part) => part !== undefined).join(' · '),
  }));

export const csiNodeOverview = overviewModel((host, resolve): KindOverview => {
  const row = csiNodeRow(host);
  const meta = detailMeta((isObject(host.record.body) ? host.record.body : NOTHING).metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('node', 'Node', row.name === '' ? undefined : { kind: 'Node', name: row.name }, { text: row.name, resolve }),
      textFact('drivers', 'Drivers', row.drivers?.toLocaleString('en-US')),
    ),
    sections: presentSections(listOf('drivers', 'Drivers', driverRows(csiNodeObject(host).drivers ?? [], resolve), { priority: 20 })),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
