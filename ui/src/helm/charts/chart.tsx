import { EmptyState, LoadingBody, PageHeader, RichSelect, Stack, Status, TabPanel, Tabs, Text, TextInput, tip, ViewFrame, WorkspaceToolbar, type IdentityRef, type LinkTarget } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import type { ObjectGlyph } from '../contribution';
import { CHART_VISUAL, lookOf, useChartVisual, useTabWords } from '../look';
import { hostOf, originOf, versionFault } from '../views/choice';
import type { Params } from '../views/facts';
import { age } from '../views/words';

import type { Answer, Asking } from './ask';
import styles from './charts.module.css';
import { Files } from './files';
import { WhatYouGet } from './gets';
import { Crds, Dependencies, Images } from './lists';
import { isHub, isMasked, isRegistry, sourceLabel, stateWords, type ChartVersions, type Contents, type InstalledRelease } from './model';
import { Fault, KubeFit, Waiting } from './parts';
import { Readme } from './readme';
import type { ChartTab } from './shows';
import { Values } from './values';
import { Versions } from './versions';

/** Which source the releases of a chart's name are from. Helm does not store it. */
export type Origin = {
  /** `ours`: this one. Undefined: not known yet. Else what stands in the place of an upgrade: why nobody can say, or the name of the other source. */
  readonly standing: (release: InstalledRelease) => 'ours' | { readonly word: string } | undefined; readonly isChosen: (release: InstalledRelease) => boolean;
  /** Keeps this source for a release, or forgets the choice. Answers why not. */
  readonly choose: (release: InstalledRelease, on: boolean) => Promise<string | undefined>;
};
export type ChartAct = {
  readonly origin: Origin;
  readonly listAgain: () => void; readonly readAgain: () => void; /** Gives up what the source is asked. */ readonly stopReading: () => void;
  readonly choose: (version: string) => void;
  /** The same tab with other parameters. */
  readonly change: (next: Params) => void;
  /** Another tab, with parameters of its own alone. */
  readonly at: (next: Params) => void;
  readonly openCatalog: (params?: Params) => void; /** Goes to the install, and asks for the cluster where the page has none. */ readonly install: () => void; /** Asks for another cluster than that of the page. */ readonly elsewhere?: (() => void) | undefined;
  /** The page of a release in its cluster. */ readonly release?: ((release: InstalledRelease) => LinkTarget) | undefined; /** The review of an upgrade of a release to the version on screen. */ readonly upgrade?: ((release: InstalledRelease) => LinkTarget) | undefined; readonly copyReference: () => Promise<void>;
};
type ViewProps = Pick<Asking, 'plugin' | 'charts' | 'chart' | 'version'> & {
  readonly listing: Answer<ChartVersions> | undefined; readonly reading: Answer<Contents> | undefined; readonly now: string; readonly tab: ChartTab; /** The cluster that the releases are of. */ readonly cluster: string | undefined; readonly identity?: IdentityRef | undefined; readonly params: Params; readonly objectGlyph: ObjectGlyph; readonly act: ChartAct;
  /** Nobody asked for this chart since the window is open, as in a tab that was opened again. This asks. */
  readonly load?: (() => void) | undefined;
};

/** An exact version, for a registry that does not say which it has. */
function VersionField({ version, choose }: { readonly version: string; readonly choose: ChartAct['choose'] }) {
  const [typed, type] = useState(version), next = typed.trim(), wrong = next ? versionFault(next) : undefined, go = () => { if (next && !wrong && next !== version) choose(next); };
  // As high as the choice of a version, whose place it takes when nobody can list them, and with its fault beside it.
  return <>
    <div className={styles.version}><TextInput label="Version" width="fill" mono placeholder="Version, as 1.0.0" value={typed} invalid={wrong !== undefined} onValueChange={type} onCommit={go} onBlur={go} /></div>
    <span role="status">{wrong && <Status role="error">{wrong}</Status>}</span>
  </>;
}

function VersionBar({ version, listing, reading, act }: Pick<ViewProps, 'version' | 'listing' | 'reading' | 'act'>) {
  const versions = listing?.state === 'ready' ? listing.value : undefined, contents = reading?.state === 'ready' ? reading.value : undefined, own = versions?.items.find(item => item.version === version);
  const known = contents ?? (own && { fits: own.fits, kube: own.kube, cluster: undefined });
  return <WorkspaceToolbar label="Version" end={version && versions && versions.state !== 'ready' && <Text tone="muted">{`Versions: ${stateWords[versions.state].toLowerCase()}`}</Text>}>
    {versions?.items.length ? <div className={styles.version}><RichSelect label="Version" value={version} onValueChange={act.choose} options={[
      ...(own || !version ? [] : [{ value: version, label: version, description: 'Not listed' }]),
      ...versions.items.map(item => ({ value: item.version, label: item.version, description: [item.app && `App ${item.app}`, item.installed > 0 && 'Installed', item.deprecated && 'Deprecated', item.fits === 'no' && `Needs ${item.kube}`].filter(Boolean).join(' · ') || undefined }))]} /></div>
      : listing?.state === 'reading' ? <Text tone="muted">Reading versions</Text> : <VersionField key={version} version={version} choose={act.choose} />}
    {known && version && <KubeFit fits={known.fits} kube={known.kube} cluster={known.cluster} />}
  </WorkspaceToolbar>;
}

export function ChartView({ chart, version, listing, reading, now, tab, params, plugin, charts, cluster, identity, objectGlyph, act, load }: ViewProps) {
  const contents = reading?.state === 'ready' ? reading.value : undefined, versions = listing?.state === 'ready' ? listing.value : undefined, own = versions?.items.find(item => item.version === version);
  const gone = listing?.state === 'failed' && listing.refused.code === 'NOT_FOUND' && listing.refused.field === '/source';
  // Another version is read: until it is there the last description stands in its line, and before the first one the line is empty.
  const [last, keep] = useState<{ readonly of: string; readonly about: string | undefined }>(), of = `${chart.source} ${chart.name}`, about = contents ? contents.about : last?.of === of ? last.about : load || gone ? undefined : '\u00a0';
  if (contents && (last?.of !== of || last.about !== contents.about)) keep({ of, about: contents.about });
  const [copied, say] = useState<{ readonly version: string; readonly word: string }>();
  // A registry lists versions and says nothing of the chart, so there its package alone answers.
  const visual = useChartVisual(lookOf(chart.name, versions?.state === 'ready' && !isRegistry(chart.source) ? versions.hub ?? versions : undefined, contents));
  const words = useTabWords(`${chart.source} ${chart.mark ?? ''}`, isRegistry(chart.source) ? sourceLabel(chart.source) : versions?.state !== 'ready' ? undefined : versions.hub ? originOf(versions.hub.repository, versions.hub.host) : originOf(versions.label ?? sourceLabel(chart.source), hostOf(versions.address)));
  const { source, name } = chart, asking: Asking = { plugin, charts, chart, version, digest: contents?.digest, readAgain: act.readAgain };
  const templates = contents?.files.filter(({ kind }) => kind === 'template' || kind === 'notes').length;
  const strip = <Tabs id="chart" label={`Sections of ${name}`} selected={tab} onSelect={next => { act.at({ tab: next === 'readme' ? undefined : next }); }} tabs={[
    { id: 'readme', label: 'Readme' }, { id: 'values', label: 'Values' }, { id: 'templates', label: 'Templates', count: templates }, { id: 'dependencies', label: 'Dependencies', count: contents?.dependencies.length },
    { id: 'crds', label: 'CRDs', count: contents?.crds.length }, { id: 'images', label: 'Images', count: contents?.images.length }, { id: 'versions', label: 'Versions', count: versions?.state === 'ready' ? versions.total : undefined }]} />;
  // What a registry or an index did not list can still be read by its exact version, so the two fail apart.
  const label = versions?.label ?? sourceLabel(source);
  const unasked = load && <EmptyState icon="globe" title={version ? `${name} ${version}` : name} action={{ label: 'Load', onSelect: load }} />;
  const body = (draw: (contents: Contents) => ReactNode) => contents ? draw(contents)
    : gone ? <Fault refused={listing.refused} source={source} retry={act.listAgain} />
    : reading?.state === 'failed' ? <Fault refused={reading.refused} source={source} retry={act.readAgain} />
    : listing?.state === 'failed' && !version ? <Fault refused={listing.refused} source={source} retry={act.listAgain} />
    : version || listing?.state === 'reading' ? <Stack gap={12}>{version && <Waiting key={version} stop={act.stopReading}>{`Fetching ${name} ${version} from ${label}`}</Waiting>}<LoadingBody label="Chart" columns={2} /></Stack>
    : versions && versions.state !== 'ready' ? <EmptyState icon={versions.state === 'notListed' ? 'archive' : 'triangle-alert'} title={versions.state === 'notListed' ? 'Enter a version' : versions.state === 'notFound' ? 'Chart not found' : stateWords[versions.state]} action={versions.state === 'notListed' ? undefined : { label: 'Retry', icon: 'refresh', onSelect: act.listAgain }} />
    : <EmptyState icon="archive" title="No versions" />;
  const drawn = () => {
    if (unasked) return unasked;
    switch (tab) {
      case 'values': return body(value => <Values asking={asking} contents={value} field={params.field} />);
      case 'templates': return body(value => <Files asking={asking} contents={value} file={params.file} open={file => { act.change({ file }); }} />);
      case 'dependencies': return body(value => <Dependencies contents={value} />);
      case 'crds': return body(value => <Crds objectGlyph={objectGlyph} contents={value} chart={chart} version={version} />);
      case 'images': return body(value => <Images contents={value} chart={chart} version={version} />);
      case 'versions': return <Versions objectGlyph={objectGlyph} asking={asking} listing={listing} from={params.from} now={now} act={act} />;
      default: return body(value => <Readme asking={asking} label={label} contents={value} listing={listing} published={own?.created} now={now} act={act} cluster={cluster} upgrade={value.library ? undefined : act.upgrade}>
        {!value.library && <WhatYouGet asking={asking} objectGlyph={objectGlyph} />}
      </Readme>);
    }
  };
  if (!source || !name) return <EmptyState icon="archive" title="No chart chosen" action={{ label: 'Open catalog', onSelect: () => { act.openCatalog(); } }} />;
  const library = contents?.library === true, off = library ? 'Library chart' : !contents ? 'Chart not read' : undefined;
  return <ViewFrame label={`Chart ${name}`} resetKey={tab} fill={tab === 'versions' ? !params.from && (versions?.items.length ?? 0) > 0 : (tab === 'readme' || tab === 'values' || tab === 'templates') && contents !== undefined} tabs={strip} header={<Stack gap={12}>
    <PageHeader title={name} tile={{ icon: 'archive', tone: 'blue', type: CHART_VISUAL, visual, marked: true }} qualifier={words} path={[{ label: 'Chart catalog', onSelect: () => { act.openCatalog(); } }, { label, onSelect: () => { act.openCatalog({ source }); } }, { label: name }]}
      state={contents?.deprecated || own?.deprecated ? { role: 'attention', label: 'Deprecated' } : undefined}
      facts={[...(chart.here && cluster ? [{ text: cluster, identity }] : []), ...(versions?.hub ? [{ text: [versions.hub.publisher, versions.hub.official && 'Official'].filter(Boolean).join(' · '), icon: 'user' as const }, { text: [versions.hub.repository, versions.hub.host, versions.hub.verified && 'Verified publisher'].filter(Boolean).join(' · '), icon: versions.hub.verified ? 'badge-check' as const : 'globe' as const }] : [{ text: label, icon: isHub(source) ? 'globe' as const : 'database' as const }]), ...(contents?.app ?? own?.app ? [{ text: `App ${contents?.app ?? own?.app}` }] : []), ...(library ? [{ text: 'Library' }] : []), ...(own?.created ? [{ text: `${age(own.created, now)} old`, icon: 'clock' as const }] : [])]}
      commands={{ primary: { id: 'install', label: 'Install…', icon: 'plus', disabledReason: off, onSelect: act.install },
        menu: act.elsewhere && [{ id: 'elsewhere', label: 'Install in another cluster…', icon: 'server', disabled: off, onSelect: act.elsewhere }],
        // The Helm client cannot use an address with a masked part.
        secondary: version && !isMasked(source) && (!isHub(source) || versions?.address) ? [{ id: 'copy', label: copied?.version === version ? copied.word : 'Copy reference', icon: 'copy', onSelect: () => { act.copyReference().then(() => { say({ version, word: 'Copied' }); }, () => { say({ version, word: 'Copy failed' }); }); } }] : undefined }} />
    {about && <div className={styles.summary} {...tip(about.trim())}>{about}</div>}
    {!load && !gone && <VersionBar version={version} listing={listing} reading={reading} act={act} />}
  </Stack>}>
    <TabPanel id="chart" selected={tab}>{drawn()}</TabPanel>
  </ViewFrame>;
}
