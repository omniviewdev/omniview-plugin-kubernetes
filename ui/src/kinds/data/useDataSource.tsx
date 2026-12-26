import { ErrorBody, LoadingBody } from '@omniviewdev/kit';
import { useEffect, useMemo, useSyncExternalStore } from 'react';

import type { useDetailEditor } from '../detail/editor/useDetailEditor';

import { DataTab } from './DataTab';
import { DATA_TAB, type DataSpec } from './spec';
import { useDraftStore } from './store';

// The Data tab's place in the page of one object: the source hook of a kind that has a Data tab (`KindDetail.data`), which `detail/page.ts` chains before the Editor's where the kind has both. It keeps the draft above the tab, so that it outlives a change of tab and a read that fails, and says the page is unsaved while the draft holds a change (`DetailPageViewV1.unsaved`: the host asks before it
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
    const { readableRecord: readable, readableTarget: target, refreshing, failure, withdrawn, deleted } = view;
    const data = useMemo(() => (readable === undefined ? undefined : spec.dataOf(readable)), [readable]);
    // What a person revealed of a Secret is in its draft (`base` and `value`), and the draft is held above the tab. It does not outlive what the host vouched for: when the host takes the object back (a denial) or says it is gone (a complete
    // read without it) it is retired, and so is the draft of another incarnation than the object now read (an object made again under its name), which is not drawn over for the one commit before this effect runs. A read that fails or is on its way again retires nothing.
    const incarnation = readable?.record.reference.incarnation;
    const held = store.read();
    const replaced = held !== undefined && incarnation !== undefined && held.incarnation !== incarnation;
    useEffect(() => {
      if (withdrawn || deleted || replaced) {
        // An edit that goes with the object it was for is said to be gone, on the tab that is drawn next. A save that is out says its own.
        if ((deleted || replaced) && store.dirty() && store.readSave()?.kind !== 'saving') {
          store.writeSave({ kind: 'retired' });
        }

        store.write(undefined);
      }
    }, [withdrawn, deleted, replaced, store]);
    const presented = source.view;
    if (presented === undefined) {
      return { source, unsaved };
    }

    const content = exact && readable !== undefined && target !== undefined && !withdrawn && !replaced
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
