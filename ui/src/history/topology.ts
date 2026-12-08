import type { DataColor, GraphEdge, GraphEdgeState, GraphKind, GraphNode, GraphNodeState, VisualRef } from '@omniviewdev/kit';
import { resourceVisualKey, typeVisualKey, unobservedSet, type GraphHistoryNeighbourhood, type GraphHistoryResource } from '@omniviewdev/runtime/ui/v1';

import { TOPOLOGY, relationshipWord } from './words';

// A neighbourhood the host read, as the canvas draws it. The host answers with resources and relationships in its own terms (nodes with a signed depth and a state, edges that read from a source to a target in the sense of their
// relationship); the canvas wants a node for each, on the ring of its distance, with its state in a ring and in words. What the read could not observe is drawn as the last state that was recorded and says so, never as present. Pure.

/** What the tab keeps of a node it draws. */
type SceneNode = {
  readonly id: string;
  readonly resource: GraphHistoryResource;
  readonly depth: number;
  readonly state: GraphHistoryNeighbourhood['nodes'][number]['state'];
  /** The population of the resource was not observed at the time that was read: what is drawn is its last recorded state. */
  readonly unobserved: boolean;
};

export type Scene = {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly kinds: Readonly<Record<string, GraphKind>>;
  readonly centreId: string;
  /** How many rings there are around the centre: at least one. */
  readonly steps: number;
  readonly centreUnobserved: boolean;
};

/** The hues a type may take, in the data palette. Red is for errors and gray for the muted, so neither is a kind's. */
const HUES: readonly DataColor[] = ['blue', 'green', 'amber', 'purple', 'cyan'];

/** A stable hue for a type: the same token is the same colour in every read. */
export function hueOf(type: string): DataColor {
  let sum = 0;
  for (let at = 0; at < type.length; at += 1) {
    sum = (sum * 31 + type.charCodeAt(at)) % 1_000_003;
  }

  return HUES[sum % HUES.length] ?? 'blue';
}

/** What a resource draws: the visual the host assigns to this very resource, then the host's visual of its kind (with the person's rules), then the kit's box. */
const visualOf = ({ reference, addressKey }: GraphHistoryResource): VisualRef => ({ visual: resourceVisualKey(addressKey), type: typeVisualKey(reference.address.provider, reference.address.type), fallback: 'box' });

/** Where in the connection a resource is: the value of each identity dimension, in order (`checkout`). */
const placeOf = ({ reference }: GraphHistoryResource): string => reference.address.scope.map((entry) => entry.value).join(' / ');

const stateOf = (node: SceneNode): GraphNodeState => (node.unobserved ? 'last-seen' : node.state === 'live' ? 'present' : 'removed');

const edgeStateOf = (source: SceneNode | undefined, target: SceneNode | undefined, ended: boolean): GraphEdgeState => (source?.unobserved === true || target?.unobserved === true ? 'last-seen' : ended ? 'removed' : 'present');

/** The scene of a read: the first node is the object that was asked about, and sits in the middle. */
export function sceneOf(read: GraphHistoryNeighbourhood, kindName: (type: string) => string): Scene {
  const missing = unobservedSet(read.coverage.unobserved);
  const nodes: SceneNode[] = read.nodes.map((node) => ({ id: node.resource.addressKey, resource: node.resource, depth: node.depth, state: node.state, unobserved: missing.holds(node.resource.reference.address) }));
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  for (const edge of read.edges) {
    const source = nodes[edge.source];
    const target = nodes[edge.target];
    if (source === undefined || target === undefined) {
      continue;
    }

    const id = JSON.stringify([edge.type, source.id, target.id, edge.from]);
    if (!seen.has(id)) {
      seen.add(id);
      edges.push({ id, from: source.id, to: target.id, label: relationshipWord(edge.type), state: edgeStateOf(byId.get(source.id), byId.get(target.id), edge.to !== '') });
    }
  }

  const kinds: Record<string, GraphKind> = {};
  for (const node of nodes) {
    const { type } = node.resource.reference.address;
    kinds[type] ??= { label: kindName(type), hue: hueOf(type), glyph: 'box' };
  }

  const drawn = nodes.map((node): GraphNode => {
    const state = stateOf(node);
    const place = placeOf(node.resource);
    return {
      id: node.id,
      kind: node.resource.reference.address.type,
      label: node.resource.reference.address.id,
      sublabel: state === 'present' ? (place === '' ? undefined : place) : TOPOLOGY.state.sublabel(node.state, node.unobserved),
      step: Math.abs(node.depth),
      state,
      stateLabel: state === 'present' ? undefined : TOPOLOGY.state.label(node.state, node.unobserved),
      live: node.state === 'live',
      visual: visualOf(node.resource),
    };
  });
  const centre = nodes[0];
  return {
    nodes: drawn,
    edges,
    kinds,
    centreId: centre?.id ?? '',
    steps: nodes.reduce((most, node) => Math.max(most, Math.abs(node.depth)), 1),
    centreUnobserved: centre?.unobserved === true,
  };
}
