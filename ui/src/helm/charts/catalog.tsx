import { Button, CardGrid, Chip, CollectionFooter, createMatcher, DataTable, EmptyState, Field, Highlight, IdentityCell, LoadingBody, MissingValue, Notice, PageHeader, ResourceCard, RichSelect, SearchField, SegmentedControl, Select, Stack, Status, Text, TextInput, WorkspaceToolbar, type DataTableColumn, type Matcher } from '@omniviewdev/kit';
import { useEffect, useMemo, useRef, useState } from 'react';

import { ChartMark } from '../look';
import type { Params } from '../views/facts';
import { Age } from '../views/parts';
import { age, amount, plural } from '../views/words';

import type { Catalog } from './ask';
import styles from './charts.module.css';
import type { Compared } from './compared';
import { chartTarget, isFault, isRegistry, sourceLabel, stateWords, type CatalogChart, type CatalogSource, type ChartRef, type SourceState } from './model';
import { ChartChips, InstalledMark } from './parts';
import { shows, sorts, type Show, type Sort } from './shows';

type ViewProps = {
  readonly catalog: Catalog; readonly view: 'cards' | 'list'; readonly show: Show; readonly sort: Sort; readonly text: string; readonly source: string; readonly now: string;
  readonly change: (next: Params) => void; readonly showMore: () => void; readonly open: (ref: ChartRef) => void;
  /** The cluster that the address names. */
  readonly cluster: string | undefined;
  /** The one that the marks of installed charts are of. */
  readonly compared: Compared;
  /** All sources, or one of them. */
  readonly openSources: (source?: string) => void; readonly openReleases: () => void;
};

/** The way of the arrow keys from the search into the results and through them. A row or a card has one link, which is where the focus stands. */
function moveInResults(root: HTMLElement, event: KeyboardEvent) {
  const { key, target } = event;
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(key) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !(target instanceof HTMLElement)) return;
  const links = [...root.querySelectorAll<HTMLElement>('[data-results] a[href]')], search = root.querySelector<HTMLInputElement>('input[type="search"]');
  const go = (to: HTMLElement | null | undefined) => { if (to) { event.preventDefault(); to.focus(); to.scrollIntoView({ block: 'nearest' }); } };
  if (target === search) { if (key === 'ArrowDown') go(links[0]); return; }
  const at = links.indexOf(target);
  if (at < 0) return;
  // Cards stand in as many columns as there is room for.
  const top = links[at].getBoundingClientRect().top, row = links.findIndex(link => Math.abs(link.getBoundingClientRect().top - top) < 2);
  const after = links.findIndex((link, index) => index > at && link.getBoundingClientRect().top - top >= 2), columns = Math.max(1, (after < 0 ? links.length : after) - Math.max(row, 0));
  if (key === 'ArrowRight') go(links[at + 1]);
  else if (key === 'ArrowLeft') go(links[at - 1]);
  else if (key === 'ArrowDown') go(links[Math.min(at + columns, links.length - 1)]);
  else go(at - columns < 0 ? search : links[at - columns]);
}

const columnsOf = (matcher: Matcher | undefined, now: string, cluster: string | undefined): readonly DataTableColumn<CatalogChart>[] => [
  { id: 'name', header: 'Chart', fit: 'id', lead: 28, required: true, text: ({ name }) => name, cell: chart => <IdentityCell name={chart.name} to={chartTarget({ source: chart.source, mark: chart.mark, name: chart.name, cluster })} lead={<ChartMark name={chart.name} chart={chart} />} /> },
  { id: 'about', header: 'Description', fit: 'flex', text: ({ about }) => about ?? '', cell: ({ about, library, deprecated, installed, update }) => <span className={styles.about}>
    <ChartChips library={library} deprecated={deprecated}><InstalledMark installed={installed} update={update} /></ChartChips>
    <span className={styles.clip}>{about ? <Highlight text={about} matcher={matcher} /> : <MissingValue name="No description" />}</span></span> },
  { id: 'source', header: 'Source', fit: 'fixed', width: 160, text: ({ label }) => label, cell: ({ label }) => label },
  { id: 'version', header: 'Version', fit: 'fixed', width: 88, cell: ({ version }) => version },
  { id: 'app', header: 'App version', fit: 'fixed', width: 96, cell: ({ app }) => app ?? <MissingValue name="No app version" /> },
  { id: 'updated', header: 'Updated', fit: 'fixed', width: 88, cell: ({ created }) => created ? <Age at={created} now={now} /> : <MissingValue name="No date" /> },
];

function Cards({ charts, now, cluster }: { readonly charts: readonly CatalogChart[]; readonly now: string; readonly cluster: string | undefined }) {
  return <CardGrid label="Charts" items={charts} getKey={({ key }) => key} renderCard={chart => <ResourceCard title={chart.name} to={chartTarget({ source: chart.source, mark: chart.mark, name: chart.name, cluster })} lead={<ChartMark name={chart.name} chart={chart} size={24} />}
    status={<Text tone="muted" variant="caption">{chart.version}</Text>} meta={chart.about ?? 'No description'}
    actions={<span className={styles.foot}><span className={styles.clip}>{[chart.label, chart.created && age(chart.created, now)].filter(Boolean).join(' · ')}</span>
      <ChartChips library={chart.library} deprecated={chart.deprecated}><InstalledMark installed={chart.installed} update={chart.update} /></ChartChips></span>} />} />;
}

/** A registry does not say which charts it has. One that a person knows can be opened. */
function OpenByName({ source, label, open }: { readonly source: string; readonly label: string; readonly open: ViewProps['open'] }) {
  const [typed, type] = useState(''), name = typed.trim(), wrong = name !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const go = () => { if (name && !wrong) open({ source, name }); };
  return <Stack gap={12}>
    <Field label={`Chart in ${label}`} layout="stacked" message={wrong ? { kind: 'error', text: 'Letters, digits, -, _ and .' } : undefined}><TextInput width="normal" mono value={typed} invalid={wrong} onValueChange={type} onCommit={go} /></Field>
    <Stack direction="row"><Button variant="primary" onClick={go} disabledReason={name && !wrong ? undefined : 'Enter a chart'}>Open chart</Button></Stack>
  </Stack>;
}

const wordsOf = (state: SourceState) => state === 'ready' ? 'Ready' : stateWords[state];
const described = ({ state, matched, fetched }: CatalogSource, now: string) => state === 'ready' ? [amount(matched), fetched && `${age(fetched, now)} old`].filter(Boolean).join(' · ') : stateWords[state];

export function CatalogView({ catalog: { charts, page, searching, refused, again }, view, show, sort, text, source, cluster, now, compared, change, showMore, open, openSources, openReleases }: ViewProps) {
  const root = useRef<HTMLDivElement>(null), sources = page?.sources ?? [], chosen = sources.find(({ id }) => id === source), faults = sources.filter(({ state }) => isFault(state)), coming = sources.filter(({ state }) => state === 'reading');
  const term = text.trim(), matcher = useMemo(() => { const made = createMatcher(term); return term && !('error' in made) ? made : undefined; }, [term]);
  const columns = useMemo(() => columnsOf(matcher, now, cluster), [matcher, now, cluster]);
  const unheld = page?.installs === 'unknown' ? 'Releases not read' : undefined, matched = page?.matched ?? 0, filtered = term !== '' || show !== 'all' || source !== '';
  useEffect(() => {
    const place = root.current;
    if (!place) return;
    const move = (event: KeyboardEvent) => { moveInResults(place, event); };
    place.addEventListener('keydown', move);
    return () => { place.removeEventListener('keydown', move); };
  }, []);
  const clear = () => { change({ q: undefined, show: undefined, source: undefined }); };
  const empty = !page ? refused ? <Notice tone="warning" live="status" title={refused.message.replace(/\.$/, '')} actions={<Button size="compact" icon="refresh" onClick={again}>Retry</Button>} /> : undefined
    : isRegistry(source) ? <OpenByName key={source} source={source} label={chosen?.label ?? sourceLabel(source)} open={open} />
    : unheld && (show === 'installed' || show === 'updates') ? <EmptyState icon="circle-help" title={unheld} action={{ label: 'Open releases', onSelect: openReleases }} />
    : chosen && isFault(chosen.state) ? <EmptyState icon="triangle-alert" title={wordsOf(chosen.state)} action={{ label: 'Open source', onSelect: () => { openSources(chosen.id); } }} />
    : filtered ? <EmptyState icon="search-x" title={show === 'updates' && !term && !source ? 'No updates' : 'No matching charts'} action={{ label: 'Clear filters', onSelect: clear }} />
    : <EmptyState icon="archive" title={sources.length ? 'No charts' : 'No chart sources'} action={{ label: sources.length ? 'Open sources' : 'Add a source', onSelect: () => { openSources(); } }} />;
  return <div ref={root} className={styles.page}>
    <PageHeader title="Chart catalog" tile={{ icon: 'archive', tone: 'blue' }}
      facts={page ? [{ text: plural(page.total, 'chart') }, { text: plural(sources.length, 'source') }] : undefined}
      commands={{ secondary: [{ id: 'sources', label: 'Sources', icon: 'database', onSelect: () => { openSources(); } }], utility: { id: 'refresh', label: 'Read again', busy: searching, onSelect: again } }} />
    {faults.length + coming.length > 0 && <div className={styles.faults}>{coming.slice(0, 3).map(({ id, label }) => <Status key={id} role="progress">{`Reading ${label}`}</Status>)}{coming.length > 3 && <Text tone="muted">{`+${coming.length - 3} more`}</Text>}
      {faults.slice(0, 3).map(({ id, label, state }) => <span key={id} className={styles.chips}><Chip size="small" tone="muted" icon="database">{label}</Chip><Status role="attention">{wordsOf(state)}</Status></span>)}
      {faults.length > 3 && <Text tone="muted">{`+${faults.length - 3} more`}</Text>}</div>}
    <WorkspaceToolbar label="Search and filter charts" end={<Stack direction="row" gap={8}>
      <Select label="Sort charts" value={sort} options={Object.entries(sorts).map(([value, label]) => ({ value, label }))} onValueChange={next => { change({ sort: next === 'match' ? undefined : next }); }} />
      <SegmentedControl<'cards' | 'list'> label="Layout" value={view} onValueChange={next => { change({ view: next === 'cards' ? undefined : next }); }} options={[{ value: 'cards', icon: 'layout-grid', tip: 'Cards' }, { value: 'list', icon: 'layout-list', tip: 'List' }]} />
    </Stack>}>
      <div className={styles.search}><SearchField label="Search charts" placeholder="Search charts" value={text} onValueChange={q => { change({ q: q || undefined }); }} onSubmit={() => { if (charts[0] && !searching) open({ source: charts[0].source, name: charts[0].name }); }} /></div>
      <div className={styles.pick}><RichSelect label="Source" value={source || 'all'} onValueChange={next => { change({ source: next === 'all' ? undefined : next }); }}
        options={[{ value: 'all', label: 'All sources', description: page && amount(sources.reduce((sum, { matched: found }) => sum + found, 0)) }, ...sources.map(item => ({ value: item.id, label: item.label, description: described(item, now) })), ...(source && page && !chosen ? [{ value: source, label: sourceLabel(source), description: 'Not configured' }] : [])]} /></div>
      <div className={styles.pick}><RichSelect label="Show" value={show} onValueChange={next => { change({ show: next === 'all' ? undefined : next }); }}
        options={Object.entries(shows).map(([value, label]) => ({ value, label, disabledReason: value === 'installed' || value === 'updates' ? unheld : undefined }))} /></div>
      {compared.choices.length > 0 && <div className={styles.pick}><RichSelect label="Installed in" value={compared.id ?? ''} onValueChange={cluster => { change({ cluster: cluster || undefined }); }}
        options={[...(compared.id === undefined ? [{ value: '', label: 'Choose cluster' }] : []), ...compared.choices.map(({ id, name }) => ({ value: id, label: name }))]} /></div>}
    </WorkspaceToolbar>
    {refused && page && <Notice tone="warning" live="status" title={refused.message.replace(/\.$/, '')} actions={<Button size="compact" icon="refresh" onClick={again}>Retry</Button>} />}
    <div className={styles.results} data-results aria-busy={searching}>
      {!page && !refused ? <LoadingBody label="Charts" columns={3} />
        : !charts.length && (chosen ? chosen.state === 'reading' : coming.length > 0) ? <LoadingBody label="Charts" columns={3} />
        : !charts.length ? searching ? null : <div className={styles.message}>{empty}</div>
        : view === 'cards' ? <div className={styles.cards}><Cards charts={charts} now={now} cluster={cluster} /></div>
        : <div className={styles.table}><DataTable label="Charts" rows={charts} columns={columns} getRowKey={({ key }) => key} rowGlyph={20} rowsAreImmutable onRowActivate={({ source: of, name }) => { open({ source: of, name }); }} /></div>}
      {charts.length > 0 && <Stack direction="row" align="center" gap={12}>
        <CollectionFooter shown={charts.length} total={{ kind: 'exact', value: matched }} noun="chart" plural="charts" status={page?.installs === 'partial' ? { text: 'Installed: partial' } : undefined} />
        {charts.length < matched && <Button size="compact" variant="ghost" busy={searching} onClick={showMore}>Show more</Button>}
      </Stack>}
    </div>
  </div>;
}
