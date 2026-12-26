import { Button, Chip, EmptyState, IconButton, Link, PageHeader, Status, Text, tip, ViewFrame } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState, type ReactNode } from 'react';

import { useChoices } from '../fleet/choices';
import { installIn } from '../fleet/links';
import { pairsOf } from '../fleet/newer';
import { useOffers } from '../fleet/sources';
import { ChartMark, lookOf } from '../look';
import { useNow } from '../source';
import { written } from '../useRelease';
import { signatureWords } from '../views/operations';
import { Age, Unknown } from '../views/parts';

import { useMayAsk } from './allowed';
import { useCharts } from './ask';
import { useBeside, type Beside } from './beside';
import { Cells, Stand } from './changes';
import styles from './charts.module.css';
import { ClusterSheet } from './clusters';
import { useCompared } from './compared';
import { Data, Reaches, Requests } from './gets';
import { allowChart } from './hub';
import { useInstalled, withInstalled } from './installs';
import { byName, catalogTarget, chartTarget, installTarget, markOf, isHub, sourceLabel, type InstalledRelease, type Outline, type Where } from './model';
import { homesFor, releaseRow } from './origin';
import type { Fact } from './outlines';
import { Fault, Repository } from './parts';
import { pressChart } from './pressed';
import { MOST, pickKey, picksIn, picksText, pickWords, readKey, type Picked } from './picks';

// Different charts beside each other. What a person chooses by, and what warns, always has a row. The rest has one where it differs. Nothing says which chart is better.

type Column = Beside & { readonly pick: Picked; readonly allowed: boolean | undefined; /** The releases that are known to be of this chart, and whether there can be more. */ readonly installed?: { readonly releases: readonly InstalledRelease[]; readonly unsure: boolean } | undefined; /** The images that no other column has. */ readonly own?: number | undefined };
/** `text`: what a column says, to compare. Undefined: nobody knows it, so it is never the same. `loud`: this has a row also when every column says it. */
type Row = { readonly loud?: boolean | ((column: Column) => boolean); readonly label: string; readonly ready: (column: Column) => boolean; readonly text: (column: Column) => string | undefined; readonly draw: (column: Column) => ReactNode };
const read = ({ contents }: Column) => contents !== undefined, made = ({ outline }: Column) => outline !== undefined, rendered = ({ outline }: Column) => outline?.state === 'ready';
const from = (label: string, ready: Row['ready'], text: Row['text'], none: string): Row => ({ label, ready, text, draw: column => text(column) ?? <Text tone="muted">{none}</Text> });
const whoseOf = ({ pick, versions }: Column) => versions?.hub?.publisher ?? versions?.label ?? sourceLabel(pick.source);
const definitionsIn = ({ kinds }: Outline) => kinds.find(({ kind }) => kind === 'CustomResourceDefinition')?.count ?? 0;
const publishedOf = ({ versions, version }: Column) => versions?.items.find(item => item.version === version)?.created;
const fact = (label: Fact, draw: (outline: Outline) => ReactNode): Row => ({
  label, ready: rendered, loud: true, draw: ({ outline }) => outline?.state === 'ready' && draw(outline),
  text: () => undefined,
});
const rowsFor = (now: string, where: Where, again: (pick: Picked) => void): readonly Row[] => [
  from('Version', ({ version }) => version !== undefined, ({ version }) => version, 'Unknown'),
  from('App', read, ({ contents }) => contents?.app, 'Not stated'),
  { label: 'Published', ready: ({ versions, version }) => versions?.items.some(item => item.version === version) === true, text: publishedOf, draw: column => { const at = publishedOf(column); return at ? <Age at={at} now={now} /> : <Text tone="muted">Not stated</Text>; } },
  { label: 'Installed', loud: true, ready: ({ versions }) => versions !== undefined, text: ({ installed }) => installed && !installed.unsure ? installed.releases.map(({ namespace, name, version }) => `${namespace}/${name} ${version}`).join(' ') : undefined, draw: ({ installed: { releases, unsure } = { releases: [], unsure: true }, versions }) => {
    const why = versions?.installs === 'known' ? 'Nobody can say whether a release is of this chart' : 'Releases not read';
    return <Cells>{releases.length > 0 && <Status role="healthy">{releases.slice(0, 2).map(({ name }) => name).join(', ')}</Status>}{releases.length > 2 && <Text tone="muted">{`+${releases.length - 2}`}</Text>}{unsure ? <Unknown word why={why} /> : !releases.length && <Text tone="muted">No</Text>}</Cells>;
  } },
  { label: 'Objects', ready: made, loud: ({ outline }) => outline?.looks === true, text: ({ outline }) => outline?.state === 'ready' ? `${outline.objects} ${definitionsIn(outline)}` : undefined, draw: ({ outline, pick }) => outline && (outline.state === 'ready'
    ? <Cells>{outline.objects}{definitionsIn(outline) > 0 && <Text tone="muted">{`${definitionsIn(outline)} CRDs`}</Text>}{outline.looks && <Text tone="muted">Asks the cluster</Text>}</Cells> : <Stand outline={outline} again={() => { again(pick); }} />) },
  fact('Data', ({ data }) => <Data data={data} />), fact('Requests', ({ requests }) => <Requests requests={requests} />), fact('Reach', outline => <Reaches outline={outline} />), 
  { label: 'Images', ready: rendered, text: ({ outline }) => outline?.state === 'ready' ? JSON.stringify([...outline.images].sort()) : undefined, draw: ({ outline, own = 0 }) => outline?.state === 'ready' && <span {...tip(outline.images.join(', '))}><Cells>{outline.images.length}{own > 0 && <Text tone="muted">{`${own} only here`}</Text>}</Cells></span> },
  { label: 'Kubernetes', ready: read, loud: ({ contents }) => contents?.fits === 'no', text: ({ contents }) => contents?.kube ?? 'Any', draw: ({ contents }) => contents?.fits === 'no' ? <Status role="error">{contents.kube ?? 'Does not fit'}</Status> : contents?.kube ?? <Text tone="muted">Any</Text> },
  { label: 'Licence', ready: read, text: ({ contents }) => contents?.licence, draw: ({ contents, pick, version }) => contents?.licence ?? (contents?.licenceFile
    ? <Link to={chartTarget({ ...pick, version, ...where }, { tab: 'templates', file: contents.licenceFile })}>{contents.licenceFile}</Link> : <Text tone="muted">Not stated</Text>) },
  { label: 'Signature', ready: read, text: ({ contents }) => contents && contents.provenance !== 'notChecked' ? contents.provenance : undefined, draw: ({ contents }) => contents && <Text tone="muted">{signatureWords[contents.provenance]}</Text> },
];
/** The rows that differ, and the labels of the others. While a column is still read, nothing is called the same. */
function sorted(rows: readonly Row[], columns: readonly Column[]) {
  const same: string[] = [], shown = rows.filter(({ label, ready, text, loud = false }) => {
    if (!columns.some(ready)) return false;
    // Without a cluster nobody can say it of any of them.
    if (label === 'Installed' && columns.every(({ versions }) => !versions || versions.installs === 'unknown')) return false;
    const [first, ...others] = columns, alike = others.length > 0 && columns.every(ready) && !(typeof loud === 'boolean' ? loud : columns.some(loud)) && text(first) !== undefined && others.every(other => text(other) === text(first));
    if (alike) same.push(label);
    return !alike;
  });
  return { shown, same };
}

export function ChartComparison({ context }: { readonly context: CustomPageContextV1 }) {
  const { plugin, route: { params }, connections, setParams, openPage } = context, compared = useCompared(context), { where } = compared, charts = useCharts(plugin, compared), now = useNow(), [installing, install] = useState<Column>();
  const picks = useMemo(() => picksIn(params.charts), [params.charts]), allowed = useMayAsk(plugin, charts, picks), { held: found, again } = useBeside(plugin, charts, picks, allowed), { id = '' } = compared;
  const told = useInstalled(plugin, charts, picks.flatMap(pick => { const key = readKey(pick), { versions, turn } = found[key] ?? {}; return versions && turn ? [{ key, pick, versions, turn }] : []; }));
  const held = useMemo(() => Object.fromEntries(Object.entries(found).map(([key, one]) => [key, one.versions && one.turn ? { ...one, versions: withInstalled(one.versions, one.turn, told[key]) } : one])), [found, told]);
  const releases = useMemo(() => picks.flatMap(pick => (held[readKey(pick)]?.versions?.releases ?? []).map(release => releaseRow(id, pick.name, release))), [picks, held, id]);
  // A column that is read further asks for no more.
  const key = JSON.stringify(pairsOf(releases)), pairs = useMemo(() => JSON.parse(key) as ReturnType<typeof pairsOf>, [key]);
  const { chosenFor } = useChoices(plugin, releases), { sources } = useOffers(plugin, pairs.length ? pairs : undefined, undefined, where.here ? charts.subject : undefined);
  const installedIn = (pick: Picked, { versions }: Beside): Column['installed'] => {
    if (!versions || versions.installs === 'unknown') return undefined;
    const homeOf = homesFor(pick, versions, sources, chosenFor, id, false), told = versions.releases.map(release => ({ release, from: isHub(pick.source) ? undefined : homeOf(release)?.from?.source }));
    return { releases: told.flatMap(({ release, from }) => from === pick.source ? [release] : []).sort(byName), unsure: versions.installs === 'partial' || told.some(({ from }) => from === undefined) };
  };
  const imagesAt = picks.map(pick => { const outline = held[readKey(pick)]?.outline; return outline?.state === 'ready' ? outline.images : undefined; });
  const ownAt = (at: number) => imagesAt.every(images => images) ? imagesAt[at]?.filter(image => !imagesAt.some((others, other) => other !== at && others?.includes(image))).length : undefined;
  const columns: readonly Column[] = picks.map((pick, at) => { const beside = held[readKey(pick)] ?? {}; return { ...beside, pick, allowed: allowed[at], installed: installedIn(pick, beside), own: picks.length > 1 ? ownAt(at) : undefined }; });
  const rows = useMemo(() => rowsFor(now, where, again), [now, where, again]), { shown, same } = sorted(rows, columns);
  const catalog = catalogTarget(where, { pick: picksText(picks) }), place = (next: readonly Picked[]) => { setParams(written({ ...params, charts: picksText(next) })); };
  const refOf = ({ pick, version, contents, versions }: Column) => ({ ...pick, mark: pick.mark ?? markOf(pick.source, versions?.mark), version, digest: contents && (contents.manifestDigest ?? contents.digest) });
  const kubes = [...new Set(columns.flatMap(({ outline }) => outline?.state === 'ready' ? [outline.kube.replace(/^v/, '')] : []))];
  return <ViewFrame label="Compare charts" resetKey="compare" header={<PageHeader title="Compare charts" qualifier={picks.map(pickWords).join(', ') || undefined} tile={{ icon: 'git-compare', tone: 'blue' }} path={[{ label: 'Chart catalog', onSelect: () => { openPage?.(catalog); } }, { label: 'Compare charts' }]}
    facts={kubes.length ? [{ text: 'Default values' }, { text: `Kubernetes ${kubes.join(', ')}` }] : undefined}
    commands={{ secondary: [{ id: 'add', label: 'Add chart', icon: 'plus', disabledReason: picks.length >= MOST ? `${MOST} at most` : undefined, onSelect: () => { openPage?.(catalog); } }] }} />}>
    {!picks.length ? <EmptyState icon="git-compare" title="No charts chosen" action={{ label: 'Open catalog', onSelect: () => { openPage?.(catalog); } }} /> : <div className={styles.beside}>
      <table className={styles.versus} aria-label="Compare charts">
        <thead><tr><td />{columns.map(column => {
          const { pick, contents, versions } = column, { name } = pick, hub = versions?.hub, label = whoseOf(column);
          return <th key={pickKey(pick)} scope="col"><span className={styles.beheaded}>
            <ChartMark name={name} chart={lookOf(name, hub, contents)} size={24} /><span className={styles.names}><Link to={chartTarget({ ...pick, ...where })}>{name}</Link><span className={styles.under}>{label}</span>{hub && <span className={styles.under}><Repository hub={hub} named /></span>}</span>
            <IconButton icon="close" size="row" label={`Remove ${name}, ${label}`} onClick={() => { place(picks.filter(item => pickKey(item) !== pickKey(pick))); }} />
          </span>{contents && (contents.deprecated || contents.library) && <span className={styles.chips}>{contents.deprecated && <Chip size="small" tone="warning">Deprecated</Chip>}{contents.library && <Chip size="small" tone="muted">Library</Chip>}</span>}</th>;
        })}</tr></thead>
        <tbody>
          {columns.some(({ allowed: may, refused, outline, contents }) => !may || refused || !(outline ?? contents?.library)) && <tr><td />{columns.map(({ pick, allowed: may, refused, outline, contents }) => <td key={pickKey(pick)}>
            {may === false ? <Button size="compact" icon="download" onClick={() => { allowChart(pick.source, pick.name); }}>Load</Button> : refused ? <Fault refused={refused} source={pick.source} retry={() => { again(pick); }} /> : !(outline ?? contents?.library) && <Status role="progress">Reading</Status>}
          </td>)}</tr>}
          {shown.map(({ label, ready, draw }) => <tr key={label}><th scope="row">{label}</th>{columns.map(column => <td key={pickKey(column.pick)}>{ready(column) && draw(column)}</td>)}</tr>)}
          {columns.some(read) && <tr><td />{columns.map(column => <td key={pickKey(column.pick)}>{column.contents && !column.contents.library && <Button size="compact" icon="plus" description={`${column.pick.name}, ${whoseOf(column)}`} onClick={() => { pressChart(refOf(column)); if (where.here) openPage?.(installTarget(refOf(column))); else install(column); }}>Install…</Button>}</td>)}</tr>}
        </tbody>
      </table>
      {same.length > 0 && <div className={styles.alike}>{`Same: ${same.join(', ')}`}</div>}
    </div>}
    {installing && <ClusterSheet title={`Install ${installing.pick.name}`} connections={connections} to={cluster => installIn(plugin, cluster, installing.pick.name, installTarget(refOf(installing)).params)} close={() => { install(undefined); }} />}
  </ViewFrame>;
}
