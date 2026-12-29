import { LoadingBody, type LinkTarget } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { storageIn, takenBy } from './change';
import { catalogTarget } from './charts/model';
import { ClusterSheet } from './charts/clusters';
import { installTarget, registryOf } from './charts/model';
import { pressChart } from './charts/pressed';
import { addressesOf } from './access';
import type { IsNamespaced, ObjectGlyph, ObjectLogo, ObjectTarget, ObjectTasks, SecretReader } from './contribution';
import { useTypeOver } from './connected';
import { copyParams } from './copying';
import { installIn } from './fleet/links';
import { useNewer, useOwnHolds } from './fleet/ownNewer';
import { useHolding } from './held';
import { copyLater, MAX_NAMESPACE_READS, NoClipboard, namespacesOf as namesIn, useNamespaceScope, usePageGraph, useRecordOpen } from './host';
import { usePlan, type Subject } from './operate';
import { COMPARE_LIVE, gapsOf, LIST_GAPS, liveDiffOf, runOfRelease } from './operations';
import { comparisonOf } from './record';
import { compareOf, COMPARE_PAGE, INSTALL_PAGE, listOf, projection, RECOVERY_PAGE, RELEASE_PAGE, RELEASE_VISUAL, RELEASES_PAGE, releasesNamed, releaseTarget, ROLLBACK_PAGE, RUN_PAGE, UPGRADE_PAGE } from './releases';
import { strangerIn } from './live';
import { isLoginGone, listReading, missingOf, namespacesOf } from './snapshot';
import { useAsked, useRefused, useRows, useRun } from './source';
import { useUsage } from './usage';
import { useLife } from './useLife';
import { copy, keepList, listTarget, useKept, usePageConnection, useRelease, useStored, written } from './useRelease';
import { useUninstall } from './uninstallDialog';
import { Addresses } from './views/access';
import { askedText, pairOf } from './views/compared';
import { homeOf, releaseTabs, valueOf, type Entry, type EntryAddress, type Member, type Neighbour, type Newer, type Params, type ReleaseAct, type ReleaseListAct, type ReleaseListFacts, type ReleaseTab, type Revision } from './views/facts';
import { History } from './views/history';
import { ReleaseList } from './views/list';
import { listParams, markStuck } from './views/listing';
import { lookAt, type Looked } from './views/looked';
import { loggedKind, type LoggedKind } from './views/objects';
import { heardOf, isActive } from './views/operations';
import { Overview } from './views/overview';
import { MissingRelease, ReleaseFrame } from './views/release';
import { Resources } from './views/resources';
import { Topology } from './views/topology';
import { rev } from './views/words';

type PageProps = { readonly context: CustomPageContextV1 };

/** `scope`: what the columns that a person chose are kept under. */
export function useLayout({ columns }: CustomPageContextV1, scope: string = RELEASE_VISUAL) {
  const none = useMemo(() => ({ subscribe: () => () => undefined, snapshot: () => undefined }), []);
  const store = columns ?? none;
  const snapshot = useSyncExternalStore(store.subscribe, () => store.snapshot(scope));
  const waiting = useSyncExternalStore(store.subscribe, () => columns?.waiting() ?? false);
  const unreadable = useSyncExternalStore(store.subscribe, () => columns?.unreadable() ?? false);
  return { waiting, layout: columns && { value: snapshot?.layout, onChange: columns.writer(scope), fixed: snapshot?.writable ? undefined : unreadable ? 'Saved columns could not be read' : 'Loading saved columns' } };
}

/** The review of an upgrade, with the newer chart filled in where one is known. */
const upgradeParams = (release: Readonly<Record<'namespace' | 'name', string>>, to: Newer | undefined) => written({ ...release, ...(to ? { source: registryOf(to), chart: to.name, version: to.version, mark: to.mark, digest: to.digest } : {}) });

export function Releases(props: ReleaseProps) {
  const { context } = props, { ask, dialog } = useUninstall(props);
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage, scope: selection } = context;
  const connected = usePageConnection(context);
  const { id } = connected;
  // The namespaces are the ones that the person chose for the connection: the same in every list of it.
  const scope = useNamespaceScope(selection);
  const chosen = useMemo(() => scope ? namesIn(scope) : [], [scope]);
  // More than the plugin reads one by one are read as all of them, and the rows of the others are left out. Who may not do that gets each of them read after all.
  const many = chosen.length > MAX_NAMESPACE_READS;
  const binding = useMemo(() => listOf(plugin, id, many ? [] : chosen), [plugin, id, chosen, many]);
  const asking = useMemo(() => ({ fields: projection, instead: many ? chosen : undefined }), [chosen, many]);
  const { snapshot: whole, binding: answered, narrow, now, reading, refresh, refreshing, connection, needs } = useRows(plugin, connected, binding, asking);
  const snapshot = useMemo(() => many ? { ...whole, rows: whole.rows.filter(row => chosen.includes(row.namespace)) } : whole, [whole, many, chosen]);
  const lookAgain = useRefused(answered, snapshot.rows);
  const { complete, state } = snapshot, { newerOf } = useNewer(plugin, id, snapshot.rows);
  const rows = useMemo(() => markStuck(snapshot.rows, now).map(row => { // Only of what runs: a failed attempt can have another chart than the one before it.
    const newer = row.status === 'Deployed' ? newerOf(row) : undefined; return newer ? { ...row, newer } : row; }), [snapshot.rows, now, newerOf]);
  useHolding(binding, state.kind === 'ready' ? answered : undefined);
  const { waiting, layout } = useLayout(context);

  useEffect(() => { if (id) keepList(id, written(Object.fromEntries(listParams.map(key => [key, params[key]])))); }, [id, params]);
  const change = (next: Params) => { setParams(written({ ...params, ...next })); };
  // Of a list the host says only that something is missing, so the plugin is asked what.
  const { subject: listed } = useTypeOver(plugin, id, snapshot.partial ? answered?.scope : undefined), { plan: gaps } = usePlan(plugin, listed, LIST_GAPS, listed && nothingMore, gapsOf);
  const facts = useMemo((): ReleaseListFacts => ({
    connection, now, storage: [...new Set(rows.map(row => row.storage ?? 'Secrets'))].sort().reverse().join(' and ') || 'Secrets', state, reading: listReading(snapshot, reading), rows, complete,
    namespaces: namespacesOf(snapshot, { chosen, narrow: chosen.length ? undefined : narrow?.[0], needs, gaps }),
  }), [connection, now, state, reading, rows, complete, snapshot, narrow, chosen, needs, gaps]);
  const act: ReleaseListAct = {
    link: releaseTarget, copy, refresh: reading.state === 'live' && !snapshot.partial ? lookAgain : refresh,
    open(release, tab) {
      const { page, params: name } = releaseTarget(release);
      openPage?.({ page, params: written({ ...name, tab }) });
    },
    upgrade: openPage && (({ namespace, name, newer }) => { if (newer) pressChart(newer); openPage({ page: UPGRADE_PAGE, params: upgradeParams({ namespace, name }, newer) }); }),
    uninstall: openPage && (({ namespace, name }) => { ask({ namespace, name }); }),
    install: openPage && (() => { openPage({ page: INSTALL_PAGE }); }),
    where: conditions => ({ page: RELEASES_PAGE, params: written(conditions) }),
    setParams: change,
  };
  if (waiting) return null;
  return <><ReleaseList facts={facts} act={act} params={params} layout={layout} refreshing={refreshing} />{dialog}</>;
}

const nothing: readonly never[] = [], nothingMore = {};
export type ReleaseProps = PageProps & { readonly objectTarget: ObjectTarget; readonly objectGlyph: ObjectGlyph; readonly objectLogo: ObjectLogo; readonly isNamespaced: IsNamespaced };
/** One press on an object that is not done yet. */
type Pressed = { readonly namespace: string; readonly name: string } & ({ readonly task: 'logs' | 'restart'; readonly kind: LoggedKind } | { readonly task: 'forward'; readonly kind: 'Service'; readonly port: number } | { readonly task: 'paths'; readonly kind: 'Ingress'; readonly entry: Entry['at']; readonly found: (paths: readonly string[]) => void });
export function Release(props: ReleaseProps & { readonly ObjectTask: ObjectTasks; readonly SecretKeys: SecretReader }) {
  const { context, objectTarget, ObjectTask, SecretKeys } = props, { ask: askUninstall, dialog } = useUninstall(props);
  useRecordOpen(context);
  const { waiting, layout } = useLayout(context, `page:${RELEASE_PAGE}`);
  const { plugin, route: { params: given }, setParams, openPage } = context;
  const { namespace = '', name = '' } = given;
  const { id, facts: read, subject, snapshot, needs, reach, reading, followed, refresh, readAgain, refreshing } = useRelease(context, props);
  // Of this release alone: a read of all runs would take the place of the one that its other pages make.
  const { run } = useRun(useMemo(() => runOfRelease(plugin, id, { namespace, name }), [plugin, id, namespace, name]), reach), working = isActive(run);
  // An upgrade starts from what is deployed, whatever a failed attempt after it had.
  const base = read?.head.status === 'Uninstalled' ? undefined : read && (read.deployed ?? read.head), chart = base?.chart, version = base?.version, app = base?.app, revision = base?.number, status = base?.status, firstDeployed = read?.record.firstDeployed, origin = base?.origin;
  const installed = useMemo(() => chart && version && revision && status ? [{ namespace, name, chart, version, app, revision, status, firstDeployed, origin }] : nothing, [namespace, name, chart, version, app, revision, status, firstDeployed, origin?.id, origin?.mark]);
  const { newerOf, sourceOf } = useNewer(plugin, id, installed), newer = useMemo(() => installed[0] && newerOf(installed[0]), [newerOf, installed]);
  const { holdLine } = useOwnHolds(plugin, id, reading.state === 'live' && installed[0]?.status === 'Deployed' ? installed : undefined), held = installed[0] && holdLine(installed[0]);
  const usage = useUsage(plugin, subject, read, !given.tab || given.tab === 'overview');
  const facts = useMemo(() => read && heardOf({ ...read, newer, held, usage }, run), [read, run, newer, held, usage]);
  // A copy begins with the chart that this revision came from. Without that one it takes the source that an upgrade would. Without one the person chooses it, and the page says which chart it was.
  const [copying, setCopying] = useState(false), source = origin && chart && version ? { source: origin.id, mark: origin.mark, name: chart, version } : installed[0] && sourceOf(installed[0]);
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [last, setLast] = useState<Pick<Revision, 'number' | 'status'>>();
  if (facts && (last?.number !== facts.head.number || last.status !== facts.head.status)) setLast({ number: facts.head.number, status: facts.head.status });
  const [kept, setKept] = useState<Looked>(), looked = lookAt(kept, facts, given.on);
  if (looked !== kept) setKept(looked);
  const release = { namespace, name };
  const tab: ReleaseTab = releaseTabs.find(item => item.id === given.tab)?.id ?? 'overview';

  // The history stays at the revision that was the newest when a person opened it. A newer one is offered, and never takes the place of what is read.
  const newest = facts?.head.number, looking = tab === 'history' ? newest : undefined;
  const [first, setFirst] = useState(looking);
  if (looking === undefined ? tab !== 'history' && first !== undefined : first === undefined) setFirst(looking);
  const params = useMemo(() => tab === 'history' && first && !given.to ? { ...given, to: rev(first) } : given, [tab, first, given]);
  const arrived = tab === 'history' && first && newest !== undefined && newest > first ? { number: newest, show() { setFirst(newest); setParams(written({ ...given, to: undefined, from: undefined })); } } : undefined;

  // A question is asked by the page that shows its answer, once, and it is about records that do not change any more.
  // The overview names the places that the newest revision changed.
  const own = facts && tab === 'overview' ? valueOf(facts.head.change) : undefined, stored = own?.objects && valueOf(own.objects), differs = stored && stored.differs + (stored.hooks?.differs ?? 0);
  const pair = facts && tab === 'history' ? pairOf(facts, params, true) : facts && differs ? pairOf(facts, {}, false) : undefined;
  const from = pair?.from?.number, to = pair?.shown.number;
  const compared = useAsked(useMemo(() => subject && from && to ? compareOf(plugin, subject, from, to) : undefined, [plugin, subject, from, to]), `list secrets in ${namespace}`,
    useCallback((answer: unknown) => from && to ? comparisonOf(answer, { namespace, name }, from, to) : undefined, [namespace, name, from, to]));
  const moved = compared.state === 'reading' ? undefined : valueOf(compared);
  const found = useMemo(() => facts && askedText(facts, params, to ? { to, change: moved } : undefined), [facts, params, to, moved]);
  // An upgrade can take the object out of the manifest while its text is open.
  const [open, setOpen] = useState(found);
  if (found?.chosen && (found.chosen.id !== open?.chosen?.id || found.before !== open.before || found.after !== open.after)) setOpen(found);
  const asked = found?.missing && open?.chosen && open.chosen.id === params.object && !params.diff ? open : found;
  const chosen = useKept(asked?.chosen);
  const before = useStored(plugin, subject, release, asked?.before, chosen, true), after = useStored(plugin, subject, release, asked?.after, chosen);

  // The cluster is asked only when a person presses, and again only when one presses again: nothing here follows it.
  const [live, setLive] = useState<{ readonly subject: Subject; readonly input: { readonly revision: number; readonly storage: string }; readonly first?: string | undefined }>(), inspected = live?.input.revision ?? 0;
  const check = usePlan(plugin, live?.subject, COMPARE_LIVE, live?.input, useCallback((answer: Value) => liveDiffOf(answer, inspected), [inspected]));

  const life = useLife(plugin, usePageGraph(context, id), subject, facts, tab === 'history');

  // An object of the release has its own page in the plugin, in the same connection.
  const home = facts ? homeOf(facts.release) : namespace;
  const object = useCallback((member: Member | Neighbour) => targetOf(member, home, objectTarget), [home, objectTarget]);
  const openReleases = () => { openPage?.(listTarget(id)); };
  const [pressed, press] = useState<Pressed>(), [fault, setFault] = useState<string>(), waits = useRef<() => void>(undefined), done = useCallback((why?: string) => { waits.current?.(); press(undefined); setFault(why); }, [press, setFault]);
  useEffect(() => () => { waits.current?.(); }, []);
  // The marks can change between the menu and the press.
  const stranger = useCallback((body: unknown) => strangerIn(body, { namespace, name }), [namespace, name]);
  const ask = (task: 'logs' | 'restart') => ({ ref }: Member) => { const kind = loggedKind(ref); if (kind && !pressed) { setFault(undefined); press({ task, kind, namespace: ref.namespace ?? home, name: ref.name }); } };
  const [copied, setCopied] = useState<Entry>(), [listed, list] = useState<readonly EntryAddress[]>();
  const copyEntry = (entry: Entry) => {
    if (pressed) return;
    const { namespace, name, at, base } = entry;
    setFault(undefined);
    setCopied(undefined);
    let all: readonly EntryAddress[] = [];
    // The clipboard takes the press now, and the address when it is read. Of several a person chooses one, and nothing is copied.
    const address = new Promise<string>((give, drop) => {
      waits.current = () => { drop(new Error('No address')); };
      press({ task: 'paths', kind: 'Ingress', namespace, name, entry: at, found: paths => {
        all = addressesOf(base, paths);
        const [only] = all;
        if (only?.whole && all.length === 1) give(only.address); else list(all);
      } });
    });
    // One that refuses it leaves the list, which has a press of its own.
    void copyLater(address).then(() => { setCopied(entry); }, (error: unknown) => { if (error instanceof NoClipboard) list(all); });
  };
  if (!facts) {
    if (namespace && name && snapshot.state.kind === 'loading') return <LoadingBody label="Release" columns={2} />;
    return <MissingRelease release={namespace ? release : { namespace, name: '' }} state={missingOf(snapshot, needs)} last={last} openReleases={openReleases} retry={refresh} signIn={isLoginGone(snapshot)}
      search={() => { openPage?.(releasesNamed(name)); }} uninstall={takenBy(run, () => { openPage?.({ page: RUN_PAGE, params: release }); })} />;
  }
  // Each tab has parameters of its own. Only the release, the object that a person looks at and the question of the map go with them all.
  const at = (tab: ReleaseTab, more: Params = {}) => written({ ...release, on: given.on, lens: given.lens, tab: tab === 'overview' ? undefined : tab, ...more });
  // To look at something is to look at what is there now, also under the name of one that is gone.
  const change = (next: Params) => { if ('on' in next) setKept(undefined); setParams(written({ ...given, ...next })); };
  // A run that ended is the last thing that happened here only while its revision is the newest.
  const shown = run?.source === 'live' && (run.result === facts.head.number || run.state === 'unknown' || working);
  const act: ReleaseAct = {
    ...(openPage ? {
      rollback: (to, repair) => { openPage({ page: ROLLBACK_PAGE, params: { ...release, to: rev(to), ...(repair ? { repair: '1' } : {}) } }); },
      upgrade: to => { if (to) pressChart(to); openPage({ page: UPGRADE_PAGE, params: upgradeParams(release, to) }); },
      uninstall: () => { askUninstall(release); }, compareWith: id ? () => { openPage({ page: COMPARE_PAGE, params: written({ cluster: id, ...release, pair: release.name }) }); } : undefined,
      copyTo: id && base && context.connections ? () => { if (source) pressChart(source); setCopying(true); } : undefined,
      openRun: shown ? () => { openPage({ page: RUN_PAGE, params: release }); } : undefined,
      recover: facts.pending?.stuck ? () => { openPage({ page: RECOVERY_PAGE, params: release }); } : undefined,
    } : {}),
    ...(id ? { logs: context.panel && ask('logs'), restart: ask('restart'), copyEntry, copied, working: pressed?.task, forward: context.panel?.ports && (at => { if (!pressed) { setFault(undefined); press({ task: 'forward', kind: 'Service', ...at }); } }) } : {}),
    ...(id ? { secret: member => <SecretKeys plugin={plugin} connection={id} namespace={member.ref.namespace ?? home} name={member.ref.name} to={object(member)} stranger={stranger} away={reach !== 'there'} revision={`${facts.head.number} ${facts.head.status}`} /> } : {}),
    copy, openReleases,
    compareLive: subject && facts.deployed ? first => {
      setLive({ subject, first, input: { revision: facts.deployed!.number, storage: storageIn(facts) } });
      if (tab !== 'history') setParams(at('history'), { history: 'push' });
    } : undefined,
    // What is followed comes by itself. The rest is asked for again.
    refresh: reading.state === 'live' && !facts.observedAt && !facts.partRefused ? undefined : () => { if (reading.state !== 'live') refresh?.(); if (facts.observedAt || facts.partRefused || !followed) readAgain(); },
    // Helm does not say which source a chart is from, so its name leads to a search in all of them.
    link: { tab: (tab, more) => ({ page: RELEASE_PAGE, params: at(tab, more) }), object, chart: facts.head.chart ? () => catalogTarget({ here: true }, { q: facts.head.chart }) : undefined },
    openObject(member) { const target = object(member); if (target) openPage?.(target); },
    openTab: (tab, more) => { setParams(at(tab, more), { history: 'push' }); },
    setParams: change,
    openManifest: (object, changed) => { change({ sheet: 'manifest', object, ...(changed ? { diff: '1', from: from ? rev(from) : undefined, to: to ? rev(to) : undefined } : { diff: undefined, at: rev(facts.coverage.revision) }) }); },
  };
  return <>{pressed && id && <ObjectTask plugin={plugin} connection={id} stranger={stranger} scope={facts.connection.label} panel={context.panel} {...pressed} done={done} />}
  <ReleaseFrame facts={facts} act={act} params={params} tab={tab} refreshing={refreshing} fault={fault === undefined ? undefined : { title: fault, dismiss: () => { setFault(undefined); } }} asked={asked} texts={{ before, after }}>
    {tab === 'overview' ? <Overview facts={facts} act={act} params={params} compared={differs ? compared : undefined} /> : tab === 'resources' ? !waiting && <Resources facts={facts} act={act} params={params} looked={looked} layout={layout} />
      : tab === 'topology' ? <Topology facts={facts} act={act} params={params} looked={looked} opened={opened} onOpened={setOpened} /> : <History facts={facts} act={act} params={params} compared={compared} arrived={arrived} live={live && { revision: inspected, diff: check.plan, making: check.making, refused: check.refused, again: () => { check.again(); life?.again(); }, first: live.first }} life={life} />}
    {listed && <Addresses items={listed} copy={copy} onClose={() => { list(undefined); }} />}
  </ReleaseFrame>{dialog}
  {copying && id && context.connections && <ClusterSheet title={`Copy ${name}`} connections={context.connections} close={() => { setCopying(false); }}
    to={cluster => installIn(plugin, cluster, name, written({ ...(source ? installTarget(source).params : {}), ...copyParams({ cluster: id, namespace, name }), ran: [chart, version].filter(Boolean).join(' ') || undefined }))} />}</>;
}
/** The page of an object, unless the cluster said that it is not there. A hook's object is not read, and Helm can have deleted it, so nobody can say that it is. */
function targetOf({ ref, relation, live }: Member | Neighbour, namespace: string, objectTarget: ObjectTarget) {
  return relation === 'hook' || live.state === 'absent' ? undefined : objectTarget({ ...ref, namespace: ref.namespace ?? namespace }) satisfies LinkTarget | undefined;
}
