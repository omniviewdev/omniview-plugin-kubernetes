import type * as Kit from '@omniviewdev/kit';
import { createHistoryDouble, type HistoryDouble } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Followed } from './recording';
import { COVERAGE, DEPLOYMENT_REFERENCE, POD_REFERENCE, REPLICA_SET, at, neighbourhoodOf, referenceOf } from './testing';
import { TopologyTab } from './TopologyTab';
import { TOPOLOGY } from './words';

// Exercise the real canvas. Record its public inputs too: a refresh must not request a fresh fit,
// and the ids behind a selection must survive a different drawing of the same read.
type CanvasProps = Parameters<typeof Kit.GraphCanvas>[0];
type Ready = Extract<CanvasProps, { state: 'ready' }>;
const drawn = vi.hoisted((): Ready[] => []);

vi.mock('@omniviewdev/kit', async (importOriginal) => {
  const kit = await importOriginal<typeof Kit>();
  return {
    ...kit,
    GraphCanvas: (props: CanvasProps) => {
      if (props.state === 'ready') {
        drawn.push(props);
      }
      return <kit.GraphCanvas {...props} />;
    },
  };
});

afterEach(() => {
  cleanup();
  drawn.length = 0;
});

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };
const SET_REFERENCE = referenceOf(REPLICA_SET, 'web-7d');

/** The Pod and its ReplicaSet, and with `more` the Deployment that owns the ReplicaSet. */
const around = (more = false) =>
  neighbourhoodOf(
    [{ reference: POD_REFERENCE, depth: 0 }, { reference: SET_REFERENCE, depth: -1 }, ...(more ? [{ reference: DEPLOYMENT_REFERENCE, depth: -2 }] : [])],
    [{ source: 1, target: 0, type: 'owns' }, ...(more ? [{ source: 2, target: 1, type: 'owns' }] : [])],
  );

function mount(followed: Followed = FOLLOWED) {
  const history = createHistoryDouble();
  render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={followed} name="web-7d9" historyStart={COVERAGE.historyStart} />);
  return history;
}

async function answer(history: HistoryDouble, read = around()) {
  await act(async () => {
    history.readsOf('neighbourhood').at(-1)?.answer(read);
    await Promise.resolve();
  });
}

const current = () => drawn.at(-1)!;

/** Chooses a layout in the tab, and says where in what was drawn that layout begins. */
function choose(layout: 'Structure' | 'Rings') {
  fireEvent.click(screen.getByRole('radio', { name: layout }));
  return drawn.length - 1;
}

describe('what the tab asks of the canvas', () => {
  it('is Structure with one fit key for every read: a resource that comes in a refresh is not a reason to lay out or fit again', async () => {
    const history = mount();
    await answer(history);
    expect(current().nodes).toHaveLength(2);
    act(() => {
      history.change({ data: true });
    });
    await answer(history, around(true));

    expect(current().nodes.map(({ label }) => label).sort()).toEqual(['web', 'web-7d', 'web-7d9']);
    for (const props of drawn) {
      expect(props).toMatchObject({ layout: 'flow', fit: drawn[0]?.fit });
    }
  });

  it('stays Rings, once chosen, with the steps it read and one fit key through a refresh', async () => {
    const history = mount();
    await answer(history);
    const chosen = choose('Rings');
    act(() => {
      history.change({ data: true });
    });
    await answer(history, around(true));

    expect(current()).toMatchObject({
      nodes: [{ label: 'web-7d9', step: 0 }, { label: 'web-7d', step: 1 }, { label: 'web', step: 2 }],
    });
    for (const props of drawn.slice(chosen)) {
      expect(props).toMatchObject({ layout: 'rings', steps: 2, fit: drawn[chosen]?.fit });
    }
  });

  it.each(['Structure', 'Rings'] as const)('gives %s the same nodes for an answer that says what the last said, so that nothing it draws is made again for it', async (layout) => {
    const history = mount();
    await answer(history);
    const chosen = choose(layout);
    act(() => {
      history.change({ data: true });
    });
    await answer(history, { ...around(), settled: at('2026-12-05T00:00:30Z') });

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    for (const props of drawn.slice(chosen)) {
      expect(props.nodes).toBe(drawn[chosen]?.nodes);
      expect(props.edges).toBe(drawn[chosen]?.edges);
    }
  });

  it('draws what it last read as not observed, in Structure and in Rings, while the host is not watching the kind', async () => {
    const history = mount({ ...FOLLOWED, connected: false });
    await answer(history);
    expect(current()).toMatchObject({ layout: 'flow', nodes: [{ state: 'last-seen' }, { state: 'last-seen' }], edges: [{ state: 'last-seen' }] });

    choose('Rings');
    expect(current()).toMatchObject({ layout: 'rings', nodes: [{ state: 'last-seen' }, { state: 'last-seen' }], edges: [{ state: 'last-seen' }] });
  });

  it('keeps the selected owner and original relationship through a Structure refresh and back to Rings', async () => {
    const history = mount();
    const read = around();
    await answer(history, read);
    const centreId = read.nodes[0]!.resource.addressKey;
    const owner = read.nodes[1]!.resource.addressKey;
    choose('Rings');
    const original = current().edges[0]!;

    choose('Structure');
    expect(current()).toMatchObject({ layout: 'flow', direction: 'right', spine: ['hierarchy'], centreId });
    expect(current().edges).toMatchObject([{ id: original.id, from: owner, to: centreId, role: 'hierarchy' }]);

    const graph = screen.getByRole('group', { name: TOPOLOGY.canvas('web-7d9') });
    fireEvent.keyDown(graph, { key: 'n' });
    fireEvent.keyDown(graph, { key: 'Enter' });
    expect(current().selectedId).toBe(owner);
    fireEvent.click(screen.getByRole('radio', { name: 'Down' }));
    const { fit } = current();

    act(() => {
      history.change({ data: true });
    });
    const update = around(true);
    await answer(history, update);
    expect(current()).toMatchObject({ layout: 'flow', direction: 'down', fit, centreId, selectedId: owner });
    expect(current().nodes.map(({ id }) => id).sort()).toEqual(update.nodes.map(({ resource }) => resource.addressKey).sort());
    expect(current().nodes.find(({ id }) => id === owner)?.step).toBe(-1);
    expect(current().edges.find(({ id }) => id === original.id)).toMatchObject({ from: owner, to: centreId });

    fireEvent.click(screen.getByRole('radio', { name: 'Rings' }));
    expect(current()).toMatchObject({ layout: 'rings', steps: 2, centreId, selectedId: owner });
    expect(current().nodes.map(({ id, step }) => [id, step])).toEqual(update.nodes.map(({ resource, depth }) => [resource.addressKey, Math.abs(depth)]));
    expect(current().edges).toContainEqual(original);
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });
});
