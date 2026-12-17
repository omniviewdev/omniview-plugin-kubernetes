import { createHistoryDouble } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Followed } from './recording';
import { COVERAGE, DEPLOYMENT_REFERENCE, POD_REFERENCE, REPLICA_SET, at, neighbourhoodOf, referenceOf } from './testing';
import { TopologyTab } from './TopologyTab';

// What the Topology tab asks of the kit's canvas, since the canvas decides where the nodes are: it lays them out in rings and keeps the places of what stays when it is given another read of the same graph, and lays them out and fits whole again only
// when its centre, its layout, its steps or its fit key change. So a refresh must give it the same layout, the same steps and the same fit key, whatever came or went in the read. The canvas here is a stand-in that keeps what it was given.

const drawn = vi.hoisted(() => {
  const props: Array<Record<string, unknown>> = [];
  return { props };
});

vi.mock('@omniviewdev/kit', async (importOriginal) => {
  const kit = await importOriginal<Record<string, unknown>>();
  return {
    ...kit,
    GraphCanvas: (props: Record<string, unknown>) => {
      drawn.props.push(props);
      return null;
    },
  };
});

afterEach(() => {
  cleanup();
  drawn.props.length = 0;
});

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };
const SET_REFERENCE = referenceOf(REPLICA_SET, 'web-7d');

/** The Pod and its ReplicaSet, and with `more` the Deployment that owns the ReplicaSet. */
const around = (more = false) =>
  neighbourhoodOf(
    [{ reference: POD_REFERENCE, depth: 0 }, { reference: SET_REFERENCE, depth: -1 }, ...(more ? [{ reference: DEPLOYMENT_REFERENCE, depth: -2 }] : [])],
    [{ source: 1, target: 0, type: 'owns' }, ...(more ? [{ source: 2, target: 1, type: 'owns' }] : [])],
  );

const ready = () => drawn.props.filter((props) => props.state === 'ready');
const countOf = (props: Record<string, unknown>): number => (Array.isArray(props.nodes) ? props.nodes.length : 0);

describe('what the tab asks of the canvas', () => {
  it('is rings, with the steps it read and one fit key, for every read: a resource that comes in a refresh is not a reason to lay out or fit again', async () => {
    const history = createHistoryDouble();
    render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" historyStart={COVERAGE.historyStart} />);
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.answer(around());
      await Promise.resolve();
    });
    act(() => {
      history.change({ data: true });
    });
    await act(async () => {
      history.readsOf('neighbourhood')[1]?.answer(around(true));
      await Promise.resolve();
    });

    const draws = ready();
    expect(draws.map(countOf)).toContain(2);
    expect(draws.map(countOf)).toContain(3);
    expect(draws.find((props) => countOf(props) === 3)).toMatchObject({
      nodes: [{ label: 'web-7d9', step: 0 }, { label: 'web-7d', step: 1 }, { label: 'web', step: 2 }],
    });
    for (const props of draws) {
      expect(props).toMatchObject({ layout: 'rings', steps: 2, fit: draws[0]?.fit });
    }
  });

  it('is given the same nodes for an answer that says what the last said, so that nothing it draws is made again for it', async () => {
    const history = createHistoryDouble();
    render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" historyStart={COVERAGE.historyStart} />);
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.answer(around());
      await Promise.resolve();
    });
    act(() => {
      history.change({ data: true });
    });
    await act(async () => {
      history.readsOf('neighbourhood')[1]?.answer({ ...around(), settled: at('2026-12-05T00:00:30Z') });
      await Promise.resolve();
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    const draws = ready();
    expect(draws.length).toBeGreaterThan(0);
    for (const props of draws) {
      expect(props.nodes).toBe(draws[0]?.nodes);
      expect(props.edges).toBe(draws[0]?.edges);
    }
  });
});
