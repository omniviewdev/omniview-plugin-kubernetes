import { addressCells, addressSection, portText, type Address } from '../../network/addresses';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { columnsOf, type CellRow, type ColumnShape } from '../detail/table';
import { isObject, objects, text, type Json } from '../object';

import { endpointsRow } from './row';

// The page of one Endpoints object: the Service of its name (a link), its ports, and each address, ready or not, with the Pod behind it and its Node. The object says nothing of zones or of termination: its EndpointSlices do.

const NOTHING: Json = {};

const SHAPES: readonly ColumnShape[] = [{ id: 'address', header: 'Address' }, { id: 'state', header: 'State', width: 120 }, { id: 'target', header: 'Target' }, { id: 'node', header: 'Node' }];
const COLUMNS = columnsOf(SHAPES);
/** Each subset has ports of its own: they are a column only where the subsets differ. */
const COLUMNS_WITH_PORTS = columnsOf([...SHAPES, { id: 'ports', header: 'Ports' }]);

const STATES = [['addresses', ['Ready', 'healthy']], ['notReadyAddresses', ['Not ready', 'attention']]] as const satisfies ReadonlyArray<readonly [string, Address['state']]>;

export const endpointsOverview = overviewModel((host, resolve): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const row = endpointsRow(host);
  const meta = detailMeta(body.metadata);
  const subsets = (objects(body.subsets) ?? []).map((subset) => ({ subset, ports: (objects(subset.ports) ?? []).map(portText).join(', ') }));
  const rows = subsets.flatMap(({ subset, ports }, index) => STATES.flatMap(([list, state]) => (objects(subset[list]) ?? []).map((address, at): CellRow => ({
    id: `${index}:${list}:${at}`,
    cells: {
      ...addressCells({ address: text(address.ip) ?? '', state, target: address.targetRef, node: text(address.nodeName) }, meta.namespace, resolve),
      ports: { kind: 'text', text: ports === '' ? 'None' : ports },
    },
  }))));
  const differ = new Set(subsets.map(({ ports }) => ports));
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('service', 'Service', row.name === '' ? undefined : { kind: 'Service', name: row.name, namespace: meta.namespace }, { text: row.name, resolve }),
      textFact('ports', 'Ports', [...differ].filter((ports) => ports !== '').join(', ') || 'None', { wide: true }),
    ),
    sections: [addressSection('addresses', 'Addresses', differ.size > 1 ? COLUMNS_WITH_PORTS : COLUMNS, rows)],
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
