import * as runtime from '@omniviewdev/runtime';
import type { AccessRoute, ResourceReference } from '@omniviewdev/runtime';

// The published drawer runtime supplies canonical navigation targets. The newer
// host owns Relationships and Topology; its history nodes are not drawer links.
export type DrawerNode = {
  key: string;
  pluginId: string;
  reference: ResourceReference;
  route: AccessRoute;
};

export type DrawerEdge = { source: DrawerNode; target: DrawerNode; type: string; label: string };
export type DrawerGraph = {
  root: DrawerNode;
  nodes: { node: DrawerNode; depth: number }[];
  edges: DrawerEdge[];
  truncated: boolean;
};

export type RelatedResource = {
  resource: DrawerNode;
  type: string;
  direction: 'incoming' | 'outgoing';
};

type Request = { pluginID?: string; reference: ResourceReference; route: AccessRoute };
type Status = { isLoading: boolean; error: Error | null };
type DrawerGraphAPI = {
  useResourceGraph: (request: Request) => Status & { graph: DrawerGraph | null };
  useRelatedResources: (request: Request) => Status & { related: RelatedResource[] };
  relationshipLabel: (type: string, direction: RelatedResource['direction']) => string;
};

function supportsDrawerGraph(api: object): api is DrawerGraphAPI {
  return 'useResourceGraph' in api && typeof api.useResourceGraph === 'function'
    && 'useRelatedResources' in api && typeof api.useRelatedResources === 'function'
    && 'relationshipLabel' in api && typeof api.relationshipLabel === 'function';
}

export const drawerGraph: DrawerGraphAPI | undefined = supportsDrawerGraph(runtime) ? runtime : undefined;
