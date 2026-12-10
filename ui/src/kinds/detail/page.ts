import type { LinkTarget } from '@omniviewdev/kit';

import type { DetailPageV1 } from '../../contract/v1';
import { CONTAINERS_TAB } from '../../podspec/tab/view';
import { detailOf, typeKeyOf, type KindDefinition, type KindRow } from '../definition';

import { EDITOR_TAB } from './editor/useDetailEditor';
import type { ObjectRef } from './overview';
import { hasOverview, useKindDetailPage } from './useKindDetailPage';

/** The host draws the route, its list crumb and its tabs before the object has been read. */
export function detailPage(kind: KindDefinition<KindRow>, resolve: (ref: ObjectRef) => LinkTarget | undefined): DetailPageV1 {
  const detail = detailOf(kind);
  const subject = { kind: kind.kind, type: kind.type, nouns: kind.nouns, detail };
  return {
    kind: 'detail',
    reviewResourceType: kind.type,
    definition: {
      kind: kind.kind,
      // The kind's glyph, and the key of its type's visual: the header and the tab draw the object's visual over both.
      tile: { ...kind.tile, type: typeKeyOf(kind) },
      // A route names the object by its name, qualified by its namespace when the kind lives in one and two tabs would read alike.
      identity: { name: 'name', ...(detail.identity.length === 2 ? { facets: ['namespace'] } : {}) },
      // The list the object is read from: the crumb above it, and the sidebar entry that stays selected while the object is open.
      list: { page: kind.page, label: kind.nouns.other },
      tabs: [
        ...(hasOverview(kind) ? [{ id: 'overview', label: 'Overview' }] : []),
        ...(detail.podTemplate === undefined ? [] : [CONTAINERS_TAB]),
        EDITOR_TAB,
      ],
      // The tab points the page places, stated ahead of its data, so that a row's menu is offered a tab of this page only for one of them.
      ...(detail.tabPoints === undefined ? {} : { tabPoints: detail.tabPoints }),
    },
    usePage: (context) => useKindDetailPage(subject, context, resolve),
  };
}
