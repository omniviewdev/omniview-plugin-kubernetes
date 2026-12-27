import { useCallback, useMemo, useState } from 'react';

import { affectedIn } from './affected';
import type { Subject } from './operate';
import { affectedOf } from './releases';
import { useAsked } from './source';
import type { AffectedView } from './views/review';

/** What the change of a plan touches. Nobody is asked before a person opens it, and the plan can start without it. */
export function useAffected(plugin: string, subject: Subject | undefined, plan: string | undefined): AffectedView {
  const [open, show] = useState(false);
  const binding = useMemo(() => open && subject && 'record' in subject && plan ? affectedOf(plugin, subject, plan) : undefined, [plugin, open, subject, plan]);
  const answer = useAsked(binding, 'read access to the release', useCallback((body: unknown) => plan ? affectedIn(body, plan) : undefined, [plan]));
  return { open, show, answer };
}
