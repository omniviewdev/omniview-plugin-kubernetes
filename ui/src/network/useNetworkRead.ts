import { isCancelledError, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useState } from 'react';

import { useFollowedRead, useMoves, type PageGraph } from '../history/pageGraph';

import { askNetwork } from './read';

/** What a read of the backend is: on its way, failed (or answered something the page cannot read), or answered. */
export type NetworkRead<T> = { readonly kind: 'loading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly value: T };

const LOADING = { kind: 'loading' } as const;
const FAILED = { kind: 'failed' } as const;

type Held<T> = { readonly key: string; readonly read: NetworkRead<T> };

export type NetworkReadInput<T> = {
  readonly pluginID: string;
  /** The object the page holds, once the page can name its current version: nothing is read before. */
  readonly record: HostRecord | undefined;
  readonly action: string;
  readonly decode: (answer: unknown) => T | undefined;
  /** Whether the object has anything to ask: a Service that names an external name has no endpoints. */
  readonly enabled: boolean;
  /** The graph of the connection, when the page has one: its changes around the object are what ask again. */
  readonly graph: PageGraph | undefined;
};

/**
 * Reads what the backend says of the objects an object refers to by a selector, and keeps it current. The read is made when the page holds the object and again for each of these causes, and no other: the record's own change (the selector may have been
 * edited: the source view renews the record object only when the object changed), and what the graph holds around the object changing (a Pod made, deleted or relabelled, a replica that became ready: the page's followed reads move, one read
 * in flight and any number of changes that come meanwhile one more). No timer asks. A window with no history reads once for each record, so what it shows follows the object and not the Pods; the page says so nowhere because it cannot know. An answer
 * that says what the last said keeps the last, so that nothing drawn is drawn again for it, and what is drawn stays drawn while the next is read or when it fails. `retry` asks again for the one that failed.
 */
export function useNetworkRead<T>({ pluginID, record, action, decode, enabled, graph }: NetworkReadInput<T>): { readonly read: NetworkRead<T>; readonly retry: () => void } {
  const key = record === undefined ? '' : JSON.stringify([record.route.connection, record.addressKey, record.record.reference.incarnation, action]);
  const [held, setHeld] = useState<Held<T>>({ key, read: LOADING });
  const [attempt, setAttempt] = useState(0);

  const ask = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      if (record === undefined) {
        return;
      }

      try {
        const value = decode(await askNetwork(pluginID, record, action, signal));
        if (signal.aborted) {
          return;
        }

        setHeld((current) => {
          if (value === undefined) {
            return { key, read: FAILED };
          }

          return current.key === key && current.read.kind === 'ready' && JSON.stringify(current.read.value) === JSON.stringify(value) ? current : { key, read: { kind: 'ready', value } };
        });
      } catch (error: unknown) {
        if (signal.aborted || isCancelledError(error)) {
          return;
        }

        setHeld((current) => (current.key === key && current.read.kind === 'ready' ? current : { key, read: FAILED }));
      }
    },
    [pluginID, record, key, action, decode],
  );
  const asked = enabled && record !== undefined;
  const moves = useMoves(asked ? graph : undefined, asked ? record.record.reference : undefined, 1, 1);
  useFollowedRead(asked ? ask : undefined, moves.data + moves.recording, moves.live, undefined, attempt);

  const retry = useCallback(() => {
    setHeld({ key, read: LOADING });
    setAttempt((count) => count + 1);
  }, [key]);

  return { read: held.key === key ? held.read : LOADING, retry };
}

/** The part of a read a section is about: the same states, the value mapped. */
export function mapRead<T, U>(read: NetworkRead<T>, pick: (value: T) => U): NetworkRead<U> {
  return read.kind === 'ready' ? { kind: 'ready', value: pick(read.value) } : read;
}
