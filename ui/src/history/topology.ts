import type { GraphHistoryResource, GraphLens, Scene, SceneOptions } from '@omniviewdev/runtime/ui/v2';

import { TOPOLOGY, relationshipWord } from './words';

const HIDDEN: ReadonlySet<string> = new Set();

/** Keep the whole neighbourhood, including removed resources. A lens chooses which lines to draw, not which resources to keep. */
export const TOPOLOGY_SCENE: Omit<SceneOptions, 'kindName'> = {
  hiddenKinds: HIDDEN,
  hiddenRelationships: HIDDEN,
  showRemoved: true,
  words: { relationship: relationshipWord, stateLabel: TOPOLOGY.state.label },
};

/** Group only by what is already in the read. An explicit empty list turns off even the lens's own frames. */
export const TOPOLOGY_GROUPS: readonly { readonly value: string; readonly label: string; readonly groupBy?: GraphLens['groupBy'] }[] = [
  { value: 'default', label: TOPOLOGY.grouping.default },
  { value: 'none', label: TOPOLOGY.grouping.none, groupBy: [] },
  { value: 'scope', label: TOPOLOGY.grouping.scope, groupBy: [{ by: 'scope', dimension: '' }] },
  { value: 'kind', label: TOPOLOGY.grouping.kind, groupBy: [{ by: 'kind' }] },
];

/**
 * The scene at a time nobody observed, and at one before the history starts: the last state that was recorded, and the canvas says so itself. What stands is drawn as last seen (hatched, with a clock) and its connections dotted, as those of a kind
 * that was not observed are; what is removed or not recorded keeps its own state. The frame is hatched by the canvas (`time="gap"`). The same rule as the Graph page's: a view that is not an observed one is never drawn as one.
 */
export function lastKnown(scene: Scene<GraphHistoryResource>): Scene<GraphHistoryResource> {
  const label = TOPOLOGY.state.label('live', true, false);
  return {
    ...scene,
    nodes: scene.nodes.map((node) => (node.state === 'present' ? { ...node, state: 'last-seen' as const, stateLabel: label } : node)),
    edges: scene.edges.map((edge) => (edge.state === 'present' ? { ...edge, state: 'last-seen' as const } : edge)),
  };
}
