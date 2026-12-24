import { LoadingBody, type LinkTarget } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import type { ObjectTarget, ObjectVisual } from './contribution';
import { useHolding } from './held';
import { MAX_NAMESPACE_READS, namespacesOf as namesIn, useChosenConnection, useNamespaceScope, useRecordOpen } from './host';
import { momentsOf } from './live';
import { comparisonOf, factsOf, storedTextOf } from './record';
import { compareOf, listOf, liveOf, manifestOf, projection, RELEASE_PAGE, RELEASE_VISUAL, releaseOf, RELEASES_PAGE, releasesNamed, releaseTarget } from './releases';
import { listReading, missingOf, namespacesOf } from './snapshot';
import { newestOf, useAsked, useLive, useNow, useRows, type PageConnection } from './source';
import { askedText, pairOf } from './views/compared';
import { homeOf, releaseTabs, valueOf, type Member, type Params, type ReleaseAct, type ReleaseListAct, type ReleaseListFacts, type ReleaseTab, type Revision, type StoredObject } from './views/facts';
import { History } from './views/history';
import { ReleaseList } from './views/list';
import { listParams } from './views/listing';
import { Overview } from './views/overview';
import { MissingRelease, ReleaseFrame } from './views/release';
import { Resources } from './views/resources';
import { Topology } from './views/topology';
import { rev } from './views/words';

type PageProps = { readonly context: CustomPageContextV1 };

const written = (params: Params): Record<string, string> => Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]));
const copy = (text: string) => navigator.clipboard.writeText(text);
/** The conditions that the list of a connection was left with. They are no part of a release's address: one release is one tab, wherever it was opened from. */
const left = new Map<string, Record<string, string>>();
const conditionsIn = (params: Params) => written(Object.fromEntries(listParams.map(key => [key, params[key]])));

/** The connection that every page of the plugin reads for this route, by the name that all of them say. */
function usePageConnection({ plugin, route }: CustomPageContextV1): PageConnection {
  const { chosen, named, pending } = useChosenConnection(plugin, route.connection, 'none');
  const id = chosen?.id, label = named ?? '';
  return useMemo(() => ({ id, label, pending }), [id, label, pending]);
}

function useLayout({ columns }: CustomPageContextV1) {
  const none = useMemo(() => ({ subscribe: () => () => undefined, snapshot: () => undefined }), []);
  const store = columns ?? none;
  const snapshot = useSyncExternalStore(store.subscribe, () => store.snapshot(RELEASE_VISUAL));
  const waiting = useSyncExternalStore(store.subscribe, () => columns?.waiting() ?? false);
  const unreadable = useSyncExternalStore(store.subscribe, () => columns?.unreadable() ?? false);
  return { waiting, layout: columns && { value: snapshot?.layout, onChange: columns.writer(RELEASE_VISUAL), fixed: snapshot?.writable ? undefined : unreadable ? 'Saved columns could not be read' : 'Loading saved columns' } };
}

export function Releases({ context }: PageProps) {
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
  const { rows, complete, state } = snapshot;
  useHolding(binding, state.kind === 'ready' ? answered : undefined);
  const { waiting, layout } = useLayout(context);

  useEffect(() => { if (id) left.set(id, conditionsIn(params)); }, [id, params]);
  const change = (next: Params) => { setParams(written({ ...params, ...next })); };
  const facts = useMemo((): ReleaseListFacts => ({
    connection, now, storage: [...new Set(rows.map(row => row.storage ?? 'Secrets'))].sort().reverse().join(' and ') || 'Secrets', state, reading: listReading(snapshot, reading), rows, complete,
    namespaces: namespacesOf(snapshot, { chosen, narrow: chosen.length ? undefined : narrow?.[0], needs }),
  }), [connection, now, state, reading, rows, complete, snapshot, narrow, chosen, needs]);
  const act: ReleaseListAct = {
    link: releaseTarget, copy, refresh: reading.state === 'live' ? undefined : refresh,
    open(release, tab) {
      const { page, params: name } = releaseTarget(release);
      openPage?.({ page, params: written({ ...name, tab }) });
    },
    where: conditions => ({ page: RELEASES_PAGE, params: written(conditions) }),
    setParams: change,
  };
  if (waiting) return null;
  return <ReleaseList facts={facts} act={act} params={params} layout={layout} refreshing={refreshing} />;
}

/** The stored text of one object of one revision. Nothing is asked until a person opens it. */
function useStored(plugin: string, record: Parameters<typeof manifestOf>[1] | undefined, release: { readonly namespace: string; readonly name: string }, revision: number | undefined, object: StoredObject | undefined) {
  const { namespace, name } = release;
  const binding = useMemo(() => record && revision && object ? manifestOf(plugin, record, revision, object) : undefined, [plugin, record, revision, object]);
  const read = useCallback((body: unknown) => revision && object ? storedTextOf(body, { namespace, name }, revision, object) : undefined, [namespace, name, revision, object]);
  const answer = useAsked(binding, `list secrets in ${namespace}`, read);
  return binding && answer;
}

type ReleaseProps = PageProps & { readonly objectTarget: ObjectTarget; readonly objectVisual: ObjectVisual };
export function Release({ context, objectTarget, objectVisual }: ReleaseProps) {
  useRecordOpen(context);
  const { plugin, route: { params: given }, setParams, openPage } = context;
  const connected = usePageConnection(context);
  const { id } = connected;
  const { namespace = '', name = '' } = given;
  const wide = useMemo(() => releaseOf(plugin, id, namespace, name), [plugin, id, namespace, name]);
  const { records, binding, snapshot, now: read, reading, refresh, refreshing, connection: connectedTo, needs, reach } = useRows(plugin, connected, wide);
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [last, setLast] = useState<Pick<Revision, 'number' | 'status'>>();
  const [row] = snapshot.rows;
  // The objects are read as the record is, and only for a release that is there.
  const there = row !== undefined;
  const { answer: live, followed, refresh: readAgain, refreshing: readingAgain } = useLive(useMemo(() => there && binding ? liveOf(binding) : undefined, [there, binding]), reach);
  const record = row && records?.[0];
  const body = record?.record.body;
  const connection = useMemo(() => ({ ...connectedTo, objectVisual }), [connectedTo, objectVisual]);
  const answer = valueOf(live);
  const now = useNow(useMemo(() => newestOf([read, ...momentsOf(answer)]), [read, answer]));
  const facts = useMemo(() => row && factsOf(row, body, { connection, now, reading, live, followed }), [row, body, connection, now, reading, live, followed]);
  if (facts && (last?.number !== facts.head.number || last.status !== facts.head.status)) setLast({ number: facts.head.number, status: facts.head.status });
  const release = { namespace, name };
  const tab: ReleaseTab = releaseTabs.find(item => item.id === given.tab)?.id ?? 'overview';

  // The history stays at the revision that was the newest when a person opened it. A newer one is offered, and never takes the place of what is read.
  const newest = facts?.head.number, looking = tab === 'history' ? newest : undefined;
  const [first, setFirst] = useState(looking);
  if (looking === undefined ? tab !== 'history' && first !== undefined : first === undefined) setFirst(looking);
  const params = useMemo(() => tab === 'history' && first && !given.to ? { ...given, to: rev(first) } : given, [tab, first, given]);
  const arrived = tab === 'history' && first && newest !== undefined && newest > first ? { number: newest, show() { setFirst(newest); setParams(written({ ...given, to: undefined, from: undefined })); } } : undefined;

  // A question is asked by the page that shows its answer, once, and it is about records that do not change any more.
  const pair = facts && tab === 'history' ? pairOf(facts, params, true) : undefined;
  const from = pair?.from?.number, to = pair?.shown.number;
  // Every delivery of the record is another object. The question stays the same one.
  const [subject, setSubject] = useState(record);
  if (record && subject?.key !== record.key) setSubject(record);
  const compared = useAsked(useMemo(() => subject && from && to ? compareOf(plugin, subject, from, to) : undefined, [plugin, subject, from, to]), `list secrets in ${namespace}`,
    useCallback((answer: unknown) => from && to ? comparisonOf(answer, { namespace, name }, from, to) : undefined, [namespace, name, from, to]));
  const moved = compared.state === 'reading' ? undefined : valueOf(compared);
  const found = useMemo(() => facts && askedText(facts, params, to ? { to, change: moved } : undefined), [facts, params, to, moved]);
  // An upgrade can take the object out of the manifest while its text is open.
  const [open, setOpen] = useState(found);
  if (found?.chosen && (found.chosen.id !== open?.chosen?.id || found.before !== open.before || found.after !== open.after)) setOpen(found);
  const asked = found?.missing && open?.chosen && open.chosen.id === params.object && !params.diff ? open : found;
  const chosen = useKept(asked?.chosen);
  const before = useStored(plugin, subject, release, asked?.before, chosen), after = useStored(plugin, subject, release, asked?.after, chosen);

  // An object of the release has its own page in the plugin, in the same connection.
  const home = facts ? homeOf(facts.release) : namespace;
  const object = useCallback((member: Member) => targetOf(member, home, objectTarget), [home, objectTarget]);
  const openReleases = () => { openPage?.({ page: RELEASES_PAGE, params: left.get(id ?? '') }); };
  if (!facts) {
    if (namespace && name && snapshot.state.kind === 'loading') return <LoadingBody label="Release" columns={2} />;
    return <MissingRelease release={namespace ? release : { namespace, name: '' }} state={missingOf(snapshot, needs)} last={last} openReleases={openReleases} retry={refresh}
      search={() => { openPage?.(releasesNamed(name)); }} />;
  }
  // Each tab has parameters of its own. Only the release goes with them all.
  const at = (tab: ReleaseTab, more: Params = {}) => written({ ...release, tab: tab === 'overview' ? undefined : tab, ...more });
  const change = (next: Params) => { setParams(written({ ...given, ...next })); };
  const act: ReleaseAct = {
    copy, openReleases,
    // What is followed comes by itself. The rest is asked for again.
    refresh: reading.state === 'live' && followed ? undefined : () => { if (reading.state !== 'live') refresh?.(); if (!followed) readAgain(); },
    link: { tab: (tab, more) => ({ page: RELEASE_PAGE, params: at(tab, more) }), object },
    openObject(member) { const target = object(member); if (target) openPage?.(target); },
    openTab: (tab, more) => { setParams(at(tab, more), { history: 'push' }); },
    setParams: change,
    openManifest: (object, changed) => { change({ sheet: 'manifest', object, ...(changed ? { diff: '1', from: from ? rev(from) : undefined, to: to ? rev(to) : undefined } : { diff: undefined, at: rev(facts.coverage.revision) }) }); },
  };
  return <ReleaseFrame facts={facts} act={act} params={params} tab={tab} refreshing={refreshing || readingAgain} asked={asked} texts={{ before, after }}>
    {tab === 'overview' ? <Overview facts={facts} act={act} params={params} /> : tab === 'resources' ? <Resources facts={facts} act={act} params={params} />
      : tab === 'topology' ? <Topology facts={facts} act={act} params={params} opened={opened} onOpened={setOpened} /> : <History facts={facts} act={act} params={params} compared={compared} arrived={arrived} />}
  </ReleaseFrame>;
}
/** The page of an object, unless the cluster said that it is not there. A hook names no API group, so nobody can say which kind it is. */
function targetOf({ ref, relation, live }: Member, namespace: string, objectTarget: ObjectTarget) {
  return relation === 'hook' || live.state === 'absent' ? undefined : objectTarget({ ...ref, namespace: ref.namespace ?? namespace }) satisfies LinkTarget | undefined;
}
/** The same object of a manifest for as long as its name is the same, however often the facts are made again. */
function useKept(object: StoredObject | undefined): StoredObject | undefined {
  const [kept, setKept] = useState(object);
  if (kept?.id === object?.id) return kept;
  setKept(object);
  return object;
}
