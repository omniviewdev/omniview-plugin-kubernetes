import { useFindings } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { attentionOf } from '../../attention/model';
import { attentionSection } from '../../attention/section';
import { useAttentionRead } from '../../attention/useAttention';
import type { KindSections, KindSectionsInput } from '../definition';

import { namespaceSections } from './sections';
import { useNamespaceFailing } from './useNamespaceFailing';
import { namespaceReadAt, useNamespaceSummary } from './useNamespaceSummary';

const NONE: KindSections = { sections: [] };

/** Above the contents (15): the section keeps its height from the first frame, and what grows as it is read stands under it. */
const ATTENTION = 14;

/**
 * The sections a Namespace's Overview adds: what needs attention in it (what the plugin's checks found, and what fails that they say nothing of) and what it holds, from the backend, kept as `useNamespaceSummary` keeps it. Needs attention stands as long as the page shows the
 * Namespace; what it holds is read only while the page can name the Namespace's current version.
 */
export function useNamespaceSections({ pluginID, record, shown, findings, onRefresh }: KindSectionsInput): KindSections {
  const { read, retry } = useNamespaceSummary(pluginID, record, onRefresh);
  const name = shown?.record.reference.address.id;
  const current = record !== undefined;
  const attention = useAttentionRead(findings, pluginID, shown?.route.connection, name === undefined ? [] : [name]);
  const { failing, pods, unreadable, reading } = useNamespaceFailing(pluginID, shown?.route.connection, name);
  // The Namespace itself is in no namespace: what was found on it (one that does not go away) is read of the object.
  const own = useFindings(findings, shown === undefined ? undefined : { pluginID, route: shown.route, reference: shown.record.reference });
  // The Namespace whose rows of Needs attention the person asked to see all of.
  const [allOf, setAllOf] = useState<string>();
  return useMemo(() => {
    if (name === undefined) {
      return NONE;
    }

    const needs = attentionSection(attentionOf(attention, { own: { name, findings: own }, failing, pods, unreadable, reading }), { all: allOf === name, toggle: () => { setAllOf((held) => (held === name ? undefined : name)); } }, ATTENTION);
    return { sections: [needs, ...(current ? namespaceSections({ read, retry }) : [])], readAt: namespaceReadAt(read) };
  }, [name, current, attention, own, failing, pods, unreadable, reading, allOf, read, retry]);
}
