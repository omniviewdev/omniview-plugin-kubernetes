import { LoadingBody, Stack, ViewFrame } from '@omniviewdev/kit';
import { useResolvedResourceTarget, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import { newTextOf, optionParams, optionsIn, useReview } from './change';
import { readyIn, useAnswer, useCharts } from './charts/ask';
import { useAllowed } from './charts/hub';
import { choiceIn, contentsOf, fileTextOf, withPicked } from './charts/model';
import { mayAsk } from './charts/pressed';
import { useCarried } from './connected';
import { draftOf, keepDraft } from './drafts';
import { namespacesOf, useNamespaceScope, useRecordOpen } from './host';
import { lookOf, useChartVisual } from './look';
import { refusalOf, usePlan, type Subject } from './operate';
import { installPlanOf, PLAN_INSTALL, runOfRelease } from './operations';
import type { ReleaseProps } from './pages';
import { RECOVERY_PAGE, RELEASE_PAGE, RELEASE_TYPE, RELEASE_VISUAL, RUN_PAGE } from './releases';
import { useNow, useRun } from './source';
import { knownIn, useChartFile, useSettled, useSources } from './sources';
import { copy, listTarget, written } from './useRelease';
import { ChartStep } from './views/chart';
import { Defaults, Readme, ReadmeButton, type ChartFile } from './views/charts';
import { lacking, nameFault, namespaceFault, placeOf, proposedName, type Choice } from './views/choice';
import type { Params, ReleaseName } from './views/facts';
import { InstallReview, Names } from './views/install';
import { isActive, stopOf, type Options } from './views/operations';
import { ChangeHeader, PlanNotices } from './views/planned';
import { ValuesStep } from './views/values';
import styles from './views/views.module.css';
import { goesOn, namingLogin, sourceOf, useWizard, versionIn, waysBack } from './wizard';

const valuesOf = (body: unknown) => fileTextOf(body, 'values.yaml');
/** How long a name rests before a plan is made for it. */
const PAUSE = 400;
/** The type of releases in one namespace, which is what an install is about: there is no release yet. */
function useTypeIn(plugin: string, connection: string | undefined, namespace: string | undefined): { readonly subject?: Subject | undefined; readonly refused?: ReturnType<typeof refusalOf> | undefined } {
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: connection ?? '' }, type: RELEASE_TYPE, scope: useMemo(() => [{ dimension: 'namespace', match: 'oneOf' as const, values: [namespace ?? ''] }], [namespace]), enabled: connection !== undefined && namespace !== undefined });
  return useMemo(() => {
    if (!data) return { refused: error ? refusalOf(error) : undefined };
    const { route, provider, authority, type, scope } = data.target;
    return { subject: { route, typeTarget: { provider, authority, type, scope } } };
  }, [data, error]);
}

/** A new release: a chart, its name, its namespace and its values, and the review of what it makes. The address can name a chart, so a list of charts can lead here. */
export function Install({ context, objectVisual }: ReleaseProps) {
  useRecordOpen(context);
  const { plugin, route: { params, connection: where }, openPage, setParams, scope: selection } = context, { again, namespace: given = '' } = params;
  const [draft] = useState(() => again ? draftOf(where, { namespace: given, name: again }) : undefined);
  const { id, label, home, reach, missing } = useCarried(context), clock = useNow();
  const connection = useMemo(() => ({ id: id ?? '', label, releaseVisual: RELEASE_VISUAL, objectVisual }), [id, label, objectVisual]);
  // A draft is a whole choice, and its digest is that of its chart alone, as with an address.
  const [picked, pick] = useState<Partial<Choice>>({}), choice = draft ? withPicked(draft.choice, picked) : choiceIn(params, picked);
  const sources = useSources(plugin, choice.source === 'hub' ? undefined : id, choice), { target } = sources;

  // The one namespace that is chosen for the connection, else the one of its context, as with Helm.
  const scope = useNamespaceScope(selection), only = scope ? namespacesOf(scope) : [];
  const [typed, rename] = useState<Partial<ReleaseName>>(again ? { name: again } : {});
  const release = { name: typed.name ?? proposedName(choice), namespace: typed.namespace ?? params.namespace ?? (only.length === 1 ? only[0] : home ?? 'default') };
  const wrong = nameFault(release.name) ?? namespaceFault(release.namespace), lacks = lacking(choice) ?? (sources.changed ? 'Source changed' : sources.removed ? 'Choose a repository' : undefined);
  const [named] = useState(() => lacking(choice) === undefined && mayAsk(choice));
  const { step, open, chosen, waits, text, write, checked, blocked, discard, check, guard, line, question } = useWizard({ noun: 'install', icon: 'plus', params, setParams, choice, lacks, holds: wrong, draft, given: named, known: knownIn(choice, sources) });

  // A name is asked about once a person stops typing it.
  const name = useSettled(release.name, PAUSE), namespace = useSettled(release.namespace, PAUSE), settled = name === release.name && namespace === release.namespace && !wrong;
  const asking = settled && chosen !== undefined;
  const about = useMemo(() => ({ namespace, name }), [namespace, name]);
  const options = optionsIn(params, 'install'), { wait, timeout, onFailure, createNamespace = false, skipCrds = false } = options;
  const input = useMemo(() => asking ? { name, ...sourceOf(chosen), values: checked, createNamespace, skipCrds, wait, timeoutSeconds: timeout, onFailure } : undefined, [asking, name, chosen, checked, createNamespace, skipCrds, wait, timeout, onFailure]);
  const { subject, refused: unreached } = useTypeIn(plugin, id, asking ? namespace : undefined), version = versionIn(chosen);
  const made = namingLogin(usePlan(plugin, subject, PLAN_INSTALL, input, useCallback((answer: Value) => installPlanOf(answer, about, version), [about, version])), chosen);
  const planning = unreached ? { ...made, making: false, refused: unreached } : made, { plan, refused, making } = planning;
  const { run } = useRun(useMemo(() => asking ? runOfRelease(plugin, id, about) : undefined, [asking, plugin, id, about]), reach);
  const openRun = (planned?: string) => { openPage?.({ page: RUN_PAGE, params: written({ ...about, plan: planned }) }); };
  const { standing, ...own } = useReview({ plugin, planning, subject, facts: undefined, run, reach, clock, openRun, input, noted: params.note ?? '', about: step === 'review' ? `${namespace}/${name}` : undefined, follows: goesOn });

  // A page of a connection asks the plugin by way of it. The package of a chart that a person opened is held, so this fetches nothing, and a page that comes back asks for none.
  const charts = useCharts(plugin, { id, pending: id === undefined }), hub = choice.source === 'hub' ? `hub:${choice.repository}` : '', allowed = useAllowed(hub, choice.chart);
  const { answer: opened } = useAnswer(plugin, charts, 'helm.charts.read', useMemo(() => hub && allowed ? { source: hub, name: choice.chart, version: choice.version, ...(choice.digest ? { digest: choice.digest } : {}) } : undefined, [hub, allowed, choice.chart, choice.version, choice.digest]), contentsOf);
  // Nothing here reads a chart of a registry, so it says nothing of its logo.
  const place = placeOf(choice, sources.repositories.state === 'ready' ? sources.repositories.items : [], readyIn(opened)?.host), look = lookOf(choice.chart, readyIn(opened)), visual = useChartVisual(choice.source === 'repository' ? lookOf(choice.chart, sources.versions?.state === 'ready' ? sources.versions : undefined) : look);
  const [reading, read] = useState(false), readme = useChartFile(plugin, reading && step === 'chart' ? target : undefined, choice.version || (sources.versions?.state === 'ready' ? sources.versions.items[0]?.version ?? '' : ''), 'readme');
  const defaults = useChartFile(plugin, step === 'values' && chosen?.source === 'repository' ? target : undefined, chosen?.version ?? '', 'values');
  // No repository of Helm has a chart of Artifact Hub, so the plugin reads its package.
  const ofHub = useAnswer(plugin, charts, 'helm.charts.file', useMemo(() => step === 'values' && chosen?.source === 'hub' ? { source: `hub:${chosen.repository}`, name: chosen.chart, version: chosen.version, ...(chosen.digest ? { digest: chosen.digest } : {}), path: 'values.yaml' } : undefined, [step, chosen]), valuesOf).answer;
  const beside: ChartFile | undefined = ofHub ? ofHub.state === 'ready' ? { state: 'ready', text: ofHub.value } : ofHub.state === 'failed' ? { state: 'failed', reason: ofHub.refused.message } : ofHub : defaults;

  const guarded = guard(standing.sent?.state === 'over' && standing.sent.outcome.status === 'ok'), change = (next: Params) => { setParams(written({ ...params, ...next })); };
  const choose = (next: Partial<Options>) => { change(optionParams({ ...options, ...next })); }, facts = { release, connection, visual };
  const act = {
    ...own, start: () => { if (chosen) keepDraft(where, about, { choice: chosen, text: checked }); own.start(); }, copy, setParams: change, openReleases: guarded(() => { openPage?.(listTarget(id)); }), openRun: guarded(own.openRun),
    openTaken: guarded(() => { openPage?.({ page: RELEASE_PAGE, params: about }); }), recoverTaken: guarded(() => { openPage?.({ page: RECOVERY_PAGE, params: about }); }),
  };
  const { fix, instead, toValues } = waysBack(planning, sources, open), planned = newTextOf(plan, params);
  if (missing && (step === 'chart' || waits) && sources.repositories.state !== 'ready') return missing;
  if (waits) return <LoadingBody label="Chart" columns={2} />;
  if (step === 'review') return <>
    <InstallReview facts={facts} options={options} standing={standing} steps={line} instead={instead} fix={fix} toValues={toValues} asked={planned?.asked ?? (params.sheet === 'manifest' && plan ? { missing: 'Not in this plan' } : undefined)} texts={{ after: planned?.after }} act={{
      ...act, change: choose, openText: (object, hook) => { change({ sheet: 'manifest', object, hook: hook ? '1' : undefined }); },
    }} />
    {question}
  </>;
  const stop = step === 'values' ? stopOf(standing) : undefined, current = checked === text && settled, title = release.name ? `Install ${release.name}` : 'Install chart';
  const readable = choice.source === 'repository' && target !== undefined;
  return <>
    <ViewFrame label={`${title}: ${step}`} resetKey={step} header={<><ChangeHeader title={title} crumb="Install" icon="plus" facts={facts} act={act}
      state={step === 'values' && !wrong && making ? { role: 'progress', label: 'Checking', motion: 'auto' } : stop && plan && current && stop.face?.role === 'attention' ? stop.face : { role: 'stopped', label: 'Draft' }}
      lines={chosen && step === 'values' ? [{ text: `${chosen.source === 'oci' ? proposedName(chosen) : chosen.chart} ${version ?? ''}`.trim() }, ...(place ? [{ text: place, icon: 'database' as const }] : [])] : []}
      primary={step === 'chart' ? { id: 'next', label: 'Values', icon: 'arrow-right', disabledReason: lacks, onSelect: () => { open('values'); } } : { id: 'next', label: 'Review', icon: 'arrow-right', disabledReason: blocked, onSelect: () => { open('review'); } }}
      secondary={step === 'values' && text ? [{ id: 'discard', label: 'Discard', icon: 'rotate-ccw', onSelect: discard }] : undefined} />{line}</>}>
      <div className={styles.change}>{step === 'chart'
        ? <div className={readable && reading ? styles.beside : undefined}>
          <ChartStep now={clock} choice={choice} look={look} place={place} change={next => { pick(last => ({ ...last, ...next })); }} {...sources} about={readable && <ReadmeButton chart={choice.chart} open={() => { read(true); }} />} />
          {readable && reading && <Readme title={choice.chart} file={readme ?? { state: 'reading' }} copy={copy} close={() => { read(false); }} />}
        </div>
        : <Stack gap={16}>
          {!wrong && !isActive(run) && (refused !== undefined || current) && <PlanNotices noun="install" facts={facts} act={act} standing={standing} instead={instead} told={['values', 'name', 'namespace']} />}
          <Names release={release} change={next => { rename(last => ({ ...last, ...next })); }} plan={settled && !making ? plan : undefined} options={options} choose={choose} openTaken={act.openTaken} recoverTaken={act.recoverTaken} />
          <ValuesStep release={release} standing={planning} text={text} write={write} current={checked === text} check={() => { check(planning.again); }} next={() => { open('review'); }}
            beside={beside && chosen && <Defaults file={beside} uri={`helm-chart:/${chosen.repository}/${chosen.chart}/${chosen.version}/values.yaml`} />} />
        </Stack>}</div>
    </ViewFrame>
    {question}
  </>;
}
