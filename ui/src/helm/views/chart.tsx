import { Button, Chip, EmptyState, Field, Icon, IconButton, ListRows, LoadingBody, Notice, SearchField, SectionCard, SegmentedControl, Select, Stack, TextInput } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { ChartMark, lookOf, type ChartLook } from '../look';

import { ChartList, ChosenChart, type Found } from './charts';
import { digestFault, hostOf, referenceFault, versionFault, type Choice } from './choice';
import type { Revision } from './facts';
import { brief, type Source } from './operations';
import { Age } from './parts';
import styles from './views.module.css';
import { rev, utc } from './words';

export type Repositories = { readonly state: 'reading' | 'failed' } | { readonly state: 'ready'; readonly items: readonly { readonly name: string; /** The name that a person knows. */ readonly label: string; readonly address: string; /** Tells the whole address from another one. */ readonly mark: string; /** A registry has no index to list. */ readonly registry: boolean }[] };
export type ChartVersion = { readonly version: string; readonly app?: string | undefined; readonly at?: string | undefined; readonly deprecated: boolean; readonly kube?: string | undefined; /** The cluster is not among those that the chart allows. */ readonly excluded: boolean; readonly digest?: string | undefined };
/** The charts that the index of a repository names. `cut`: it has more than were read. */
export type Charts = { readonly state: 'reading' | 'failed' } | { readonly state: 'ready'; readonly names: readonly string[]; readonly cut: boolean };
export type Versions = { readonly state: 'reading' } | { readonly state: 'failed'; readonly reason: string } | { readonly state: 'ready'; readonly items: readonly ChartVersion[]; readonly total: number } & Omit<ChartLook, 'name'>;
export type Sources = {
  readonly repositories: Repositories; /** The chosen repository is not there any more. */ readonly removed: boolean; /** Another address has its name now. */ readonly changed: boolean; readonly charts: Charts | undefined; readonly versions: Versions | undefined;
  /** The charts to choose from while none is chosen, and what they are searched for. */
  readonly found: Found | undefined; readonly search: string; readonly searchFor: (text: string) => void;
  /** Has Helm fetch the index of the chosen repository. `fault`: why that did not work. What is listed is then still that of before. */
  readonly fetchAgain: () => void; readonly fetching: boolean; readonly fault: string | undefined;
};

type ChartProps = Sources & {
  readonly now: string; readonly choice: Choice; readonly change: (next: Partial<Choice>) => void;
  /** The revision that the release has. An install has none. */
  readonly base?: Revision | undefined;
  /** What there is to read of the chosen chart. */
  readonly about?: ReactNode;
  /** What a chart of Artifact Hub says of itself. */
  readonly look?: ChartLook | undefined;
  /** Its repository there, and the host of that. */
  readonly place?: string | undefined;
};
const SHOWN = 8;

function VersionList({ now, base, choice, change, versions }: Pick<ChartProps, 'now' | 'base' | 'choice' | 'change' | 'versions'>) {
  const [query, setQuery] = useState(''), [all, showAll] = useState(false), [other, setOther] = useState('');
  if (!versions) return null;
  const items = versions.state === 'ready' ? versions.items : [], term = query.trim().toLowerCase();
  const found = items.filter(({ version, app }) => `${version} ${app ?? ''}`.toLowerCase().includes(term)), shown = all ? found : found.slice(0, SHOWN);
  const more = versions.state === 'ready' ? versions.total - items.length : 0, wrong = versionFault(other);
  // The one that is chosen stays in sight.
  const chosen = items.find(({ version }) => version === choice.version), listed = chosen && !term && !shown.includes(chosen) ? [...shown, chosen] : shown;
  return <SectionCard title="Version" count={versions.state === 'ready' ? versions.total : undefined} actions={items.length > SHOWN && <SearchField label="Find a version" placeholder="Find a version" size="row" value={query} onValueChange={setQuery} />}>
    <Stack gap={8}>
      {versions.state === 'reading' && <LoadingBody label="Versions" columns={2} />}
      {versions.state === 'failed' && <Stack pad={12}><Notice tone="warning" title="Versions not read">{brief(versions.reason)}</Notice></Stack>}
      {versions.state === 'ready' && (listed.length ? <ListRows label={`Versions of ${choice.chart}`} rows={listed.map(({ version, app, at, deprecated, kube, excluded }) => ({
        id: version, selected: version === choice.version, icon: <Icon name={version === choice.version ? 'circle-dot' : 'circle'} />, title: version,
        detail: [app && `App ${app}`, kube && `Kubernetes ${kube}`].filter(Boolean).join(' · ') || undefined, tip: at && utc(at), onActivate: () => { change({ version }); },
        meta: <span className={styles.facts}>{base && version === base.version && choice.chart === base.chart && <Chip>{rev(base.number)}</Chip>}{excluded && <Chip tone="warning">Does not fit</Chip>}{deprecated && <Chip tone="warning">Deprecated</Chip>}{at && <Age at={at} now={now} />}</span>,
      }))} /> : <EmptyState compact icon="search-x" title={term ? 'No matching version' : 'No versions'} />)}
      {found.length > SHOWN && !all && <div className={styles.inset}><Button size="row" variant="ghost" onClick={() => { showAll(true); }}>{`Show all ${found.length}`}</Button></div>}
      {more > 0 && <div className={styles.inset}><Field label="Other version" aside={`+${more}`} layout="stacked" message={other && wrong ? { kind: 'error', text: wrong } : undefined}>
        <TextInput width="normal" mono value={other} invalid={other !== '' && wrong !== undefined} onValueChange={next => { setOther(next.trim()); if (!versionFault(next.trim())) change({ version: next.trim() }); }} /></Field></div>}
    </Stack>
  </SectionCard>;
}

/** The first step of an upgrade and of an install: which chart, in which exact version. */
export function ChartStep(props: ChartProps) {
  const { now, base, choice: asked, change, about, repositories, removed, changed, charts, found, search, searchFor, versions, fetchAgain, fetching, fault } = props;
  // What has the name now was not chosen by anybody.
  const choice = changed ? { ...asked, repository: '', version: '' } : asked;
  const [touched, touch] = useState<Partial<Record<'chart' | 'reference' | 'tag' | 'digest', boolean>>>({});
  const said = (field: keyof typeof touched, fault: string | undefined, value: string) => (touched[field] || value) && fault ? { kind: 'error', text: fault } as const : undefined;
  const items = repositories.state === 'ready' ? repositories.items : [], repository = items.find(({ name }) => name === choice.repository);
  const names = charts?.state === 'ready' ? charts.names : [], absent = charts?.state === 'ready' && choice.chart !== '' && !names.includes(choice.chart);
  return <div className={styles.column} data-narrow>
    <Stack direction="row"><SegmentedControl<Source> label="Chart source" value={choice.source} onValueChange={source => { change({ source }); }} options={[
      ...(base ? [{ value: 'release', label: 'Stored chart', icon: 'package' } as const] : []), { value: 'repository', label: 'Repository', icon: 'archive' }, { value: 'oci', label: 'Registry', icon: 'server' }, ...(choice.source === 'hub' ? [{ value: 'hub', label: 'Artifact Hub', icon: 'globe' } as const] : [])]} /></Stack>
    {choice.source === 'hub' && <SectionCard title="Chart"><ListRows label="Chosen chart" rows={[{ id: choice.chart, icon: <ChartMark name={choice.chart} chart={props.look} />, title: choice.chart, detail: choice.version, meta: props.place ?? choice.repository }]} /></SectionCard>}
    {base && choice.source === 'release' && <SectionCard title={base.chart ?? 'Chart'}><ListRows label="Stored chart" rows={[{ id: 'stored', icon: <Icon name="circle-dot" />, title: base.version ?? 'Unknown', detail: base.app && `App ${base.app}`, meta: <Chip>{rev(base.number)}</Chip> }]} /></SectionCard>}
    {choice.source === 'repository' && (repositories.state === 'ready' && !items.length ? <EmptyState icon="archive" title="No repositories" action={{ label: 'Use a registry', onSelect: () => { change({ source: 'oci' }); } }} /> : <>
      <Stack gap={12}>
        {fault !== undefined && <Notice tone="warning" live="status" title={`Index not refreshed: ${fault}`} />}
        {repositories.state === 'failed' && <Notice tone="warning" title="Repositories not read" />}
        {removed && <Notice tone="warning" title={`${choice.repository} removed`} />}
        {changed && <Notice tone="warning" title="Source changed" />}
        {charts?.state === 'failed' && <Notice tone="warning" title="Index not read" />}
        <div className={styles.fields} data-action={charts ? true : undefined}>
          <Field label="Repository" layout="stacked" aside={repository && hostOf(repository.address)} info={repository?.address || undefined}><Select width="fill" value={choice.repository} placeholder={repositories.state === 'reading' ? 'Reading…' : 'Choose a repository'} options={items.map(item => ({ value: item.name, label: item.label }))}
            onValueChange={next => { change({ repository: next, mark: items.find(({ name }) => name === next)?.mark ?? '', version: '' }); }} /></Field>
          {repository?.registry && <Field label="Chart" layout="stacked" message={said('chart', choice.chart ? undefined : 'Enter a chart', choice.chart)}>
            <TextInput width="fill" mono value={choice.chart} onValueChange={next => { change({ chart: next.trim(), version: '' }); }} onBlur={() => { touch({ ...touched, chart: true }); }} /></Field>}
          {repository?.registry && <Field label="Version" layout="stacked" message={said('tag', versionFault(choice.version), choice.version)}>
            <TextInput width="fill" mono value={choice.version} onValueChange={next => { change({ version: next.trim() }); }} onBlur={() => { touch({ ...touched, tag: true }); }} /></Field>}
          {charts && <IconButton icon="refresh" label={fetching ? 'Refreshing index' : 'Refresh index'} disabledReason={fetching ? 'Refreshing' : undefined} onClick={fetchAgain} />}
        </div>
      </Stack>
      {charts && absent && <Notice tone="warning" title={`No ${choice.chart} here`} />}
      {found && <ChartList found={found} search={search} searchFor={searchFor} now={now} fetchAgain={fetchAgain} choose={(chart, version) => { change({ chart, version }); }} />}
      {charts && !found && choice.chart && <ChosenChart name={choice.chart} chart={lookOf(choice.chart, versions?.state === 'ready' ? versions : undefined)} change={() => { change({ chart: '', version: '' }); }}>{about}</ChosenChart>}
      {charts && !found && <VersionList key={`${choice.repository}/${choice.chart}`} now={now} base={base} choice={choice} change={change} versions={versions} />}
    </>)}
    {choice.source === 'oci' && <Stack gap={12}>
      <Field label="Reference" layout="stacked" message={said('reference', referenceFault(choice.reference), choice.reference)}>
        <TextInput width="fill" mono placeholder="oci://registry.example.com/charts/checkout" value={choice.reference} onValueChange={next => { change({ reference: next.trim() }); }} onBlur={() => { touch({ ...touched, reference: true }); }} /></Field>
      <div className={styles.fields}>
        <Field label="Version" layout="stacked" message={said('tag', versionFault(choice.tag), choice.tag)}><TextInput width="fill" mono value={choice.tag} onValueChange={next => { change({ tag: next.trim() }); }} onBlur={() => { touch({ ...touched, tag: true }); }} /></Field>
        <Field label="Digest" layout="stacked" message={said('digest', digestFault(choice.digest), choice.digest)}><TextInput width="fill" mono placeholder="Optional, sha256:…" value={choice.digest} onValueChange={next => { change({ digest: next.trim() }); }} onBlur={() => { touch({ ...touched, digest: true }); }} /></Field>
      </div>
    </Stack>}
  </div>;
}
