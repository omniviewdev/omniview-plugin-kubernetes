import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { changeIn, SENTENCES, useStored, type Kind } from '../../saved/store';

import { admit, documentOf, EMPTY, ORGANIZATION_KEY, refusal, REFUSED, UNREADABLE, type Operation, type OrganizationV1 } from './schema';

// The organization as the pages read and change it, over the one engine of the plugin's saved data (`saved/store.ts`). On a host that has none the hook answers nothing, and every control of the organization is left out of the pages.

/** The organization, as the engine reads and writes it. */
const organization: Kind<OrganizationV1> = {
  admit: (value) => {
    const admitted = admit(value);
    return admitted.kind === 'ready' ? { kind: 'ready', document: admitted.organization } : admitted;
  },
  written: documentOf,
  refusal,
  unreadable: UNREADABLE,
  tooLarge: REFUSED.bytes,
};

/** A change of the organization (`changeIn`). */
export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, organization, operation);

/** What a page has of the organization. */
export type Organization = {
  /** The pinned connections' keys, in the order they were pinned. None while it is read for the first time, and none when what is stored is not read. */
  readonly pins: readonly string[];
  /** Whether the person collapsed the Connections card of the home page. */
  readonly collapsed: boolean;
  /** The one sentence a page tells of the organization, in a notice: what is stored could not be read (a later version, or not the shape of this version), or the host could not read the key at the last try. Absent while there is nothing to say, which includes the first read. */
  readonly sentence: string | undefined;
  /** What is stored is not shown and cannot be changed (a later version, or not the shape of this version): the item that pins is unavailable. Not so while the host could not read the key: a change reads it again first. */
  readonly locked: boolean;
  /** Applies an operation to what the host holds and saves it: answers the sentence of why not, or nothing when it came to be. */
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

/** The organization of this plugin's connections, or nothing where the host has no `pluginData` (or the caller is not `enabled`): then the pages draw no control of it. */
export function useOrganization(plugin: string, enabled = true): Organization | undefined {
  const { store, snapshot } = useStored(plugin, ORGANIZATION_KEY, enabled);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const pins = admitted.kind === 'ready' ? admitted.organization.pins : EMPTY.pins;
  const collapsed = admitted.kind === 'ready' && admitted.organization.collapsed;
  const locked = admitted.kind === 'unreadable';
  const sentence = admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : snapshot.phase === 'error' ? SENTENCES.unread : undefined;
  return useMemo(() => (store === undefined ? undefined : { pins, collapsed, sentence, locked, change: (operation: Operation) => change(store, operation) }), [store, pins, collapsed, sentence, locked]);
}
