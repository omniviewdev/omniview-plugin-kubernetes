import { useState } from 'react';

import type { KindSectionsInput } from '../kinds/definition';
import type { OverviewSection } from '../kinds/detail/overview';

import { readAccess } from './accessRead';
import { useBoundTo } from './boundTo';
import { accessSection, boundSection } from './sections';
import { useBackendRead } from './useBackendRead';

// The hooks of the Overview cards that say who is bound to what (`./sections.ts`): a ServiceAccount's Access and a Role's or a ClusterRole's Bound to. The Access card reads the plugin's backend for the object the page draws and keeps the answer current by the backend's own
// revision (`./useBackendRead.ts`); the Bound to card is the graph's (`./boundTo.ts`), a snapshot that is read again on the page's Refresh. Each owns the one thing its card acts on, whether it shows all its rows. The page never reads a list of bindings, roles or accounts.

const same = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether a card shows all its rows, for the object the page draws: another object starts with the first rows. */
function useExpansion(shown: KindSectionsInput['shown']): { readonly expanded: boolean; readonly toggle: () => void } {
  const identity = shown === undefined ? '' : `${shown.addressKey}\u0000${shown.record.reference.incarnation ?? ''}`;
  const [expansion, setExpansion] = useState({ identity, all: false });
  const expanded = expansion.identity === identity && expansion.all;
  const toggle = () => {
    setExpansion((held) => ({ identity, all: held.identity === identity ? !held.all : true }));
  };
  return { expanded, toggle };
}

/** The Access card of a ServiceAccount: the bindings that name it, and the role of each. */
export function useAccessSections({ pluginID, shown, record, target }: KindSectionsInput): readonly OverviewSection[] {
  const { read, retry, live } = useBackendRead(pluginID, shown, record, target, readAccess, same);
  const { expanded, toggle } = useExpansion(shown);
  // Nothing is said before the page has the object: a card that reads nothing has nothing to say.
  return shown === undefined ? [] : [accessSection(read, { live, expanded, toggle, retry })];
}

/** The Bound to card of a Role or a ClusterRole: the subjects of the bindings that grant it. */
export function useBoundSections({ pluginID, record, onRefresh }: KindSectionsInput): readonly OverviewSection[] {
  // Bound and drawn against `record`, the object the page may read at its current version: `shown` is display data the page keeps while it reads again, and the page may no longer be authorized to read what it shows.
  const { read, retry } = useBoundTo(pluginID, record, onRefresh);
  const { expanded, toggle } = useExpansion(record);
  return record === undefined ? [] : [boundSection(read, { expanded, toggle, retry })];
}
