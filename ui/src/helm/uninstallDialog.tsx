import { useCallback, useMemo, useState, type ReactNode } from 'react';

import { optionsIn, storageIn, useChangeOf, useReview } from './change';
import { usePlan } from './operate';
import { PLAN_UNINSTALL, uninstallPlanOf } from './operations';
import type { ReleaseProps } from './pages';
import { useBegun } from './press';
import { UNINSTALL_PAGE } from './releases';
import type { ReleaseName } from './views/facts';
import { Uninstalling } from './views/uninstalling';

/** The question about one release, which stands on the page that it was asked on. It is planned and started as the review does it. */
function Asked({ close, ...props }: ReleaseProps & { readonly close: () => void }) {
  const { plugin, release, act, facts, connection, subject, reach, now: clock, run } = useChangeOf(props, false, false);
  const options = optionsIn({}, 'uninstall'), { timeout } = options, storage = facts && storageIn(facts);
  const input = useMemo(() => storage ? { keepHistory: false, skipHooks: false, timeoutSeconds: timeout, storage } : undefined, [timeout, storage]);
  const planning = usePlan(plugin, subject, PLAN_UNINSTALL, input, useCallback((answer: Parameters<typeof uninstallPlanOf>[0]) => uninstallPlanOf(answer, release), [release]));
  const leave = (go: () => void) => () => { close(); go(); }, openRun = (plan?: string) => { leave(() => { act.openRun(plan); })(); };
  const { standing, start, ...own } = useReview({ plugin, planning, subject, facts, run, reach, clock, openRun, input, about: `${release.namespace}/${release.name}` });
  const begin = useBegun(planning.plan?.id, start);
  return <Uninstalling facts={facts ?? { release, connection }} standing={standing} act={{ ...act, ...own, start: begin, close, recover: act.recover && leave(act.recover), openDetails: leave(() => { props.context.openPage?.({ page: UNINSTALL_PAGE, params: { ...release } }); }) }} />;
}
/** The way to an uninstall from any page. */
export function useUninstall(props: ReleaseProps): { readonly ask: (release: ReleaseName) => void; readonly dialog: ReactNode } {
  const [asked, setAsked] = useState<ReleaseName>(), { context } = props;
  const about = useMemo(() => asked && { ...context, route: { ...context.route, params: { namespace: asked.namespace, name: asked.name } } }, [asked, context]);
  return { ask: setAsked, dialog: asked && about && <Asked key={`${asked.namespace}/${asked.name}`} {...props} context={about} close={() => { setAsked(undefined); }} /> };
}
