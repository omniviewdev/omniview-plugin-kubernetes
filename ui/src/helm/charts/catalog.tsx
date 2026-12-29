import { Button, Chip, CollectionFooter, createMatcher, DataTable, EmptyState, Field, Highlight, IdentityCell, KeyHint, LoadingBody, MissingValue, Notice, PageHeader, RichSelect, SearchField, SegmentedControl, Select, Stack, Status, Text, TextInput, WorkspaceToolbar, type DataTableColumn, type Matcher } from '@omniviewdev/kit';
import { useEffect, useMemo, useRef, useState } from 'react';

import { ChartMark } from '../look';
import { type Grasp } from '../grasp';
import { originOf } from '../views/choice';
import type { Params } from '../views/facts';
import { Age } from '../views/parts';
import { age, amount, plural } from '../views/words';

import type { Catalog } from './ask';
import { Cards, Heading, Known, PickBox, type Picks } from './cards';
import styles from './charts.module.css';
import type { Compared } from './compared';
import { allowChart, type Hub } from './hub';
import { chartTarget, HUB, HUB_NAME, isFault, isHub, isRegistry, sourceLabel, stateWords, type CatalogChart, type CatalogSource, type ChartRef, type SourceState, type Where } from './model';
import { pickKey, pickWords } from './picks';
import { Marks, Repository } from './parts';
import { EVERYTHING, hubSorts, shelfIn, shelves, shows, sorts, type Show, type Sort } from './shows';

type ViewProps = Picks & {
  /** Opens the comparison of the chosen charts. */
  readonly compare: () => void;
  readonly catalog: Catalog; readonly hub: Hub; /** The part of Artifact Hub that is browsed. */ readonly shelf: ReturnType<typeof shelfIn>; readonly view: 'cards' | 'list'; readonly show: Show; readonly sort: Sort; readonly text: string; readonly source: string; readonly now: string;
  readonly change: (next: Params) => void; readonly showMore: () => void; readonly open: (ref: ChartRef) => void;
  /** The one that the marks of installed charts are of. */
  readonly compared: Compared;
  /** All sources, or one of them. */
  readonly openSources: (source?: string) => void; readonly openReleases: () => void;
};

/** The way of the arrow keys from the search into the results and through them. A row or a card has one link, which is where the focus stands. */
function moveInResults(root: HTMLElement, event: KeyboardEvent) {
  const { key, target } = event;
  // Space on a chart takes it into the comparison, as a press on its box does.
  if (key === ' ' && target instanceof HTMLAnchorElement && target.closest('[data-results]')) { const box = target.closest('article, tr, [role="row"]')?.querySelector<HTMLInputElement>('input[type="checkbox"]'); if (box) { event.preventDefault(); box.click(); } return; }
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(key) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !(target instanceof HTMLElement)) return;
  const links = [...root.querySelectorAll<HTMLElement>('[data-results] a[href], [data-results] [data-entry] button')], search = root.querySelector<HTMLInputElement>('input[type="search"]');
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

const columnsOf = (matcher: Matcher | undefined, now: string, where: Where, picks: Picks): readonly DataTableColumn<CatalogChart>[] => [
  { id: 'pick', header: 'Compare', fit: 'fixed', width: 34, hideHeader: true, required: true, cell: chart => !chart.library && <PickBox chart={chart} {...picks} /> },
  { id: 'name', header: 'Chart', fit: 'id', lead: 28, required: true, text: ({ name }) => name, cell: chart => <IdentityCell name={chart.name} to={chartTarget({ source: chart.source, mark: chart.mark, name: chart.name, ...where })} lead={<ChartMark name={chart.name} chart={chart} />} /> },
  { id: 'about', header: 'Description', fit: 'flex', text: ({ about }) => about ?? '', cell: chart => <span className={styles.about}>
    <Marks chart={chart} />
    <span className={styles.clip}>{chart.about ? <Highlight text={chart.about} matcher={matcher} /> : <MissingValue name="No description" />}</span></span> },
  { id: 'source', header: 'Source', fit: 'fixed', width: 320, text: ({ label, hub }) => hub ? hub.repository : label, cell: ({ label, host, hub }) => hub ? <Repository hub={hub} /> : originOf(label, host) },
  { id: 'version', header: 'Version', fit: 'fixed', width: 88, cell: ({ version }) => version || <MissingValue name="Only a pre-release" /> },
  { id: 'app', header: 'App version', fit: 'fixed', width: 96, cell: ({ app }) => app ?? <MissingValue name="No app version" /> },
  { id: 'updated', header: 'Updated', fit: 'fixed', width: 88, cell: ({ created }) => created ? <Age at={created} now={now} /> : <MissingValue name="No date" /> },
];

/** The seconds until a time, while somebody looks. */
function useLeft(until: number | undefined): number {
  const [now, setNow] = useState(() => Date.now()), left = until === undefined ? 0 : Math.max(0, Math.ceil((until - now) / 1000)), waits = left > 0;
  useEffect(() => {
    if (!waits) return;
    const timer = window.setInterval(() => { setNow(Date.now()); }, 1000);
    return () => { window.clearInterval(timer); };
  }, [waits]);
  return left;
}
const hubWords = { paused: 'Artifact Hub paused', unreachable: 'Artifact Hub not reachable', unreadable: 'Artifact Hub not readable', removed: 'Artifact Hub removed', stopped: 'Search stopped' } as const;
function Again({ until, retry }: { readonly until: number | undefined; readonly retry: () => void }) {
  const left = useLeft(until);
  return <Button size="compact" icon="refresh" disabledReason={left > 0 ? hubWords.paused : undefined} onClick={retry}>{left > 90 ? `Retry in ${Math.ceil(left / 60)} min` : left > 0 ? `Retry in ${left} s` : 'Retry'}</Button>;
}
/** How Artifact Hub answers, where its charts would stand. The other sources go on. */
function HubState({ hub: { state, until, stop }, retry }: { readonly hub: Hub; readonly retry: () => void }) {
  if (state === 'asking') return <Stack direction="row" align="center" gap={8}><Status role="progress">Asking Artifact Hub</Status><Button size="compact" icon="square" onClick={stop}>Stop</Button></Stack>;
  if (state === 'none' || state === 'unsent' || state === 'ready') return null;
  return <Stack direction="row" align="center" gap={12}><span role="status"><Status role="attention">{hubWords[state]}</Status></span>
    <Again key={until} until={until} retry={retry} /></Stack>;
}

/** A registry does not say which charts it has. One that a person knows can be opened. */
function OpenByName({ source, label, chart, open }: { readonly source: string; readonly label: string; /** The one that the source is. */ readonly chart?: string | undefined; readonly open: ViewProps['open'] }) {
  const [typed, type] = useState(chart ?? ''), name = typed.trim(), wrong = name !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const go = () => { if (name && !wrong) open({ source, name }); };
  return <Stack gap={12}>
    <Field label={`Chart in ${label}`} layout="stacked" message={wrong ? { kind: 'error', text: 'Letters, digits, -, _ and .' } : undefined}><TextInput width="normal" mono value={typed} invalid={wrong} onValueChange={type} onCommit={go} /></Field>
    <Stack direction="row"><Button variant="primary" onClick={go} disabledReason={name && !wrong ? undefined : 'Enter a chart'}>Open chart</Button></Stack>
  </Stack>;
}

const wordsOf = (state: SourceState) => state === 'ready' ? 'Ready' : stateWords[state];
const described = ({ state, matched, fetched }: CatalogSource, now: string) => state === 'ready' ? [amount(matched), fetched && `${age(fetched, now)} old`].filter(Boolean).join(' · ') : stateWords[state];

/** The value of the Category choice on the catalog of all sources, which is no category of Artifact Hub. */
const NONE = 'none';
const categoryOptions = [{ value: NONE, label: 'All categories' }, { value: EVERYTHING, label: 'All Artifact Hub' }, ...shelves.map(({ id, label }) => ({ value: id, label }))];

export function CatalogView({ catalog: { charts: own, page, searching, refused, again }, hub, shelf: asked, view, show, sort, text, source, now, compared, compared: { where }, picks, toggle, compare, change, showMore, open, openSources, openReleases }: ViewProps) {
  const root = useRef<HTMLDivElement>(null), categories = useRef<HTMLDivElement>(null), sources = page?.sources ?? [], chosen = sources.find(({ id }) => id === source), faults = sources.filter(({ state }) => isFault(state)), coming = sources.filter(({ state }) => state === 'reading');
  const term = text.trim(), matcher = useMemo(() => { const made = createMatcher(term); return term && !('error' in made) ? made : undefined; }, [term]);
  const columns = useMemo(() => columnsOf(matcher, now, where, { picks, toggle }), [matcher, now, where, picks, toggle]);
  // What the numbers and the empty texts may say: of the charts, and of what is installed.
  const readOf = (of: readonly CatalogSource[]): Grasp => refused || of.some(({ state }) => isFault(state)) ? 'partly' : of.some(({ state }) => state === 'reading') ? 'reading' : 'known', here = readOf(chosen ? [chosen] : sources);
  const uncounted = compared.id !== undefined && page?.installs !== 'known' && (show === 'installed' || show === 'updates');
  const unheld = page?.installs === 'unknown' ? 'Releases not read' : undefined, filtered = term !== '' || show !== 'all' || source !== '';
  useEffect(() => {
    const place = root.current;
    if (!place) return;
    const move = (event: KeyboardEvent) => { moveInResults(place, event); };
    place.addEventListener('keydown', move);
    return () => { place.removeEventListener('keydown', move); };
  }, []);
  const clear = () => { change({ q: undefined, show: undefined, source: undefined, hub: undefined, cat: undefined }); };
  // Artifact Hub beside the sources of this computer: one chart in both is that of the source.
  const listed = page?.hub === true && show === 'all' && (source === '' || source === HUB), shelf = listed ? asked : undefined, only = source === HUB || shelf !== undefined, mine = useMemo(() => only ? [] : own, [only, own]);
  const found = listed ? hub.rows : undefined, others = useMemo(() => { const known = new Set(mine.map(({ key }) => key)); const all = found?.charts.filter(({ key }) => !known.has(key)) ?? []; return [...all.filter(({ deprecated }) => !deprecated), ...all.filter(({ deprecated }) => deprecated)]; }, [mine, found]);
  const charts = useMemo(() => others.length ? [...mine, ...others] : mine, [mine, others]), known = page?.known ?? [];
  const send = () => { if (!term) return; hub.send({ ...shelf?.question, query: term.slice(0, 100) }); change({ hub: term }); };
  // A category is a part of Artifact Hub, so what narrows to the sources of this computer goes with the choice.
  const browse = (id: string, ask = true) => { const next = shelfIn(id); if (next) { if (ask) hub.send(next.question); change({ cat: id, q: undefined, hub: undefined, sort: undefined, show: undefined, source: source === HUB ? source : undefined }); } };
  // To choose what a picker already shows changes nothing: in a category, Source shows Artifact Hub, and choosing that must not leave it.
  // A letter on the closed picker chooses at once, and a key typed on the way is no request to send a question: only a choice from the open list sends one.
  const chooseCategory = (id: string) => { if (id === (shelf?.id ?? NONE)) return; if (id === NONE) clear(); else browse(id, categories.current?.querySelector('[aria-expanded="true"]') !== null); };
  const retry = () => { if (shelf && !term) hub.send(shelf.question); else send(); }, unsent = listed && term !== '' && (hub.state === 'none' || hub.state === 'unsent');
  // Words can be the name of a private chart. So Enter sends them only where every source answered to them, none has a match, and the entry stands there as the chosen one.
  const chooses = unsent && !searching && !refused && !faults.length && !coming.length && sources.every(({ state, matched: here }) => state === 'ready' && here === 0);
  const enter = () => { const first = charts[0], failed = hub.state in hubWords && listed && !found; if (chooses || (failed && !first && (!shelf || term))) send(); else if (first && !searching && (mine.length > 0 || !hub.asking)) { if (isHub(first.source)) allowChart(first.source, first.name); open({ source: first.source, name: first.name }); } };
  const entry = <span data-entry className={styles.by}><Button variant={chooses ? 'primary' : undefined} icon="globe" onClick={send}>Search Artifact Hub</Button>{chooses && <KeyHint keys="Enter" />}</span>;
  const empty = !page ? refused ? <Notice tone="warning" live="status" title={refused.message.replace(/\.$/, '')} actions={<Button size="compact" icon="refresh" onClick={again}>Retry</Button>} /> : undefined
    : unsent ? <Stack gap={12} align="center"><EmptyState icon={only ? 'globe' : 'search-x'} title={shelf?.label ?? (only ? HUB_NAME : here === 'known' ? 'No matching charts' : 'Incomplete answer')} />{entry}</Stack>
    : shelf && hub.state === 'unsent' ? <EmptyState icon="globe" title={shelf.label} action={{ label: 'Browse Artifact Hub', onSelect: () => { browse(shelf.id); } }} />
    : shelf && !found ? <HubState hub={hub} retry={retry} />
    : source === HUB && !term ? <EmptyState icon="globe" title={HUB_NAME} action={{ label: 'Browse Artifact Hub', onSelect: () => { browse(EVERYTHING); } }} />
    : listed && term && !found && hub.state !== 'none' ? <HubState hub={hub} retry={retry} />
    : isRegistry(source) ? <OpenByName key={`${source} ${chosen?.chart ?? ''}`} source={source} label={chosen?.label ?? sourceLabel(source)} chart={chosen?.chart} open={open} />
    : unheld && (show === 'installed' || show === 'updates') ? <EmptyState icon="circle-help" title={unheld} action={{ label: 'Open releases', onSelect: openReleases }} />
    : chosen && isFault(chosen.state) ? <EmptyState icon="triangle-alert" title={wordsOf(chosen.state)} action={{ label: 'Open source', onSelect: () => { openSources(chosen.id); } }} />
    : here !== 'known' ? <EmptyState icon="circle-help" title={faults.length === sources.length ? 'Sources not read' : 'Incomplete answer'} action={{ label: 'Open sources', onSelect: () => { openSources(); } }} />
    : uncounted ? <EmptyState icon="circle-help" title="Incomplete answer" action={{ label: 'Open releases', onSelect: openReleases }} />
    : filtered ? <EmptyState icon="search-x" title={show === 'updates' && !term && !source ? 'No updates' : 'No matching charts'} action={{ label: 'Clear filters', onSelect: clear }} />
    : <EmptyState icon="archive" title={sources.length ? 'No charts' : 'No chart sources'} action={{ label: sources.length ? 'Open sources' : 'Add a source', onSelect: () => { openSources(); } }} />;
  const beside = found ? found.total - (found.charts.length - others.length) : 0, matched = (only ? 0 : page?.matched ?? 0) + beside, more = mine.length < (only ? 0 : page?.matched ?? 0) ? showMore : found?.next ? hub.more : undefined;
  // To follow the link of a chart is the press that lets its page ask for it.
  const pressed = (target: EventTarget) => {
    const name = target instanceof Element ? target.closest('a')?.textContent : undefined;
    if (name) for (const { source: of, name: own } of [...others, ...known]) if (own === name && isHub(of)) allowChart(of, own);
  };
  // Under a search the footer counts what matches, so the number of all that was searched stands beside it: of the chosen source, or of every source of this computer.
  const searched = term && !only && here === 'known' ? chosen ? `${plural(chosen.charts, 'chart')} in ${chosen.label}` : page && `${plural(page.total, 'chart')} in your sources` : undefined;
  const installed = !page || compared.id === undefined ? undefined : page.installs === 'partial' ? 'Installed: partial' : page.installs === 'unknown' ? 'Installed: not read' : undefined;
  const said = [searched, installed].filter(Boolean).join(' · ');
  const status = shelf || (listed && term && !unsent) ? <HubState hub={hub} retry={retry} /> : null;
  return <div ref={root} className={styles.page}>
    <PageHeader title={shelf ? shelf.label : 'Chart catalog'} tile={{ icon: shelf ? 'globe' : 'archive', tone: 'blue' }} path={shelf ? [{ label: 'Chart catalog', onSelect: clear }, { label: shelf.label }] : undefined}
      facts={[...(where.here && compared.name ? [{ text: compared.name, identity: compared.identity }] : []), ...(shelf ? [{ text: HUB_NAME, icon: 'globe' as const }] : page ? [{ text: plural(sources.length, 'source') }] : [])]}
      commands={{ secondary: [{ id: 'sources', label: 'Sources', icon: 'database', onSelect: () => { openSources(); } }], utility: { id: 'refresh', label: 'Read again', busy: searching || hub.asking, onSelect: () => { again(); hub.renew(); } } }} />
    {faults.length + coming.length > 0 && <div className={styles.faults}>{coming.slice(0, 3).map(({ id, label }) => <Status key={id} role="progress">{`Reading ${label}`}</Status>)}{coming.length > 3 && <Text tone="muted">{`+${coming.length - 3} more`}</Text>}
      {faults.slice(0, 3).map(({ id, label, state }) => <span key={id} className={styles.chips}><Chip size="small" tone="muted" icon="database">{label}</Chip><Status role="attention">{wordsOf(state)}</Status></span>)}
      {faults.length > 3 && <Text tone="muted">{`+${faults.length - 3} more`}</Text>}</div>}
    <WorkspaceToolbar label="Search and filter charts" end={<Stack direction="row" gap={8}>
      <Select label="Sort charts" value={shelf ? sort === 'updated' ? sort : 'stars' : sort} options={Object.entries(shelf ? hubSorts : sorts).map(([value, label]) => ({ value, label }))} onValueChange={next => { change({ sort: next === 'match' || next === 'stars' ? undefined : next }); }} />
      <SegmentedControl<'cards' | 'list'> label="Layout" value={view} onValueChange={next => { change({ view: next === 'cards' ? undefined : next }); }} options={[{ value: 'cards', icon: 'layout-grid', tip: 'Cards' }, { value: 'list', icon: 'layout-list', tip: 'List' }]} />
    </Stack>}>
      <div className={styles.search}><SearchField label="Search charts" placeholder="Search charts" value={text} onValueChange={q => { change({ q: q || undefined, hub: undefined }); }} onSubmit={enter} /></div>
      <div className={styles.pick}><RichSelect label="Source" value={shelf ? HUB : source || 'all'} onValueChange={next => { if (next !== (shelf ? HUB : source || 'all')) change({ source: next === 'all' ? undefined : next, cat: undefined }); }}
        options={[{ value: 'all', label: 'All sources', description: page && amount(sources.reduce((sum, { matched: found }) => sum + found, 0)) }, ...sources.map(item => ({ value: item.id, label: item.label, description: described(item, now) })), ...(page?.hub ? [{ value: HUB, label: HUB_NAME }] : []), ...(source && page && !chosen && !(source === HUB && page.hub) ? [{ value: source, label: sourceLabel(source), description: 'Not configured' }] : [])]} /></div>
      <div className={styles.pick}><RichSelect label="Show" value={show} onValueChange={next => { change({ show: next === 'all' ? undefined : next }); }}
        options={Object.entries(shows).map(([value, label]) => ({ value, label, disabledReason: value !== 'all' && shelf ? 'Not for a category' : value === 'installed' || value === 'updates' ? unheld : undefined }))} /></div>
      {page?.hub === true && <div ref={categories} className={styles.pick}><RichSelect label="Category" value={shelf?.id ?? NONE} onValueChange={chooseCategory} options={categoryOptions} /></div>}
      {!where.here && compared.choices.length > 0 && <div className={styles.pick}><RichSelect label="Installed in" value={compared.id ?? ''} onValueChange={cluster => { change({ cluster: cluster || undefined }); }}
        options={[...(compared.id === undefined ? [{ value: '', label: 'Choose cluster' }] : []), ...compared.choices.map(({ id, name, identity }) => ({ value: id, label: name, identity }))]} /></div>}
    </WorkspaceToolbar>
    {listed && (!term || shelf !== undefined) && found && status}
    {refused && page && <Notice tone="warning" live="status" title={refused.message.replace(/\.$/, '')} actions={<Button size="compact" icon="refresh" onClick={again}>Retry</Button>} />}
    <div className={styles.results} data-results aria-busy={searching} role="presentation" onClickCapture={({ target }) => { pressed(target); }} onAuxClickCapture={({ target }) => { pressed(target); }}>
      {(!page && !refused) || (!charts.length && hub.state === 'asking' && listed) ? <LoadingBody label="Charts" columns={3} />
        : !charts.length && (chosen ? chosen.state === 'reading' : coming.length > 0) ? <LoadingBody label="Charts" columns={3} />
        : !charts.length ? searching && !only ? null : <div className={known.length && listed && !term && !shelf ? styles.cards : styles.message}>{empty}{known.length > 0 && listed && !term && !shelf && <Known charts={known} where={where} />}</div>
        : view === 'cards' ? <div className={styles.cards} data-short={(listed && !shelf && term !== '' && !found) || undefined}>
          {mine.length > 0 && <>{listed && <Heading count={amount(page?.matched ?? 0)}>My sources</Heading>}<Cards label={listed ? 'My sources' : 'Charts'} charts={mine} now={now} where={where} picks={picks} toggle={toggle} /></>}
          {others.length > 0 && <>{!shelf && <Heading count={amount(beside)}>Artifact Hub</Heading>}<Cards label="Artifact Hub" charts={others} now={now} where={where} picks={picks} toggle={toggle} /></>}
          {listed && !filtered && !shelf && mine.length === (page?.matched ?? 0) && known.length > 0 && <Known charts={known} where={where} />}
        </div>
        : <div className={styles.table}><DataTable label="Charts" rows={charts} columns={columns} getRowKey={({ key }) => key} rowGlyph={20} rowsAreImmutable onRowActivate={({ source: of, mark, name }) => { if (isHub(of)) allowChart(of, name); open({ source: of, name, ...(isHub(of) || !others.length ? {} : { mark }) }); }} /></div>}
      {listed && !shelf && term !== '' && charts.length > 0 && (unsent || hub.state !== 'ready') && <div className={styles.hub}><Heading>Artifact Hub</Heading>{unsent ? entry : status}</div>}
      {charts.length > 0 && <div className={styles.footer}><Stack direction="row" align="center" gap={12}>
        <CollectionFooter shown={charts.length} total={only || here === 'known' ? { kind: 'exact', value: matched } : { kind: 'unknown', loaded: matched }} noun="chart" plural="charts" status={said ? { text: said } : undefined} />
        {more && <Button size="compact" variant="ghost" busy={searching || hub.asking} onClick={more}>Show more</Button>}
      </Stack></div>}
    </div>
    {picks.length > 0 && <div className={styles.picked} role="group" aria-label="Chosen charts">{picks.map(pick => <Chip key={pickKey(pick)} onRemove={() => { toggle(pick); }}>{pickWords(pick)}</Chip>)}<Button size="compact" variant="primary" icon="git-compare" disabledReason={picks.length < 2 ? 'Choose two' : undefined} onClick={compare}>Compare</Button>
      <Button size="compact" variant="ghost" onClick={() => { change({ pick: undefined }); }}>Clear</Button></div>}
  </div>;
}
