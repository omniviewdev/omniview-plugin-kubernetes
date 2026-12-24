import type { LinkTarget } from '@omniviewdev/kit';
import type { DetailPageV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { eventsTab } from '../../events/tab';
import { CONTAINERS_TAB } from '../../podspec/tab/view';
import { withoutValues } from '../data/manifest';
import { DATA_TAB } from '../data/spec';
import { dataSourceOf } from '../data/useDataSource';
import { typeKeyOf } from '../definition';

import { EDITOR_TAB, useDetailEditor } from './editor/useDetailEditor';
import type { ObjectRef } from './overview';
import { useKindDetailPage, type DetailedKind } from './useKindDetailPage';

// The page of one object as the plugin contributes it (`contributionV1.pages`): its static definition, which the host's detail page draws before it has read anything, and its one data hook. This is the ONE
// detail contribution beside `listPage` (`../list.tsx`): every kind that has an overview has `detailPage(definition, resolve)`, and nothing here knows which kind it is given. The return type is where
// the page's types meet the contract's.
export function detailPage(kind: DetailedKind, resolve: (ref: ObjectRef) => LinkTarget | undefined): DetailPageV1 {
  const { data } = kind.detail;
  // A covered record holds no value, so its YAML is only read, and the Data tab changes the values.
  const editor = data?.covered ? useCoveredEditor : useDetailEditor;
  const useData = data === undefined ? undefined : dataSourceOf(data);
  const useSource = useData === undefined ? editor : bothSources(useData, editor);
  return {
    kind: 'detail',
    resourceType: typeKeyOf(kind),
    definition: {
      kind: kind.kind,
      // The kind's glyph, and the key of its type's visual: the header and the tab draw the object's visual over both.
      tile: { ...kind.tile, type: typeKeyOf(kind) },
      // A route names the object by its name, qualified by its namespace when the kind lives in one and two tabs would read alike.
      identity: { name: 'name', ...(kind.detail.identity.length === 2 ? { facets: ['namespace'] } : {}) },
      // The list the object is read from: the crumb above it, and the sidebar entry that stays selected while the object is open.
      list: { page: kind.page, label: kind.nouns.other },
      tabs: [
        ...(kind.detail.primaryTab ? [kind.detail.primaryTab.tab] : []),
        { id: 'overview', label: 'Overview' },
        ...(kind.detail.podTemplate === undefined ? [] : [CONTAINERS_TAB]),
        ...(kind.detail.secondaryTab ? [kind.detail.secondaryTab.tab] : []),
        eventsTab.tab,
        ...(data === undefined ? [] : [DATA_TAB]),
        EDITOR_TAB,
      ],
      // The tab points the page places, stated ahead of its data, so that a row's menu is offered a tab of this page only for one of them.
      ...(kind.detail.tabPoints === undefined ? {} : { tabPoints: kind.detail.tabPoints }),
    },
    usePage: (context) => useKindDetailPage(kind, context, resolve, useSource),
  };
}

const useCoveredEditor: typeof useDetailEditor = (source, view, kind, context, selectedConnection, exact) =>
  useDetailEditor(source, view, kind, context, selectedConnection, exact, withoutValues);

/** A page has one source hook: the two of a page with the Data tab and the Editor, one after the other. Each keeps its own draft. */
function bothSources(first: typeof useDetailEditor, second: typeof useDetailEditor): typeof useDetailEditor {
  return function useBothSources(source, view, kind, context, selectedConnection, exact) {
    const data = first(source, view, kind, context, selectedConnection, exact);
    const edited = second(data.source, view, kind, context, selectedConnection, exact);
    return { source: edited.source, unsaved: data.unsaved === true || edited.unsaved === true };
  };
}
