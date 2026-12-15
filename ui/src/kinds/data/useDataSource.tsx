import { ErrorBody, LoadingBody } from '@omniviewdev/kit';
import { useMemo, useSyncExternalStore } from 'react';

import type { useDetailEditor } from '../detail/editor/useDetailEditor';

import { DataTab } from './DataTab';
import { DATA_TAB, type DataSpec } from './spec';
import { useDraftStore } from './store';

// The Data tab's place in the page of one object: the page's source hook for a kind that has a Data tab (`KindDetail.data`), in the place the Editor tab's is for a kind that has an editor (`detail/page.ts` chooses one for the life of
// the page). It keeps the draft above the tab, so that it outlives a change of tab and a read that fails, and says the page is unsaved while the draft holds a change (`DetailPageViewV1.unsaved`: the host asks before it
// closes a tab that has one). It adds the tab's content, and the number of keys to the tab.

const hooks = new WeakMap<DataSpec, typeof useDetailEditor>();

/** The page's source hook for a kind with a Data tab. One hook for each kind, made once: the same function for as long as the page lives, however often the pages are made. */
export function dataSourceOf(spec: DataSpec): typeof useDetailEditor {
  const made = hooks.get(spec);
  if (made !== undefined) {
    return made;
  }

  const hook: typeof useDetailEditor = function useDataEntries(source, view, _kind, { plugin, route }, _selectedConnection, exact) {
    const { name = '', namespace = '' } = route.params;
    const key = JSON.stringify([plugin, route.page, route.connection, namespace, name]);
    const store = useDraftStore(key);
    const unsaved = useSyncExternalStore(store.subscribe, store.dirty);
    const { readableRecord: readable, readableTarget: target, refreshing, failure } = view;
    const data = useMemo(() => (readable === undefined ? undefined : spec.dataOf(readable)), [readable]);
    const presented = source.view;
    if (presented === undefined) {
      return { source, unsaved };
    }

    const content = exact && readable !== undefined && target !== undefined
      ? <DataTab key={key} pluginID={plugin} spec={spec} record={readable} store={store} />
      : refreshing && exact
        ? <LoadingBody label={DATA_TAB.label} columns={3} />
        : <ErrorBody title={`${DATA_TAB.label} unavailable`} message={!exact ? 'Select a connection to open this view.' : failure ? undefined : 'Refresh the resource to read its current version.'} />;
    return {
      source: {
        ...source,
        view: {
          ...presented,
          ...(data === undefined ? {} : { counts: { ...presented.counts, [DATA_TAB.id]: data.entries.length } }),
          tabs: { ...presented.tabs, [DATA_TAB.id]: { kind: 'custom', content } },
        },
      },
      unsaved,
    };
  };
  hooks.set(spec, hook);
  return hook;
}
