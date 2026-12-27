import { LinkProvider } from '@omniviewdev/kit';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IdentityCell } from './cells';
import { deploymentDefinition } from './deployments/definition';
import { jobDefinition } from './jobs/definition';
import { namespaceDefinition } from './namespaces/definition';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import { serviceDefinition } from './services/definition';
import { hostRecord } from './testing';
import { nodeRule, workloadRule } from './verdicts';

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const deployment = (deletionTimestamp: string) => hostRecord({
  metadata: { name: 'cart', namespace: 'shop', deletionTimestamp },
  spec: { replicas: 1 },
  status: { replicas: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 },
}, undefined, deploymentDefinition.type);

const statusCellOf = (row: unknown) => deploymentDefinition.fields.find(({ id }) => id === 'status')!.display(row as never);

describe('an object that is being deleted', () => {
  it('says Deleting in place of the state its report gives, since when', () => {
    const row = deploymentDefinition.model.row(deployment(ago(2)));

    expect(statusCellOf(row)).toMatchObject({ kind: 'status', label: 'Deleting', role: 'info', tip: expect.stringContaining('Deleting since') });
    expect(workloadRule(row, NOW)).toBeUndefined();
  });

  it('is a warning, and counted, once it has taken longer than the check for a Pod that does not go away gives', () => {
    const row = deploymentDefinition.model.row(deployment(ago(11)));

    expect(statusCellOf(row)).toMatchObject({ label: 'Deleting', role: 'attention' });
    expect(workloadRule(row, NOW)).toMatchObject({ word: 'Deleting', role: 'attention' });
  });

  it('says so over a Node that is not ready and a Job that has completed', () => {
    const node = nodeDefinition.model.row(hostRecord({ metadata: { name: 'n1', deletionTimestamp: ago(1) }, status: { conditions: [{ type: 'Ready', status: 'False' }] } }, undefined, nodeDefinition.type));
    const job = jobDefinition.model.row(hostRecord({ metadata: { name: 'j', namespace: 'shop', deletionTimestamp: ago(1) }, spec: {}, status: { conditions: [{ type: 'Complete', status: 'True' }] } }, undefined, jobDefinition.type));

    expect(node.status).toMatchObject({ word: 'Deleting', role: 'info' });
    expect(nodeRule(node, NOW)).toBeUndefined();
    expect(job.status).toMatchObject({ word: 'Deleting', role: 'info' });
  });

  it('leaves a Pod and a Namespace the word they have of their own', () => {
    const pod = podDefinition.model.row(hostRecord({ metadata: { name: 'p', namespace: 'shop', deletionTimestamp: ago(20) }, spec: {}, status: { phase: 'Running' } }));
    const namespace = namespaceDefinition.model.row(hostRecord({ metadata: { name: 'ns', deletionTimestamp: ago(20) }, status: { phase: 'Terminating' } }, undefined, namespaceDefinition.type));

    expect(pod.status?.word).toBe('Terminating');
    expect(namespace.status?.word).toBe('Terminating');
  });

  it('says so beside the name in a list that has no status column', () => {
    const row = serviceDefinition.model.row(hostRecord({ metadata: { name: 'api', namespace: 'shop', deletionTimestamp: ago(1) }, spec: {} }, undefined, serviceDefinition.type));

    render(<LinkProvider handler={{ hrefOf: () => '#', onOpen: () => undefined }}><IdentityCell kind={serviceDefinition} row={row} /></LinkProvider>);

    expect(screen.getByText('Deleting')).toBeTruthy();
  });
});
