import { useState } from 'react';

import type { KindSections, KindSectionsInput } from '../kinds/definition';

import { useBoundTo } from './boundTo';
import { accessSection, boundSection } from './sections';
import { useAccessRead } from './useAccessRead';

// The hooks of the Overview cards that say who is bound to what (`./sections.ts`): a ServiceAccount's Access and a Role's or a ClusterRole's Bound to. The Access card reads the plugin's backend for the object the page draws, through a `read` binding that the host
// runs again when a Role or a binding changes (`./useAccessRead.ts`); the Bound to card is the graph's (`./boundTo.ts`), a snapshot that is read again on the page's Refresh. Each owns the one thing its card acts on, whether it shows all its rows. The page never reads a
// list of bindings, roles or accounts.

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
export function useAccessSections({ pluginID, shown, record, target, onRefresh, resolve }: KindSectionsInput): KindSections {
  // `record` and `target` are present only while the page can name the object's current version: nothing is read without both.
  const { read, retry, readAt } = useAccessRead(pluginID, shown, target === undefined ? undefined : record, onRefresh);
  const { expanded, toggle } = useExpansion(shown);
  // Nothing is said before the page has the object: a card that reads nothing has nothing to say.
  return shown === undefined ? { sections: [] } : { sections: [accessSection(read, { expanded, toggle, retry, resolve })], readAt };
}

/** The Bound to card of a Role or a ClusterRole: the subjects of the bindings that grant it. */
export function useBoundSections({ pluginID, record, onRefresh, resolve }: KindSectionsInput): KindSections {
  // Bound and drawn against `record`, the object the page may read at its current version: `shown` is display data the page keeps while it reads again, and the page may no longer be authorized to read what it shows.
  const { read, retry, readAt } = useBoundTo(pluginID, record, onRefresh);
  const { expanded, toggle } = useExpansion(record);
  return record === undefined ? { sections: [] } : { sections: [boundSection(read, { expanded, toggle, retry, resolve })], readAt };
}
