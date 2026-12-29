import type { KindTileTone } from '@omniviewdev/kit';
import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useSyncExternalStore } from 'react';

import { storeOf } from '../../saved/store';

import { admit, change, IDENTITIES_KEY, offered, unoffered, type Color, type Identities } from './identities';

// The host keeps the color of a connection. The ones a person gave here before it did are offered to it, once each: it takes one where the person chose none there. The color stays in `identities.v1` for an earlier version of the plugin, beside
// the mark that it was offered, so that one the person takes away in the host later does not come back.

/** What each color is called by the host. */
export const TONES: Readonly<Record<Color, KindTileTone>> = { blue: 'blue', green: 'green', amber: 'orange', red: 'red', purple: 'purple', cyan: 'teal', gray: 'neutral' };

/** What the host has dealt with in this window, by connection: a mark that could not be saved is saved the next time, and the color is not offered for it again. */
const dealt = new WeakMap<PluginData, Map<string, Color>>();
/** One round at a time for each store, so that no color is offered by two. */
const rounds = new WeakMap<PluginData, Promise<void>>();

async function round(store: PluginData, { getSnapshot, offerTone }: Pick<ConnectionsHostV1, 'getSnapshot' | 'offerTone'>): Promise<void> {
  if (offerTone === undefined) {
    return;
  }

  if (store.getSnapshot().phase !== 'ready') {
    await store.refresh();
  }

  const { phase, value } = store.getSnapshot();
  const admitted = admit(value);
  if (phase !== 'ready' || admitted.kind !== 'ready') {
    return;
  }

  const listed = new Set(getSnapshot().connections.map(({ key }) => key));
  const done = dealt.get(store) ?? new Map<string, Color>();
  dealt.set(store, done);
  const marks = new Map<string, Color>();
  for (const [key, color] of unoffered(admitted.document)) {
    if (listed.has(key) && (done.get(key) === color || (await offerTone(key, TONES[color])).ok)) {
      done.set(key, color);
      marks.set(key, color);
    }
  }

  if (marks.size > 0) {
    await change(store, offered(marks));
  }
}

/** Offers the host every color it was not offered yet, of the connections it lists. One it refuses is offered again by the next call. */
export function handOver(store: PluginData, connections: Pick<ConnectionsHostV1, 'getSnapshot' | 'offerTone'>): Promise<void> {
  const next = (rounds.get(store) ?? Promise.resolve()).then(() => round(store, connections));
  rounds.set(store, next);
  return next;
}

/** Hands the colors over once the host has listed the connections, again at each page of the plugin (`place`), and when what is saved changes (`identities`, where the page follows it: an import brings colors). */
export function useHandOver(plugin: string, connections: ConnectionsHostV1, place: string, identities: Identities | undefined): void {
  const { loaded, failed, connections: listed } = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  const count = loaded && !failed ? listed.length : 0;
  useEffect(() => {
    const store = count === 0 ? undefined : storeOf(plugin, IDENTITIES_KEY);
    if (store !== undefined) {
      void handOver(store, connections);
    }
  }, [plugin, connections, count, place, identities]);
}
