import { Badge, Button, Checkbox, Chip, ColumnChooser, Icon, IdentityCell, InspectorPanel, KeyValue, Link, ListRows, MissingValue, Notice, PageHeader, ResourceGlyph, Stack, Status, Text, useMenu, type DataTableColumn, type DataViewState, type ListRow } from '@omniviewdev/kit';
import { useCallback, useMemo, useRef, useState } from 'react';

import { CHARTS_PAGE, chartTarget } from '../charts/model';
import { Pressing } from '../charts/pressed';
import { CHART_VISUAL } from '../look';
import { UPDATES_PAGE } from '../releases';
import { comparedSources } from '../sources/facts';
import { attentionFacts, Collection, type Facet } from '../views/collection';
import type { Params } from '../views/facts';
import { noUpgradeNow } from '../views/standing';
import { ClusterName } from '../views/parts';
import styles from '../views/views.module.css';
import { age, amount, plural } from '../views/words';
import { countWord, emptyState, graspOf } from '../grasp';

import type { Choices } from './choices';
import type { Fleet } from './clusters';
import { holdRefusal, type Holds } from './holds';
import { releaseIn, reviewIn } from './links';
import { countOf, groupLines, isByHand, isNewer, refOf, updateRows, type Offer, type Source, type UpdateGroup, type UpdateLine, type UpdateRow, type Verdict } from './newer';
import { HoldNotice, emptyOf, graspOfFleet, factsOf, isWhole, useClusters } from './parts';
import { clusterCell, clusterText, pressLink, releaseVisual, tile, type Columns } from './releases';
import type { FleetRow } from './rows';
import type { Comparison } from './sources';

type UpdatesProps = { readonly plugin: string; readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly comparison: Comparison; readonly choices: Choices; readonly holds: Holds; readonly params: Params; readonly setParams: (next: Params) => void; readonly layout: Columns };

/** The review of a release. There is none before it is known which source it is from. */
function reviewOf(plugin: string, row: UpdateRow) {
  const chart = row.verdict !== 'Held' && !row.since && !noUpgradeNow(row) && row.from && isNewer(row.from) && row.chart ? refOf(row.chart, row.from) : undefined;
  return chart && { chart, version: chart.version, to: reviewIn(plugin, row.cluster, row, chart) };
}
const unclear = ({ verdict }: UpdateRow) => verdict === 'Several sources' || verdict === 'Source?';
const roles: Partial<Record<Verdict, 'attention' | 'info'>> = { Major: 'attention', Minor: 'info', Patch: 'info', 'Several sources': 'attention', 'Source?': 'attention' };
const Step = ({ word }: { readonly word: Verdict }) => { const role = roles[word]; return role ? <Status role={role}>{word}</Status> : <Text tone="muted">{word}</Text>; };
const sourcesOf = ({ from, offers }: UpdateRow) => (from ? [from] : offers).map(({ label }) => label).join(', ');
/** The chart in the source that a release is from, else a search for its name in all of them. It says what the cluster of the release has of it, while that one is connected. */
const chartPageOf = (line: UpdateLine, more: Params = {}) => {
  const { chart, from } = line, cluster = (line.group?.rows ?? [line]).find(({ since }) => !since)?.cluster;
  return chart ? from ? chartTarget({ source: from.source, mark: from.mark, name: chart, version: from.newest }, { ...more, cluster }) : { page: CHARTS_PAGE, params: { q: chart, ...(cluster ? { cluster } : {}) } } : undefined;
};
/** What changes from the installed version to the newest one. */
const Versions = ({ line }: { readonly line: UpdateLine }) => {
  const { version, from, chart } = line;
  if (!version || !from || !isNewer(from) || line.verdict === 'Held') return version;
  const text = `${version} → ${from.newest ?? ''}`, to = from.has ? chartPageOf(line, { tab: 'versions', from: version }) : undefined;
  return to ? <Link to={to} label={`Compare ${chart ?? 'chart'} ${version} with ${from.newest ?? ''}`}>{text}</Link> : text;
};
const sizeOf = ({ rows, clusters }: UpdateGroup) => `${plural(rows.length, 'release')} · ${plural(clusters, 'cluster')}`;

type Acts = { readonly choose: (rows: readonly UpdateRow[]) => void; readonly toggle: (key: string) => void; readonly tick: (rows: readonly UpdateRow[], on: boolean) => void };
/** `open`: a group is unfolded. Only its releases have a namespace. */
function columnsOf(plugin: string, now: string, fetched: ReadonlyMap<string, string | undefined>, ticked: ReadonlySet<string>, open: boolean, { choose, toggle, tick }: Acts): readonly DataTableColumn<UpdateLine>[] {
  const pick = (line: UpdateLine) => {
    const own = (line.group?.rows ?? [line]).filter(row => reviewOf(plugin, row)), on = own.filter(row => ticked.has(row.key)).length;
    return own.length > 0 && <span className={styles.box}><Checkbox label={line.group ? `Select ${plural(own.length, 'release')} of ${line.chart ?? 'Unknown'}` : `Select ${line.name} in ${line.clusterLabel}`} checked={on === 0 ? false : on === own.length || 'mixed'} onCheckedChange={() => { tick(own, on < own.length); }} /></span>;
  };
  // Nothing is sorted by a press: the charts have an order of their own.
  return [
    { id: 'pick', header: 'Select', fit: 'fixed', width: 34, hideHeader: true, required: true, cell: pick },
    { id: 'name', header: 'Chart', fit: 'id', lead: 40, text: line => line.group ? line.chart ?? 'Unknown' : `${' '.repeat(5)}${line.name}`, cell: line => line.group
      ? <span className={styles.folded}><button type="button" className={styles.fold} aria-expanded={line.group.open} onClick={() => { toggle(line.key); }}><Icon name={line.group.open ? 'chevron-down' : 'chevron-right'} /><ResourceGlyph visual={line.visual} type={CHART_VISUAL} fallback="archive" size={20} tone="blue" decorative /><span>{line.chart ?? 'Unknown'}</span></button>{line.deprecated && <Badge icon="triangle-alert" tone="warning" label="Deprecated" />}</span>
      : <span className={styles.unfolded}><IdentityCell name={line.name} to={releaseIn(plugin, line.cluster, line)} lead={<ResourceGlyph {...releaseVisual} visual={line.visual} size={20} tone="blue" />} /></span> },
    { id: 'change', header: 'Version', fit: 'fixed', width: 112, cell: line => !line.version ? <MissingValue name="No version" reason={line.unread} /> : line.group ? <Versions line={line} /> : line.version },
    { id: 'cluster', header: 'Releases', fit: 'fixed', width: 166, required: true, text: line => line.group ? sizeOf(line.group) : clusterText(line, now), cell: line => line.group ? sizeOf(line.group) : clusterCell(line, now) },
    { id: 'step', header: 'Step', fit: 'fixed', width: 124, required: true, cell: line => line.group && <Step word={line.verdict} /> },
    { id: 'source', header: 'Source', fit: 'flex', text: sourcesOf, cell: line => !line.group ? null : line.offers.length ? sourcesOf(line) : <MissingValue name="No source" /> },
    ...(open ? [{ id: 'namespace', header: 'Namespace', fit: 'flex', text: line => line.group ? '' : line.namespace, cell: line => line.group ? null : line.namespace } satisfies DataTableColumn<UpdateLine>] : []),
    { id: 'age', header: 'Index age', fit: 'fixed', width: 96, defaultHidden: true, cell: line => { const at = line.from && fetched.get(line.from.source); return !line.group ? null : at ? age(at, now) : <MissingValue name={line.offers.length ? 'Source not known' : 'No index'} />; } },
    { id: 'review', header: 'Review', fit: 'fixed', width: 132, hideHeader: true, required: true, cell: line => {
      if (unclear(line)) return <Button size="row" onClick={() => { choose(line.group?.rows ?? [line]); }}>Choose source</Button>;
      const review = line.group ? undefined : reviewOf(plugin, line);
      return review && <Pressing charts={[review.chart]}><Link to={review.to} label={`Review upgrade of ${line.name} in ${line.clusterLabel} to ${review.version}`}>Review upgrade…</Link></Pressing>;
    } },
  ];
}

const facets: readonly Facet<UpdateRow>[] = [
  { id: 'step', label: 'Step', read: row => row.verdict },
  { id: 'cluster', label: 'Cluster', read: row => row.clusterLabel },
  { id: 'chart', label: 'Chart', read: row => row.unread ? 'Unknown' : row.chart },
  { id: 'source', label: 'Source', read: row => row.from ? row.from.label : (row.offers.length ? 'Not known' : undefined) },
  { id: 'deprecated', label: 'Deprecated', read: row => row.deprecated ? 'Yes' : 'No' },
  { id: 'namespace', label: 'Namespace', read: row => row.namespace },
];
const pinned = ['step', 'cluster', 'chart', 'source'];
const keyOf = (row: UpdateLine) => row.key, searched = (row: UpdateRow) => row.search;

/** What each source has under the name of a chart. The person says which one these releases are from, and that is kept for each of them. */
function OffersPanel({ plugin, rows, now, sources, fetched, choices, close }: { readonly plugin: string; readonly rows: readonly [UpdateRow, ...UpdateRow[]]; readonly now: string; readonly sources: readonly Source[]; readonly fetched: ReadonlyMap<string, string | undefined>; readonly choices: Choices; readonly close: () => void }) {
  const [first] = rows, [fault, setFault] = useState<string>(), one = rows.length === 1, review = one ? reviewOf(plugin, first) : undefined, chart = chartPageOf(first);
  const use = (source: Source | undefined) => { setFault(undefined); void choices.choose(rows, source).then(setFault); };
  const line = (offer: Offer): ListRow => {
    const at = fetched.get(offer.source), taken = rows.every(row => row.from === offer || (row.chosen && row.from?.source === offer.source));
    return {
      id: offer.source, title: [offer.label, offer.newest].filter(Boolean).join(' · '), meta: taken ? <Chip tone="info">{first.chosen ? 'Chosen' : 'Source'}</Chip> : undefined,
      detail: [offer.step, offer.deprecated && 'Deprecated', `${offer.has ? 'Has' : 'Does not have'} ${first.version ?? ''}`, at && `${age(at, now)} ago`].filter(Boolean).join(' · '),
      aside: taken ? undefined : <Button size="row" onClick={() => { use(sources.find(({ id }) => id === offer.source)); }}>{`Use ${offer.label}`}</Button>,
    };
  };
  return <InspectorPanel title={one ? first.name : first.chart ?? 'Unknown'} visual={{ visual: first.visual, ...(one ? releaseVisual : { type: CHART_VISUAL, fallback: 'archive' }) }} meta={one ? first.namespace : plural(rows.length, 'release')} onClose={close}>
    {/* The panel's own list takes text only, and the cluster has its tile. */}
    <KeyValue rows={[...(one ? [{ label: 'Cluster', value: <ClusterName identity={first.tile} whole>{first.clusterLabel}</ClusterName> }] : []), { label: 'Chart', value: first.chart }, { label: 'Installed', value: first.version }, { label: 'App version', value: first.app }]} />
    <Stack gap={12}>
      {fault !== undefined && <Notice tone="error" live="status" title={fault} />}
      <ListRows label="Sources" rows={first.offers.map(line)} />
      <Stack direction="row" align="center" gap={8}>
        {rows.some(row => isByHand(choices.chosenFor(row))) && <Button size="compact" icon="undo" onClick={() => { use(undefined); }}>Forget choice</Button>}
        {review && <Pressing charts={[review.chart]}><Link to={review.to}>Review upgrade…</Link></Pressing>}
        {chart && <Link to={chart}>Open chart</Link>}
      </Stack>
    </Stack>
  </InspectorPanel>;
}

/** As many pages as one press opens. */
const TABS = 8;
/** The reviews that a person ticked. Each is a review of its own: nothing upgrades them together. */
function ReviewsPanel({ plugin, rows, close }: { readonly plugin: string; readonly rows: readonly UpdateRow[]; readonly close: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  // As a middle press of each link: the host opens a tab behind this one.
  const openAll = () => { for (const link of list.current?.querySelectorAll('a') ?? []) link.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })); };
  return <InspectorPanel title="Reviews" icon="arrow-up" meta={plural(rows.length, 'release')} onClose={close}
    primary={{ label: `Open ${rows.length} in tabs`, onSelect: openAll, disabledReason: rows.length > TABS ? `${TABS} at most` : undefined }}>
    <div ref={list}><Pressing charts={rows.flatMap(row => reviewOf(plugin, row)?.chart ?? [])}><ListRows label="Reviews" rows={rows.flatMap((row): readonly ListRow[] => { const review = reviewOf(plugin, row); return review ? [{ id: row.key, icon: <ResourceGlyph {...releaseVisual} visual={row.visual} size={20} tone="blue" />, title: <Stack direction="row" gap={8}><span>{row.name}</span><ClusterName identity={row.tile}>{row.clusterLabel}</ClusterName></Stack>, detail: `${row.version ?? ''} → ${review.version}`, to: review.to }] : []; })} /></Pressing></div>
  </InspectorPanel>;
}

/** The releases with a newer chart in the sources of this machine, as their indexes on this machine say. */
export function Updates({ plugin, fleet, rows: all, comparison, choices, holds, params, setParams, layout }: UpdatesProps) {
  const { now } = fleet, { sources, state, fetchAll, fetching, fault } = comparison, control = useClusters(fleet), { chosenFor } = choices;
  const [panel, setPanel] = useState<{ readonly offers: ReadonlySet<string> } | 'reviews'>(), [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set()), [turned, turn] = useState<ReadonlySet<string>>(() => new Set());
  const [notHeld, setNotHeld] = useState<string>();
  const { rows, checking, current } = useMemo(() => updateRows(all, sources, chosenFor, holds.holdOf), [all, sources, chosenFor, holds.holdOf]);
  const fetched = useMemo(() => new Map(sources.map(source => [source.id, source.fetched])), [sources]);
  // Who searches wants the releases that were found, so a group is open until it is folded: apart from what was unfolded in the whole list.
  const unfolded = (params.q ?? '').trim() !== '', list = unfolded ? 'found' : 'all';
  const toggle = useCallback((key: string) => { const own = `${list} ${key}`; turn(last => { const next = new Set(last); if (!next.delete(own)) next.add(own); return next; }); }, [list]);
  const isOpen = unfolded || [...turned].some(key => key.startsWith('all '));
  const columns = useMemo(() => columnsOf(plugin, now, fetched, ticked, isOpen, {
    choose: chosen => { setPanel({ offers: new Set(chosen.map(keyOf)) }); }, toggle,
    tick: (own, on) => { setTicked(last => { const next = new Set(last); for (const { key } of own) if (on) next.add(key); else next.delete(key); return next; }); },
  }), [plugin, now, fetched, ticked, isOpen, toggle]);
  const arrange = (found: readonly UpdateLine[]) => groupLines(found, key => turned.has(`${list} ${key}`) !== unfolded);
  // What went away or is up to date now is no longer ticked.
  const chosen = useMemo(() => ticked.size ? rows.filter(row => ticked.has(row.key) && reviewOf(plugin, row)) : none, [rows, ticked, plugin]);
  const [first, ...others] = panel && panel !== 'reviews' ? rows.filter(row => panel.offers.has(row.key)) : [], close = () => { setPanel(undefined); };
  const menu = useMenu(key => {
    const row = rows.find(item => item.key === key), own = row ? [row] : arrange(rows).find(item => item.key === key)?.group?.rows;
    if (!own) return null;
    const held = own.every(({ verdict }) => verdict === 'Held');
    return [...(own[0].offers.length ? [{ kind: 'action', id: 'source', icon: 'database', label: 'Choose source…', onSelect: () => { setPanel({ offers: new Set(own.map(keyOf)) }); } } as const] : []),
      ...(own[0].version ? [{ kind: 'action', id: 'hold', icon: 'pin', label: held ? 'Release hold' : 'Hold', disabledReason: held ? undefined : own.map(holdRefusal).find(why => why !== undefined), onSelect: () => { void holds.hold(own, !held).then(setNotHeld); } } as const] : [])];
  });
  const base = emptyOf(fleet, control, 'No Helm releases');
  const usable = sources.filter(source => source.state === 'ready'), silent = sources.filter(source => source.state === 'none' || source.state === 'failed').length;
  const empty: DataViewState = !all.length || !control.connected ? base : state === 'reading' || checking ? { kind: 'loading' } : state === 'failed' ? { kind: 'empty', title: 'Sources not read' }
    : !sources.length ? { kind: 'empty', title: 'No chart sources' } : !usable.length ? { kind: 'empty', title: 'No index', action: fetchAll && { label: 'Refresh indexes', onSelect: fetchAll } } : emptyState(graspOfFleet(fleet), silent ? { kind: 'empty', title: 'Incomplete answer' } : { kind: 'empty', title: 'Up to date' }, { label: 'Clusters', onSelect: control.show });
  // A source without an index can have a newer one, and a cluster that did not answer can have a release.
  const grasp = graspOf([graspOfFleet(fleet), silent ? 'partly' : 'known', checking ? 'reading' : 'known']);
  const looked = state === 'ready' && usable.length > 0, oldest = usable.map(source => source.fetched).filter(at => at !== undefined).sort()[0];
  const found = looked ? grasp : state === 'reading' || checking ? 'reading' : 'unread';
  const link = (conditions: Record<string, string>) => ({ page: UPDATES_PAGE, params: conditions });
  const newer = (['Major', 'Minor', 'Patch'] as const).map(word => ({ word, count: countOf(rows, row => row.verdict === word) })), updates = newer.reduce((sum, item) => sum + item.count, 0);
  const counted = (word: Verdict, label: string) => ({ count: countOf(rows, row => row.verdict === word), label, to: link({ step: word }) });
  return <div className={styles.page}>
    <PageHeader title="Chart updates" tile={{ ...tile, icon: 'arrow-up' }} facts={[...factsOf(fleet), ...(oldest ? [{ text: `Index ${age(oldest, now)} old`, icon: 'clock' as const }] : []),
      ...(sources.length ? [{ text: silent ? `${silent} of ${plural(sources.length, 'source')} without index` : plural(sources.length, 'source'), ...(silent ? { icon: 'triangle-alert' as const } : {}), to: comparedSources }] : []),
      ...attentionFacts(looked ? [
      ...newer.map(({ word, count }) => ({ count, label: word.toLowerCase(), to: link({ step: word }) })), counted('Several sources', 'several sources'), counted('Source?', 'source?'),
      { count: countOf(rows, row => row.deprecated), label: 'deprecated', to: link({ deprecated: 'Yes' }) }, counted('Held', 'held'), counted('Not found', 'not found'), counted('Unknown', 'unknown'),
      ] : [])]}
      commands={{ secondary: control.commands, utility: fetchAll && { id: 'refresh', label: 'Refresh indexes', onSelect: fetchAll, busy: fetching } }} />
    {fault !== undefined && <Notice tone="warning" live="status" title={fault} />}
    <HoldNotice holds={holds} refused={notHeld} />
    <Collection<UpdateLine> label="Chart updates" noun="release" plural="releases" lines={{ noun: 'group', plural: 'groups', count: found => arrange(found).filter(line => line.group).length }} searchLabel="Search releases by name, cluster, namespace or chart" params={params} setParams={setParams}
      rows={looked ? rows : none} arrange={arrange} facets={facets} pinned={pinned} text={searched} yields={['namespace', 'age', 'source']} empty={empty} complete={isWhole(fleet) && !checking}
      grasp={found}
      status={[found === 'known' || (looked && updates > 0) ? countWord(grasp, updates, 'update') : found === 'reading' ? 'Updates loading…' : 'Updates not known', looked && current > 0 && !checking && `${amount(current)} up to date`, checking && 'Checking'].filter(Boolean).join(' · ')}
      panel={first ? { label: 'Sources of a chart', close, content: <OffersPanel key={first.key} plugin={plugin} rows={[first, ...others]} now={now} sources={sources} fetched={fetched} choices={choices} close={close} /> }
        : panel === 'reviews' && chosen.length ? { label: 'Reviews', close, content: <ReviewsPanel plugin={plugin} rows={chosen} close={close} /> } : undefined}
      table={{ columns, getRowKey: keyOf, rowGlyph: 20, layout: layout?.value, onLayoutChange: layout && !layout.fixed ? layout.onChange : undefined, onRowActivate: (line, event) => { if (line.group) toggle(line.key); else pressLink(line, event); }, rowMenu: menu, rowsAreImmutable: true }}
      end={<Stack direction="row" align="center" gap={8}>
        {chosen.length > 0 && <Button size="compact" icon="arrow-up" onClick={() => { setPanel('reviews'); }}>{`Open ${plural(chosen.length, 'review')}…`}</Button>}
        {layout && <ColumnChooser label="Columns" columns={columns} layout={layout.value} onLayoutChange={layout.onChange} disabledReason={layout.fixed} />}
      </Stack>} />
    {control.sheet}
  </div>;
}
const none: readonly UpdateRow[] = [];
