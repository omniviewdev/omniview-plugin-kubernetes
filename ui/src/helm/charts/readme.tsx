import { Badge, Button, Chip, DocumentLayout, EmptyState, IconButton, KeyValue, Link, LoadingBody, Notice, SectionCard, Stack, Status, Text, useMarkdownOutline, type KeyValueRow } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { ALL_RELEASES_PAGE } from '../releases';
import { SOURCES_PAGE } from '../sources/facts';
import { conditionOf } from '../views/conditions';
import { Age, FactsCard, Unknown } from '../views/parts';
import { ReadmeText } from '../views/readme';

import { readyIn, useFile, type Answer, type Asking } from './ask';
import type { ChartAct, Origin } from './chart';
import styles from './charts.module.css';
import { Pressing } from './pressed';
import { byName, chartTarget, HUB, isHub, isOlder, type ChartVersions, type Contents } from './model';
import { Copied, Fault } from './parts';

const bare = (address: string) => address.replace(/^https?:\/\//, '').replace(/\/$/, '');

function About({ asking: { chart, version }, contents, published, now, open }: { /** Whether it starts open. */ readonly open: boolean; readonly asking: Asking; readonly contents: Contents; readonly published?: string | undefined; readonly now: string }) {
  const { home, sources, maintainers, licence, licenceFile, kube } = contents, places = [...new Set([...(home ? [home] : []), ...sources])];
  return <FactsCard title="About" collapse={{ defaultOpen: open }}><KeyValue labelWidth={96} rows={[
    { label: 'Published', value: published && <Age at={published} now={now} /> },
    { label: 'Kubernetes', value: kube && <code className={styles.mono}>{kube}</code> },
    { label: 'Licence', value: licence ?? (licenceFile && <Link to={chartTarget({ ...chart, version }, { tab: 'templates', file: licenceFile })}>{licenceFile}</Link>) },
    { label: 'Maintainers', value: maintainers.length ? maintainers.map(({ name }) => name).join(', ') : undefined },
    ...places.slice(0, 4).map((address, index): KeyValueRow => ({ id: address, label: address === home ? 'Home' : index === 0 || (home && index === 1) ? 'Source' : '', value: <Copied text={address} label={bare(address)}>{bare(address)}</Copied> })),
  ]} /></FactsCard>;
}
/** Short, as the side has little room and the label says of what. */
const signed: Readonly<Record<Contents['provenance'], string>> = { unsigned: 'Not signed', notVerified: 'Not verified', notChecked: 'Not checked' };
/** What is known of the package itself. Nobody verified a signature, so nothing here is a verdict about who made it. */
const Package = ({ contents: { digest, stated, manifestDigest, provenance }, source, label, open }: { readonly open: boolean; readonly contents: Contents; readonly source: string; readonly label: string }) => <FactsCard title="Package" collapse={{ defaultOpen: open }}><KeyValue labelWidth={96} rows={[
  { label: 'From', value: <Link to={{ page: SOURCES_PAGE, params: { source: isHub(source) ? HUB : source } }}>{label}</Link> },
  { label: 'Source digest', value: stated ? <Status role="healthy">Matches</Status> : <Status role="stopped">Not stated</Status> },
  { label: 'SHA-256', value: <Copied text={digest} label="digest"><code className={styles.mono}>{digest.replace('sha256:', '').slice(0, 16)}…</code></Copied> },
  ...(manifestDigest ? [{ label: 'Manifest', value: <Copied text={manifestDigest} label="manifest digest"><code className={styles.mono}>{manifestDigest.replace('sha256:', '').slice(0, 16)}…</code></Copied> }] : []),
  { label: 'Signature', value: <Status role="stopped">{signed[provenance]}</Status> },
]} /></FactsCard>;

type InstalledProps = { readonly source: string; readonly listing: Answer<ChartVersions> | undefined; readonly version: string; readonly name: string; readonly cluster: string | undefined; readonly origin: Origin; readonly release: ChartAct['release']; readonly upgrade?: ChartAct['upgrade'] };
/** The releases that have the chart: the first one, and how many more. One with an older version can take the one on screen, once it is known to be of this source. What is installed is known after the chart, and in steps, so the card is one release high whatever is in it: nothing below it moves. */
export function InstalledIn({ source, listing, version, name, cluster, origin: { standing, isChosen, choose }, release: pageOf, upgrade }: InstalledProps) {
  const [fault, setFault] = useState<string>();
  const title = cluster ? `Installed in ${cluster}` : 'Installed in', versions = readyIn(listing), chart = conditionOf(name) ?? '';
  const everywhere = <Link to={{ page: ALL_RELEASES_PAGE, params: { chart } }}>All clusters</Link>, { installs, releases: found } = versions ?? { installs: 'unknown', releases: [] }, releases = [...found].sort(byName), [release] = releases;
  // Each line gives its words the room that its own controls leave.
  const lines = (name: ReactNode, facts?: ReactNode, deeds?: ReactNode, links: ReactNode = everywhere) => <><div><span className={styles.ringed}>{name}</span><span className={styles.chips}>{deeds}</span></div><div><Text tone="muted" variant="caption">{facts}</Text><span>{links}</span></div></>;
  const row = () => {
    if (!versions && listing?.state !== 'failed') return lines(<Text tone="muted">Reading releases</Text>);
    // Only a full answer can say that it is not installed.
    if (installs === 'unknown' || (installs === 'partial' && !release)) return lines(<Unknown word why="Releases not read" />, undefined, undefined, <Link to={{ page: ALL_RELEASES_PAGE }}>Open releases</Link>);
    if (!release) return lines(<Text tone="muted">Not installed</Text>);
    const keep = (on: boolean) => { setFault(undefined); void choose(release, on).then(setFault); };
    const stand = standing(release), ours = stand === 'ours', word = typeof stand === 'object' ? stand.word : undefined, chosen = isChosen(release), older = upgrade !== undefined && stand !== undefined && isOlder(release, version);
    return lines(pageOf ? <Link to={pageOf(release)}>{release.name}</Link> : release.name, `${release.version} · ${release.namespace}`, <>
      {chosen ? <Chip size="small" tone="info">Chosen</Chip> : word && <Badge icon="circle-help" label={word} focusable={false} />}
      {chosen && <IconButton icon="undo" size="row" label="Forget choice" onClick={() => { keep(false); }} />}
      {older && (ours ? <Pressing charts={[{ source, name, version }]}><Link to={upgrade(release)} label={`Upgrade ${release.name}…`}>Upgrade…</Link></Pressing> : <Button size="row" variant="ghost" onClick={() => { keep(true); }}>Use source</Button>)}
    </>, <>{releases.length > 1 && <><Link to={{ page: ALL_RELEASES_PAGE, params: { chart, ...(cluster ? { cluster: conditionOf(cluster) ?? '' } : {}) } }} label={`${releases.length - 1} more in ${cluster ?? 'this cluster'}`}>{`+${releases.length - 1}`}</Link> · </>}{everywhere}</>);
  };
  return <SectionCard title={title} count={installs === 'unknown' ? undefined : releases.length} meta={installs === 'partial' ? 'Partial' : undefined}>
    {fault !== undefined && <Notice tone="error" live="status" title={fault} />}
    <ul className={styles.installed} aria-label="Installed in"><li>{row()}</li></ul>
  </SectionCard>;
}

export function Readme({ asking, label, contents, listing, published, now, act: { origin, release }, cluster, upgrade, children }: { /** What stands above the text. */ readonly children?: ReactNode; readonly act: ChartAct; readonly cluster: string | undefined; readonly upgrade: ChartAct['upgrade']; readonly asking: Asking; readonly label: string; readonly contents: Contents; readonly listing: Answer<ChartVersions> | undefined; readonly published?: string | undefined; readonly now: string }) {
  const readme = contents.files.find(({ kind }) => kind === 'readme'), { answer, again } = useFile(asking, readme?.state === 'text' ? readme.path : undefined);
  const outline = useMarkdownOutline();
  return <DocumentLayout label={`Page of ${asking.chart.name}`} outline={outline} facts={isRoomy => <>
    <InstalledIn source={asking.chart.source} listing={listing} version={asking.version} name={asking.chart.name} cluster={cluster} origin={origin} release={release} upgrade={upgrade} />
    <About asking={asking} contents={contents} published={published} now={now} open={isRoomy} />
    <Package contents={contents} source={asking.chart.source} label={label} open={isRoomy} />
  </>}>
    <Stack gap={16}>
      {children}
      {!readme ? <EmptyState compact icon="file-text" title="No readme" /> : readme.state !== 'text' ? <EmptyState compact icon="file-text" title={readme.state === 'large' ? 'Readme too large' : 'Readme not readable'} />
        : answer?.state === 'ready' ? <ReadmeText name={asking.chart.name} uri={`helm-chart:/${asking.chart.source}/${asking.chart.name}/${asking.version}/${readme.path}`} text={answer.value} outline={outline} />
        : answer?.state === 'failed' ? <Fault refused={answer.refused} source={asking.chart.source} retry={again} /> : <LoadingBody label="Readme" columns={1} />}
    </Stack>
  </DocumentLayout>;
}
