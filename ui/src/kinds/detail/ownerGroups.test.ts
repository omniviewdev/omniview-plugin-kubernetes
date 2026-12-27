import { describe, expect, it } from 'vitest';

import { detailTarget } from '../index';
import { jobDefinition } from '../jobs/definition';
import { leaseDefinition } from '../leases/definition';
import { replicaSetDefinition } from '../replicasets/definition';
import { replicationControllerDefinition } from '../replicationcontrollers/definition';
import { hostRecord } from '../testing';

describe('the owner on a page of its own facts', () => {
  it.each([jobDefinition, replicaSetDefinition, leaseDefinition, replicationControllerDefinition])("is linked by its API group as well as its kind: $kind", (definition) => {
    const owner = (apiVersion: string) => definition.detail!.overview!(hostRecord({ metadata: { name: 'a', namespace: 'shop', ownerReferences: [{ apiVersion, kind: 'Deployment', name: 'web', controller: true }] }, spec: {} }, undefined, definition.type), detailTarget)
      .details.find((row) => row.label === 'Owner')?.cell;

    expect(owner('apps/v1')).toMatchObject({ to: { page: 'deployment' } });
    expect(owner('example.io/v1')).toEqual({ kind: 'ref', text: 'Deployment web' });
  });
});
