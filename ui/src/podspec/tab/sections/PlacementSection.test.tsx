import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { placementOf } from '../../scheduling';

import { PlacementSection } from './PlacementSection';
import { podOf, renderSection, resolve, specOf } from './testing';

// Where a Pod may run: the node it is on, what it requires and what it prefers, the spread, the tolerations and the priority; and for a Pod the scheduler could not place, the scheduler's own words above the rows.

afterEach(cleanup);

const draw = (spec: Record<string, unknown>, status?: Record<string, unknown>) => {
  const detail = specOf([{}], spec);
  return renderSection(<PlacementSection model={placementOf(detail, status === undefined ? undefined : podOf({ containers: [{ name: 'c0' }], ...spec }, status))} resolve={resolve} />);
};

const SHOWCASE = {
  nodeName: 'cv1-lab-control-plane',
  nodeSelector: { 'kubernetes.io/os': 'linux' },
  affinity: {
    nodeAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/arch', operator: 'In', values: ['arm64', 'amd64'] }] }] },
      preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 80, preference: { matchExpressions: [{ key: 'disk', operator: 'Exists' }] } }],
    },
    podAntiAffinity: {
      preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 50, podAffinityTerm: { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app: 'showcase' } } } }],
    },
  },
  topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'zone', whenUnsatisfiable: 'DoNotSchedule', labelSelector: { matchLabels: { app: 'showcase' } } }],
  tolerations: [{ key: 'dedicated', operator: 'Equal', value: 'shop', effect: 'NoSchedule' }, { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 }],
  priorityClassName: 'cv1-high',
  priority: 1000,
};

describe('where the Pod may run', () => {
  it('says the node it is on as a link to the node, and the selector, the affinities, the spread, the tolerations and the priority', () => {
    draw(SHOWCASE);
    expect(screen.getByRole('link', { name: /cv1-lab-control-plane/ })).toHaveAttribute('href', '#/node?name=cv1-lab-control-plane');
    for (const row of ['Node selector', 'Required', 'Preferred', 'Apart from', 'Spread', 'Tolerations', 'Priority']) {
      expect(screen.getByText(row)).toBeInTheDocument();
    }

    for (const chip of ['kubernetes.io/os = linux', 'kubernetes.io/arch ∈ arm64, amd64', 'dedicated = shop : NoSchedule', 'cv1-high']) {
      expect(screen.getByText(chip)).toBeInTheDocument();
    }

    expect(screen.getAllByText('app = showcase')).toHaveLength(2);
  });

  it('draws the weight of what the scheduler only prefers as a bar, and a requirement it must meet with none', () => {
    draw(SHOWCASE);
    expect(screen.getAllByRole('img', { name: /^Weight/ }).map((bar) => bar.getAttribute('aria-label'))).toEqual([expect.stringContaining('80'), expect.stringContaining('50')]);
    cleanup();
    draw({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'zone', operator: 'Exists' }] }] } } } });
    expect(screen.queryByRole('img', { name: /^Weight/ })).not.toBeInTheDocument();
  });

  it('says the alternatives of a requirement with the word that joins them', () => {
    draw({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'a', operator: 'Exists' }] }, { matchExpressions: [{ key: 'b', operator: 'Exists' }] }] } } } });
    expect(screen.getByText('or')).toBeInTheDocument();
  });

  it('does not say the tolerations every Pod is given', () => {
    draw(SHOWCASE);
    expect(screen.queryByText(/not-ready|unreachable/)).not.toBeInTheDocument();
  });

  it('is a banner of the scheduler\'s own words above the rows when the scheduler could not place the Pod', () => {
    draw({ nodeSelector: { disk: 'ssd' } }, { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/1 nodes are available: 1 node(s) didn\'t match Pod\'s node affinity/selector.' }] });
    expect(screen.getByText(/0\/1 nodes are available/).closest('[data-ov-part="notice"]')).not.toBeNull();
    expect(screen.getByText('disk = ssd')).toBeInTheDocument();
  });

  it('says no node for a template, and the rest of what it says of where its Pods may run', () => {
    draw({ nodeSelector: { disk: 'ssd' }, tolerations: [{ key: 'spot', operator: 'Exists' }] });
    expect(screen.queryByText('Node')).not.toBeInTheDocument();
    expect(within(screen.getByText('Tolerations').closest('div')!.parentElement!).getByText('spot')).toBeInTheDocument();
  });

  it('is not there for a Pod that says nothing of where it may run', () => {
    const { container } = draw({});
    expect(container).toBeEmptyDOMElement();
  });
});
