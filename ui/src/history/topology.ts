import type { GraphHistoryResource, Scene, SceneOptions } from '@omniviewdev/runtime/ui/v2';

import { TOPOLOGY, relationshipWord } from './words';

const HIDDEN: ReadonlySet<string> = new Set();

/** The tab shows every kind and relationship, including removed resources. Without a lens the scene uses rings. */
export const TOPOLOGY_SCENE: Omit<SceneOptions, 'kindName'> = {
  hiddenKinds: HIDDEN,
  hiddenRelationships: HIDDEN,
  showRemoved: true,
  words: { relationship: relationshipWord, stateLabel: TOPOLOGY.state.label },
};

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
