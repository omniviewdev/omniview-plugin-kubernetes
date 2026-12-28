import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { Permissions } from '../../rbac/Permissions';
import { useBoundSections } from '../../rbac/useAccessSections';
import type { KindDetail, KindSections, KindSectionsInput } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, presentSections, textFact } from '../detail/overview';
import { timeOf } from '../fields';
import { isObject } from '../object';

import { aggregationCard } from './aggregation';
import { rulesMatrix, shownRules } from './matrix';
import { rulesOf } from './rules';

// Both RBAC kinds share this projection. The Overview says what the role declares from its own fields (its rules as a matrix of resources against verbs, and for a ClusterRole what it aggregates); who the role is bound to is the backend's to say
// (`../../rbac/useAccessSections.ts`), and what the Permissions tab shows is read from the versioned backend action.

const rulesOfBody = (host: HostRecord): unknown => {
  const body = host.record.body;
  return isObject(body) ? body.rules : undefined;
};

/** The rules of the role the page draws, as the matrix of the Overview, and the card of who it is bound to: the first is a way of reading the record, and the second is the graph's, a snapshot read again on the page's Refresh. */
function useRoleSections(input: KindSectionsInput): KindSections {
  const { sections: bound } = useBoundSections(input);
  const { shown } = input;
  const matrix = useMemo(() => (shown === undefined ? undefined : rulesMatrix(rulesOfBody(shown))), [shown]);
  const identity = shown?.addressKey ?? '';
  const [expansion, setExpansion] = useState({ identity, all: false });
  const expanded = expansion.identity === identity && expansion.all;
  const toggle = () => {
    setExpansion((held) => ({ identity, all: held.identity === identity ? !held.all : true }));
  };
  return { sections: [...(matrix === undefined || matrix.rows.length === 0 ? [] : [shownRules(matrix, expanded, toggle)]), ...bound] };
}

export const roleDetail = {
  primaryTab: { tab: { id: 'permissions', label: 'Permissions' }, Body: Permissions, fill: true },
  overview: overviewModel((host) => {
    const { reference, sourceRevision } = host.record;
    const json = host.record.body;
    const meta = detailMeta(isObject(json) ? json.metadata : undefined);
    const rules = rulesOf(rulesOfBody(host));
    return {
      state: undefined,
      createdAt: timeOf(meta.creationTimestamp),
      details: facts(
        textFact('rules', 'Rules', rules === undefined ? undefined : String(rules.count)),
        textFact('uid', 'UID', reference.incarnation, { mono: true }),
        textFact('resourceVersion', 'Resource version', sourceRevision, { mono: true }),
      ),
      sections: presentSections(aggregationCard(json, meta.labels)),
      conditions: [],
      labels: labelModels(meta.labels),
      annotations: annotationModels(meta.annotations),
    };
  }),
  useSections: useRoleSections,
} satisfies Pick<KindDetail, 'primaryTab' | 'overview' | 'useSections'>;
