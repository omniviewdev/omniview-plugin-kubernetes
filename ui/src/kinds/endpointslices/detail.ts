import { addressCells, addressSection, portText, type Address } from '../../network/addresses';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { columnsOf, type CellRow } from '../detail/table';
import { isObject, member, objects, text, type Json } from '../object';

import { endpointSliceRow } from './row';

// The page of one EndpointSlice: the Service its label names (a link), its address type and ports, and each endpoint with what it is ready for, its Node, its zone and the Pod behind it.

const NOTHING: Json = {};

/** The label by which a slice says which Service it is of. */
const SERVICE_NAME = 'kubernetes.io/service-name';

const COLUMNS = columnsOf([{ id: 'address', header: 'Address' }, { id: 'state', header: 'State', width: 200 }, { id: 'target', header: 'Target' }, { id: 'node', header: 'Node' }, { id: 'zone', header: 'Zone' }]);

/** An endpoint that is going away says so before whether it is ready: it is not ready then, and may still serve. One that states no readiness is not known to be either. */
function stateOf(conditions: unknown): Address['state'] {
  if (member(conditions, 'terminating') === true) {
    return [member(conditions, 'serving') === true ? 'Terminating, still serving' : 'Terminating', 'progress'];
  }

  const ready = member(conditions, 'ready');
  return ready === true ? ['Ready', 'healthy'] : ready === false ? ['Not ready', 'attention'] : ['Not known', 'info'];
}

export const endpointSliceOverview = overviewModel((host, resolve): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const row = endpointSliceRow(host);
  const meta = detailMeta(body.metadata);
  const service = meta.labels[SERVICE_NAME];
  const ports = (objects(body.ports) ?? []).map(portText).join(', ');
  const rows = (objects(body.endpoints) ?? []).map((endpoint, index): CellRow => ({
    id: `endpoint-${index}`,
    cells: addressCells({
      address: Array.isArray(endpoint.addresses) ? endpoint.addresses.filter((address) => typeof address === 'string').join(', ') : '',
      state: stateOf(endpoint.conditions),
      target: endpoint.targetRef,
      node: text(endpoint.nodeName),
      zone: text(endpoint.zone),
    }, meta.namespace, resolve),
  }));
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('service', 'Service', service === undefined ? undefined : { kind: 'Service', name: service, namespace: meta.namespace }, { text: service, resolve }),
      textFact('addressType', 'Address type', row.addressType),
      textFact('ports', 'Ports', ports || 'None', { wide: true }),
    ),
    sections: [addressSection('endpoints', 'Endpoints', COLUMNS, rows)],
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
