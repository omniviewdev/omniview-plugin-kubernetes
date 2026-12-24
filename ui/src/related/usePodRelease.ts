import { isCancelledError, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useState } from 'react';

import { useFollowedRead, useMoves, type PageGraph } from '../history/pageGraph';
import { followedOf } from '../history/recording';
import { useNamed } from '../history/useNamed';
import { useRecording } from '../history/useRecording';

import { MEMBER_OF, releaseIn, topOwner, type PodRelease } from './release';
import { MAX_NODES, OWNS, POD_TYPE, UP } from './usedBy';

const OWNERS: readonly string[] = [OWNS];
const RELEASES: readonly string[] = [MEMBER_OF];

/**
 * The Helm release that a Pod is proven to belong to, from the host's graph of the connection, and followed as the other cards follow it (`pageGraph.ts`): it is read when the Pod is shown and again when the graph says that something around the Pod
 * moved. Nothing is read where the host does not follow Pods. A read that fails proves nothing, and takes away nothing that was proven of the same Pod.
 */
export function usePodRelease(graph: PageGraph | undefined, renewed: ResourceReference | undefined): PodRelease | undefined {
  const recording = useRecording(graph);
  const reference = useNamed(renewed);
  const key = reference === undefined ? '' : JSON.stringify([reference.address, reference.incarnation]);
  const [held, setHeld] = useState<{ readonly key: string; readonly release: PodRelease | undefined }>({ key, release: undefined });
  const followed = recording.kind === 'ready' ? followedOf(recording.info, POD_TYPE) : undefined;
  const asked = graph !== undefined && reference !== undefined && followed !== undefined && followed.state !== 'clearing';
  const ask = useCallback(
    async (signal: AbortSignal) => {
      if (graph === undefined || reference === undefined) {
        return;
      }

      const around = (of: ResourceReference, up: number, down: number, relationships: readonly string[]) =>
        graph.host.neighbourhood({ target: { pluginID: graph.pluginID, route: graph.route, reference: of }, up, down, relationships, maxNodes: MAX_NODES }, { signal });
      try {
        const owner = topOwner(await around(reference, UP, 0, OWNERS));
        const release = owner === undefined ? undefined : releaseIn(await around(owner, 1, 1, RELEASES));
        if (!signal.aborted) {
          setHeld({ key, release });
        }
      } catch (error) {
        if (!signal.aborted && !isCancelledError(error)) {
          setHeld((current) => (current.key === key ? current : { key, release: undefined }));
        }
      }
    },
    [graph, reference, key],
  );
  const moves = useMoves(asked ? graph : undefined, asked ? reference : undefined, UP, 1);
  useFollowedRead(asked ? ask : undefined, moves.data + moves.recording, moves.live);

  return held.key === key ? held.release : undefined;
}
