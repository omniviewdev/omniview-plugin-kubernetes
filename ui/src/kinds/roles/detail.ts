import type { Value } from '@omniviewdev/runtime/ui/v1';

import { Permissions } from '../../rbac/Permissions';
import type { KindDetail } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { facts, overviewModel, textFact } from '../detail/overview';
import { timeOf } from '../fields';

function tags(value: Value | undefined): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  if (value?.kind === 'map') {
    for (const [key, entry] of Object.entries(value.value)) {
      if (entry.kind === 'string') result[key] = entry.value;
    }
  }
  return result;
}

// Both RBAC kinds share this projection. Only metadata feeds the overview; the
// Permissions tab reads the declared grants from the versioned backend action.
export const roleDetail = {
  primaryTab: { tab: { id: 'permissions', label: 'Permissions' }, Body: Permissions, fill: true },
  overview: overviewModel(({ record: { body, reference, sourceRevision } }) => {
    const raw = body.kind === 'map' ? body.value.metadata : undefined;
    const meta = raw?.kind === 'map' ? raw.value : undefined;
    const created = meta?.creationTimestamp;
    return {
      state: undefined,
      createdAt: timeOf(created?.kind === 'string' || created?.kind === 'timestamp' ? created.value : undefined),
      summary: [],
      details: facts(
        textFact('uid', 'UID', reference.incarnation, { mono: true }),
        textFact('resourceVersion', 'Resource version', sourceRevision, { mono: true }),
      ),
      conditions: [],
      labels: labelModels(tags(meta?.labels)),
      annotations: annotationModels(tags(meta?.annotations)),
    };
  }),
} satisfies Pick<KindDetail, 'primaryTab' | 'overview'>;
