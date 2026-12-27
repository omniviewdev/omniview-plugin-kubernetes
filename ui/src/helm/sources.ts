import { callAction, jsonToValue, runAction, useBinding, valueToJSON, type BindingProjection, type DataState, type HostRecord, type ResourcesBinding, type ScopeConstraint } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { count, each, instant, members, textOf, texts } from './fields';
import { useServerVersion } from './host';
import { refusalOf } from './operate';
import type { Choice } from './views/choice';
import type { Charts, Repositories, Sources, Versions } from './views/chart';
import type { ChartFile, Found, FoundChart } from './views/charts';
import { brief } from './views/operations';

// Where a chart can come from: the repositories that Helm is configured with on this machine, and what their indexes on this machine say. Nothing here fetches by itself or looks for the newest version.

const source = (plugin: string, connection: string, type: string, ...more: readonly ScopeConstraint[]) =>
  ({ source: 'resources', plugin, connection, type, representation: 'helm-native-v1', scope: [{ dimension: 'domain', match: 'any' }, ...more], updates: 'none' }) as const satisfies ResourcesBinding;
const named: BindingProjection = { fields: ['/name'] };
const phaseOf = ({ phase }: DataState) => phase === 'ready' ? 'ready' : phase === 'idle' || phase === 'loading' ? 'reading' : 'failed';

/** The host has one sentence for each of these classes, and it speaks of a cluster or a provider. Here the chart source is what did not answer. */
export const loginRefused = (what: 'repository' | 'registry') => `${what === 'registry' ? 'Registry' : 'Repository'} login refused`;
const notFetched: Readonly<Record<string, string>> = { CONNECTION_ERROR: 'Repository not responding', UNAVAILABLE: 'Repository not responding', TIMEOUT: 'Repository timed out', UNAUTHORIZED: loginRefused('repository') };

function versionsIn(body: unknown): Omit<Extract<Versions, { state: 'ready' }>, 'state'> | undefined {
  const data = members(members(body)?.data);
  if (!data || !Array.isArray(data.versions)) return undefined;
  const items = each(data.versions, item => { const version = textOf(item.version); return version ? { version, app: textOf(item.appVersion), at: instant(item.created), deprecated: item.deprecated === true, kube: textOf(item.kubeVersion), excluded: item.excluded === true, digest: textOf(item.digest) } : undefined; });
  return { items, total: Math.max(items.length, count(data.total)), icon: textOf(data.icon), sources: texts(data.sources) };
}

function foundIn(body: unknown): Extract<Found, { state: 'ready' }> | undefined {
  const data = members(members(body)?.data);
  if (!data || !Array.isArray(data.charts)) return undefined;
  const items = each(data.charts, (item): FoundChart | undefined => { const name = textOf(item.name); return name ? { name, icon: textOf(item.icon), sources: texts(item.sources), version: textOf(item.version), description: textOf(item.description), deprecated: item.deprecated === true } : undefined; });
  return { state: 'ready', items, matched: Math.max(items.length, count(data.matched)), refreshed: instant(data.refreshed) };
}
/** Something that changes with each key, once a person pauses. */
export function useSettled<T>(value: T, pause: number): T {
  const [settled, settle] = useState(value);
  useEffect(() => { const timer = window.setTimeout(() => { settle(value); }, pause); return () => { window.clearTimeout(timer); }; }, [value, pause]);
  return settled;
}
/** What came of a read. With neither of the two it is on its way. */
type Told<T> = { readonly value?: T | undefined; readonly refused?: { readonly code: string; readonly message: string } | undefined };
/** The answer to one read of a record that is there. Another record, other parameters or another `turn` asks again, and `read` finds nothing in an answer that is not what was asked for. */
function useRead<T>(plugin: string, target: HostRecord | undefined, action: string, params: Readonly<Record<string, string>>, turn: number, read: (body: unknown) => T | undefined): Told<T> | undefined {
  const key = JSON.stringify(params);
  const asked = useMemo(() => target && { target, key, turn }, [target, key, turn]);
  const [held, setHeld] = useState<{ readonly asked: object } & Told<T>>();
  useEffect(() => {
    if (!asked) return;
    const controller = new AbortController(), { signal } = controller, { route, record: { reference } } = asked.target;
    callAction({ pluginID: plugin, request: { route, reference, action, input: jsonToValue(JSON.parse(asked.key) as Record<string, string>) }, signal }).then(
      answer => { const value = read(valueToJSON(answer)); if (!signal.aborted) setHeld({ asked, ...(value === undefined ? { refused: { code: 'UNVERIFIED', message: 'Answer not verified' } } : { value }) }); },
      (error: unknown) => { if (!signal.aborted) setHeld({ asked, refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read]);
  return asked && (held?.asked === asked ? held : {});
}
const textIn = (member: string) => (body: unknown) => { const data = members(members(body)?.data), text = data?.[member]; return typeof text === 'string' ? text : undefined; };
const readValues = textIn('values'), readReadme = textIn('readme');
/** A file out of the package of one version. `target`: nothing is asked without it. */
export function useChartFile(plugin: string, target: HostRecord | undefined, version: string, file: 'values' | 'readme'): ChartFile | undefined {
  const answer = useRead(plugin, version ? target : undefined, file === 'values' ? 'get-values' : 'get-readme', { version }, 0, file === 'values' ? readValues : readReadme);
  return answer && (answer.refused ? { state: 'failed', reason: brief(answer.refused.message) } : answer.value === undefined ? { state: 'reading' } : { state: 'ready', text: answer.value });
}

/** Whether a chart that an address names is there, as the repositories and their indexes on this machine say. */
export type Known = 'reading' | 'ready' | 'failed' | 'gone';
export function knownIn({ source, version }: Pick<Choice, 'source' | 'version'>, { repositories, charts, versions, target }: Pick<Sources, 'repositories' | 'charts' | 'versions'> & { readonly target: HostRecord | undefined }): Known {
  if (source !== 'repository') return 'ready';
  if (repositories.state !== 'ready') return repositories.state;
  if (charts?.state === 'reading' || (target && versions?.state === 'reading')) return 'reading';
  // A list that was cut, or that could not be read, says nothing of what it lacks.
  const lacksChart = charts?.state === 'ready' && !charts.cut && !target, lacksVersion = versions?.state === 'ready' && versions.items.length >= versions.total && !versions.items.some(item => item.version === version);
  return lacksChart || lacksVersion ? 'gone' : 'ready';
}

/** The repositories of Helm, the charts of the one that is chosen, and the versions of the chart that is chosen. */
export function useSources(plugin: string, connection: string | undefined, { repository, mark, chart }: Pick<Choice, 'repository' | 'mark' | 'chart'>): Sources & { /** The chosen chart, as the host names it. */ readonly target: HostRecord | undefined } {
  const { data, state } = useBinding(useMemo(() => connection ? source(plugin, connection, 'helm:repositories') : undefined, [plugin, connection]));
  const repositories = useMemo((): Repositories => {
    const phase = phaseOf(state);
    return phase === 'ready' ? { state: phase, items: (data ?? []).flatMap(({ record: { body } }) => { const fields = members(body), name = textOf(fields?.name); return name ? [{ name, label: textOf(fields?.label) ?? name, address: textOf(fields?.url) ?? '', mark: textOf(fields?.mark) ?? '', registry: fields?.type === 'oci' }] : []; }) } : { state: phase };
  }, [data, state]);
  const place = repositories.state === 'ready' ? repositories.items.find(({ name }) => name === repository) : undefined, changed = place !== undefined && place.mark !== mark;
  const indexed = !changed && repositories.state === 'ready' && repositories.items.some(({ name, registry }) => name === repository && !registry);
  const owner = indexed ? data?.find(({ record: { reference } }) => reference.address.id === repository) : undefined;

  // The host takes a reference only as it gave it, so the chart is looked up among those of its repository.
  const listing = useBinding(useMemo(() => connection && indexed ? source(plugin, connection, 'helm:charts', { dimension: 'repository', match: 'oneOf', values: [repository] }) : undefined, [plugin, connection, indexed, repository]), named);
  const { data: found, state: listed, refresh } = listing;
  const charts = useMemo((): Charts | undefined => {
    if (!indexed) return undefined;
    const phase = phaseOf(listed);
    return phase === 'ready' ? { state: phase, names: (found ?? []).flatMap(({ record: { reference: { address: { id } } } }) => id.startsWith(`${repository}/`) ? [id.slice(repository.length + 1)] : []).sort(), cut: listed.truncated !== undefined } : { state: phase };
  }, [indexed, listed, found, repository]);
  const target = indexed ? found?.find(({ record: { reference } }) => reference.address.id === `${repository}/${chart}`) : undefined;

  const [turn, setTurn] = useState(0);
  const kube = useServerVersion(plugin, connection), here: Readonly<Record<string, string>> = kube ? { kubeVersion: kube } : {}, told = useRead(plugin, target, 'get-versions', here, turn, versionsIn);
  const versions: Versions | undefined = told && (told.refused ? { state: 'failed', reason: told.refused.message } : told.value ? { state: 'ready', ...told.value } : { state: 'reading' });
  // The charts are listed until one of them is chosen.
  const [typed, search] = useState(''), term = useSettled(typed.trim(), 250), picking = indexed && !target && (!chart || charts?.state === 'ready');
  const matching = useRead(plugin, picking ? owner : undefined, 'list-charts', { ...here, ...(term ? { search: term } : {}) }, turn, foundIn);
  const choices: Found | undefined = matching && (matching.refused ? { state: matching.refused.code === 'NOT_FOUND' ? 'none' : 'failed' } : matching.value ?? { state: 'reading' });

  const [fetched, setFetched] = useState<{ readonly of: HostRecord; /** Why it did not work. Undefined while it goes on. */ readonly fault?: string }>();
  const fetchAgain = useCallback(() => {
    if (!owner) return;
    const { route, record: { reference } } = owner;
    setFetched({ of: owner });
    void runAction({ pluginID: plugin, request: { route, reference, action: 'refresh-repository', input: jsonToValue({}) } }).then(async outcome => {
      if (outcome.status !== 'ok') { setFetched({ of: owner, fault: outcome.status === 'error' ? outcome.fields?.['/login'] ?? notFetched[outcome.code] ?? Object.values(outcome.fields ?? {})[0] ?? outcome.message : 'Refresh cancelled' }); return; }
      await refresh().catch(() => undefined);
      setFetched(undefined);
      setTurn(last => last + 1);
    });
  }, [plugin, owner, refresh]);
  const own = owner && fetched?.of === owner ? fetched : undefined;
  // A link can name a repository that was removed since.
  const removed = repositories.state === 'ready' && repository !== '' && !repositories.items.some(({ name }) => name === repository);
  return { repositories, removed, changed, charts, found: choices, search: typed, searchFor: search, target, versions, fetchAgain, fetching: own !== undefined && own.fault === undefined, fault: own?.fault };
}
