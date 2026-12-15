import { useState } from 'react';

import type { KindSectionsInput } from '../kinds/definition';
import type { OverviewSection } from '../kinds/detail/overview';

import { readAccess, readRoleBindings, type Access, type RoleBindings } from './accessRead';
import { accessSection, boundSection, type SectionState } from './sections';
import { useBackendRead, type BackendReader, type BackendRead, type Revisioned } from './useBackendRead';

// The hooks of the Overview cards that say who is bound to what (`./sections.ts`): a ServiceAccount's Access and a Role's or a ClusterRole's Bound to. Each reads the plugin's backend for the object the page draws, keeps the answer current by the backend's
// own revision (`./useBackendRead.ts`), and owns the one thing the card acts on, whether it shows all its rows. The page never reads a list of bindings, roles or accounts.

const same = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

function useCard<T extends Revisioned>(
  { pluginID, shown, record, target }: KindSectionsInput,
  load: BackendReader<T>,
  build: (read: BackendRead<T>, state: SectionState) => OverviewSection,
): readonly OverviewSection[] {
  const { read, retry, live } = useBackendRead(pluginID, shown, record, target, load, same);
  const identity = shown === undefined ? '' : `${shown.addressKey}\u0000${shown.record.reference.incarnation ?? ''}`;
  const [expansion, setExpansion] = useState({ identity, all: false });
  const expanded = expansion.identity === identity && expansion.all;
  const toggle = () => {
    setExpansion((held) => ({ identity, all: held.identity === identity ? !held.all : true }));
  };
  // Nothing is said before the page has the object: a card that reads nothing has nothing to say.
  return shown === undefined ? [] : [build(read, { live, expanded, toggle, retry })];
}

/** The Access card of a ServiceAccount: the bindings that name it, and the role of each. */
export const useAccessSections = (input: KindSectionsInput): readonly OverviewSection[] => useCard<Access>(input, readAccess, accessSection);

/** The Bound to card of a Role or a ClusterRole: the subjects of the bindings that grant it. */
export const useBoundSections = (input: KindSectionsInput): readonly OverviewSection[] => useCard<RoleBindings>(input, readRoleBindings, boundSection);
