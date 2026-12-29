import { Button, Chip, DataTable, DiffEditor, EmptyState, IconButton, Link, ListRows, LoadingBody, MissingValue, SearchField, SectionCard, Select, Sheet, Stack, Status, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { Age } from '../views/parts';
import { amount } from '../views/words';

import { useAnswer, useFile, type Answer, type Asking } from './ask';
import type { ChartAct } from './chart';
import { WhatChanges } from './changes';
import type { ObjectGlyph } from '../views/facts';
import styles from './charts.module.css';
import { byName, chartTarget, comparisonOf, isOlder, stateWords, type Change, type Changes, type ChartRef, type ChartVersion, type ChartVersions } from './model';
import { ChangeMark, ChartChips, Fault, Leading } from './parts';
import { Pressing } from './pressed';
import { languageOf } from './tree';

type VersionsProps = { readonly objectGlyph: ObjectGlyph; readonly asking: Asking; readonly listing: Answer<ChartVersions> | undefined; /** The version that the one on screen is compared with. */ readonly from: string | undefined; readonly now: string; readonly act: ChartAct };

const changeColumns: readonly DataTableColumn<Change>[] = [
  { id: 'change', header: 'Change', fit: 'fixed', width: 40, hideHeader: true, cell: ({ change }) => <ChangeMark change={change} /> },
  { id: 'path', header: 'Name', fit: 'id', text: ({ path }) => path, cell: ({ path }) => path },
  { id: 'before', header: 'Before', fit: 'flex', text: ({ before }) => before ?? '', cell: ({ before }) => before ?? <MissingValue name="Not there" /> },
  { id: 'after', header: 'After', fit: 'flex', text: ({ after }) => after ?? '', cell: ({ after }) => after ?? <MissingValue name="Not there" /> },
];
const ChangeCard = ({ title, changes: { items, more } }: { readonly title: string; readonly changes: Changes }) => items.length > 0 &&
  <SectionCard title={title} count={items.length + more} meta={more ? `${items.length} shown` : undefined}><DataTable label={title} rows={items} columns={changeColumns} getRowKey={({ path }) => path} maxHeight={360} /></SectionCard>;

/** One file as it was and as it is. A side that does not exist is empty. */
function FileDifference({ asking, from, change, close }: { readonly asking: Asking; readonly from: string; readonly change: Change; readonly close: () => void }) {
  const { path } = change, before = useFile({ ...asking, version: from, digest: undefined }, change.change === 'added' ? undefined : path), after = useFile(asking, change.change === 'removed' ? undefined : path);
  const failed = [before, after].find(({ answer }) => answer?.state === 'failed'), sides = [before.answer, after.answer].map(answer => answer === undefined ? '' : answer.state === 'ready' ? answer.value : undefined);
  return <Sheet title={path} size="wide" icon="git-compare" meta={`${from} → ${asking.version}`} onClose={close}><div className={styles.document}>
    {failed?.answer?.state === 'failed' ? <Fault refused={failed.answer.refused} source={asking.chart.source} retry={failed.again} /> : sides[0] === undefined || sides[1] === undefined ? <LoadingBody label={path} columns={1} />
      : <DiffEditor uri={`helm-chart-diff:/${asking.chart.source}/${asking.chart.name}/${from}/${asking.version}/${path}`} language={languageOf(path)} original={sides[0]} modified={sides[1]} accessibleLabel={`${path}, ${from} to ${asking.version}`} />}
  </div></Sheet>;
}

function Comparison({ asking, from }: { readonly asking: Asking; readonly from: string }) {
  const { plugin, charts, chart: { source, mark, name }, version } = asking, [file, open] = useState<Change>();
  const { answer, again } = useAnswer(plugin, charts, 'helm.charts.compare', useMemo(() => ({ source, name, from, to: version, ...(mark ? { mark } : {}) }), [source, mark, name, from, version]), comparisonOf);
  if (answer?.state === 'failed') return <Fault refused={answer.refused} source={source} retry={again} />;
  if (answer?.state !== 'ready') return <LoadingBody label="Comparison" columns={2} />;
  const { values, schema, templates, images, dependencies } = answer.value;
  if (![values, schema, templates, images, dependencies].some(({ items }) => items.length)) return <EmptyState icon="check" title="No differences" />;
  return <div className={styles.column}>
    <ChangeCard title="Images" changes={images} /><ChangeCard title="Values" changes={values} /><ChangeCard title="Dependencies" changes={dependencies} /><ChangeCard title="Schema" changes={schema} />
    {templates.items.length > 0 && <SectionCard title="Templates" count={templates.items.length + templates.more}><ListRows label="Templates" rows={templates.items.map(change => ({ id: change.path, title: change.path, icon: <ChangeMark change={change.change} />, onActivate: () => { open(change); } }))} /></SectionCard>}
    {file && <FileDifference asking={asking} from={from} change={file} close={() => { open(undefined); }} />}
  </div>;
}

/** The releases of this source that have a version. */
const releasesAt = ({ releases }: ChartVersions, version: string, origin: ChartAct['origin']) => releases.filter(release => release.version === version && origin.standing(release) === 'ours');
/** The upgrade of a release from the one version to the other. With several the person says which. */
function UpgradeTo({ chart, version, from, versions, act: { upgrade, origin } }: { readonly chart: ChartRef; readonly version: string; readonly from: string; readonly versions: ChartVersions; readonly act: ChartAct }) {
  const releases = upgrade ? releasesAt(versions, from, origin).filter(release => isOlder(release, version)).sort(byName) : [];
  const [choosing, choose] = useState(false);
  if (!releases.length || !upgrade) return null;
  return releases.length === 1 ? <Pressing charts={[{ ...chart, version }]}><Link to={upgrade(releases[0])}>{`Upgrade ${releases[0].name}…`}</Link></Pressing> : <>
    <Button size="compact" icon="arrow-up" onClick={() => { choose(true); }}>Upgrade…</Button>
    {choosing && <Sheet title={`Upgrade to ${version}`} icon="arrow-up" size="narrow" onClose={() => { choose(false); }}><Leading close={() => { choose(false); }}><Pressing charts={[{ ...chart, version }]}><ListRows label="Releases" rows={releases.map(release => ({ id: `${release.namespace}/${release.name}`, title: release.name, detail: release.namespace, to: upgrade(release) }))} /></Pressing></Leading></Sheet>}
  </>;
}

export function Versions({ asking, objectGlyph, listing, from, now, act }: VersionsProps) {
  const { chart, version } = asking, [query, setQuery] = useState(''), versions = listing?.state === 'ready' ? listing.value : undefined, items = versions?.items ?? [];
  const { change } = act;
  // A registry tells only the numbers, and three columns of nothing say less than none.
  const told = !versions?.items.length || versions.items.some(({ created, app, kube }) => created ?? app ?? kube);
  const columns = useMemo((): readonly DataTableColumn<ChartVersion>[] => [
    { id: 'version', header: 'Version', fit: 'id', text: item => item.version, trail: 130, cell: item => <span className={styles.chips}><Link to={chartTarget({ ...chart, version: item.version })}>{item.version}</Link>{item.version === version && <Chip size="small" tone="info">Shown</Chip>}{item.installed > 0 && <Chip size="small" tone="success" icon="check">Installed</Chip>}<ChartChips library={false} deprecated={item.deprecated} /></span> },
    ...(told ? [
      { id: 'published', header: 'Published', fit: 'fixed', width: 104, cell: ({ created }) => created ? <Age at={created} now={now} /> : <MissingValue name="No date" /> },
      { id: 'app', header: 'App version', fit: 'fixed', width: 140, cell: ({ app }) => app ?? <MissingValue name="Unknown app version" /> },
      { id: 'kube', header: 'Kubernetes', fit: 'fixed', width: 180, cell: ({ kube, fits }) => fits === 'no' ? <Status role="error">{kube ?? 'Does not fit'}</Status> : kube ?? <MissingValue name={fits === 'unknown' ? 'Unknown' : 'No range stated'} /> },
    ] satisfies readonly DataTableColumn<ChartVersion>[] : []),
    { id: 'compare', header: 'Compare', fit: 'fixed', width: 40, hideHeader: true, cell: item => item.version === version || !version ? null : <IconButton icon="git-compare" size="row" label={`Compare ${item.version} with ${version}`} onClick={() => { change({ from: item.version }); }} /> },
  ], [chart, version, now, change, told]);
  const term = query.trim().toLowerCase(), rows = items.filter(item => `${item.version} ${item.app ?? ''}`.toLowerCase().includes(term));
  if (listing?.state === 'failed') return <Fault refused={listing.refused} source={chart.source} retry={act.listAgain} />;
  if (!versions) return <LoadingBody label="Versions" columns={3} />;
  if (versions.state !== 'ready') return <EmptyState icon={versions.state === 'notListed' ? 'archive' : 'triangle-alert'} title={versions.state === 'notListed' ? 'Versions not listed' : stateWords[versions.state]} action={versions.state === 'notListed' ? undefined : { label: 'Retry', icon: 'refresh', onSelect: act.listAgain }} />;
  const known = from ? releasesAt(versions, from, act.origin) : [];
  if (from && version && from !== version) return <Stack gap={16}>
    <Stack direction="row" align="center" gap={8}><Select label="Compare with" value={from} options={items.filter(item => item.version !== version).map(item => ({ value: item.version, label: item.version }))} onValueChange={next => { act.change({ from: next }); }} />
      <Text>{`→ ${version}`}</Text><Button size="compact" variant="ghost" icon="list" onClick={() => { act.change({ from: undefined }); }}>All versions</Button>
      <UpgradeTo chart={chart} version={version} from={from} versions={versions} act={act} /></Stack>
    <WhatChanges objectGlyph={objectGlyph} key={`${chart.name} ${from} ${version}`} asking={asking} from={from} fitsOf={of => items.find(item => item.version === of)?.fits} release={known.length === 1 ? known[0] : undefined} />
    <Comparison key={`${from} ${version}`} asking={asking} from={from} />
  </Stack>;
  return <div className={styles.whole}>
    <Stack direction="row" align="center" gap={12}><div className={styles.search}><SearchField label="Find a version" placeholder="Find a version" value={query} onValueChange={setQuery} /></div>
      {versions.partial && <Status role="attention">List incomplete</Status>}
      {versions.total > items.length && <Text tone="muted">{`${amount(items.length)} newest of ${amount(versions.total)}`}</Text>}</Stack>
    <div className={styles.body}>{rows.length ? <DataTable label="Versions" rows={rows} columns={columns} getRowKey={item => item.version} rowsAreImmutable /> : <EmptyState compact icon="search-x" title={term ? 'No matching version' : 'No versions'} />}</div>
  </div>;
}
