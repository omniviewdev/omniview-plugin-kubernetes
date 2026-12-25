import { Badge, Button, CodeEditor, KeyValue, Link, ListRows, Markdown, EmptyState, LoadingBody, SectionCard, Stack, Status, Text, type KeyValueRow } from '@omniviewdev/kit';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { RELEASES_PAGE, releaseTarget } from '../releases';
import { copy } from '../useRelease';
import { FactsCard, Unread, When } from '../views/parts';

import { useFile, type Asking } from './ask';
import styles from './charts.module.css';
import { partsOf, type ReadmePart } from './markdown';
import { chartTarget, type ChartVersions, type Contents } from './model';
import { Copied, Fault } from './parts';

const bare = (address: string) => address.replace(/^https?:\/\//, '').replace(/\/$/, '');
const provenance = { unsigned: 'Not signed', notVerified: 'Signed, not verified', notChecked: 'Unknown' } as const;

function About({ asking: { chart, version }, contents, published, now }: { readonly asking: Asking; readonly contents: Contents; readonly published?: string | undefined; readonly now: string }) {
  const { home, sources, maintainers, licence, licenceFile, kube } = contents, places = [...new Set([...(home ? [home] : []), ...sources])];
  return <FactsCard title="About"><KeyValue labelWidth={96} rows={[
    { label: 'Published', value: published && <When at={published} now={now} /> },
    { label: 'Kubernetes', value: kube && <code className={styles.mono}>{kube}</code> },
    { label: 'Licence', value: licence ?? (licenceFile && <Link to={chartTarget({ ...chart, version }, { tab: 'templates', file: licenceFile })}>{licenceFile}</Link>) },
    { label: 'Maintainers', value: maintainers.length ? maintainers.map(({ name }) => name).join(', ') : undefined },
    ...places.slice(0, 4).map((address, index): KeyValueRow => ({ id: address, label: address === home ? 'Home' : index === 0 || (home && index === 1) ? 'Source' : '', value: <Copied text={address} label={bare(address)}>{bare(address)}</Copied> })),
  ]} /></FactsCard>;
}
/** What is known of the package itself. Nobody verified a signature, so nothing here is a verdict about who made it. */
const Package = ({ contents: { digest, stated, manifestDigest, provenance: signed } }: { readonly contents: Contents }) => <FactsCard title="Package"><KeyValue labelWidth={96} rows={[
  { label: 'Digest', value: stated ? <Status role="healthy">Matches source</Status> : <Status role="stopped">Not stated</Status> },
  { label: 'SHA-256', value: <Copied text={digest} label="digest"><code className={styles.mono}>{digest.replace('sha256:', '').slice(0, 16)}…</code></Copied> },
  ...(manifestDigest ? [{ label: 'Manifest', value: <Copied text={manifestDigest} label="manifest digest"><code className={styles.mono}>{manifestDigest.replace('sha256:', '').slice(0, 16)}…</code></Copied> }] : []),
  { label: 'Provenance', value: <Status role="stopped">{provenance[signed]}</Status> },
]} /></FactsCard>;

export function InstalledIn({ versions, version }: { readonly versions: ChartVersions | undefined; readonly version: string }) {
  if (!versions) return null;
  const { installs, releases } = versions, all = <Link to={{ page: RELEASES_PAGE }}>Open releases</Link>;
  if (installs === 'unknown') return <Unread title="Installed in" why="Releases not read">{all}</Unread>;
  return <SectionCard title="Installed in" count={releases.length} meta={installs === 'partial' ? 'Partial' : undefined}>{releases.length ? <ListRows label="Installed in" rows={[...releases].sort((a, b) => Number(b.listed) - Number(a.listed)).map(release => ({
    id: `${release.namespace}/${release.name}`, title: release.name, detail: release.namespace, to: releaseTarget(release), tip: release.listed ? undefined : 'Only the chart name is the same',
    meta: <span className={styles.chips}>{!release.listed && <Badge icon="circle-help" label="Same name only" focusable={false} />}{release.version === version ? <Text>{release.version}</Text> : release.version}</span> }))} />
    : <ListRows label="Installed in" rows={[{ id: 'none', title: <Text tone="muted">{installs === 'partial' ? 'None found' : 'Not installed'}</Text> }]} />}</SectionCard>;
}

/** The parts of a readme, each drawn in a task of its own, so that the window answers in between. */
function Drawn({ label, parts }: { readonly label: string; readonly parts: readonly ReadmePart[] }) {
  const [shown, show] = useState(1);
  useEffect(() => {
    if (shown >= parts.length) return;
    const next = setTimeout(() => { show(shown + 1); });
    return () => { clearTimeout(next); };
  }, [shown, parts]);
  return parts.slice(0, shown).map(({ kind, text }, at) => kind === 'text' ? <pre key={at} className={styles.written}>{text}</pre> : <Markdown key={at} label={at ? undefined : label} source={text} />);
}

/** The author of a chart writes the words of a link and its tip. A person sees the address instead, and gets that one. The host has no way for a plugin to open it. */
function useAddresses(root: RefObject<HTMLElement | null>, copied: (address: string) => void) {
  useEffect(() => {
    const place = root.current;
    if (!place) return;
    const links = () => { for (const link of place.querySelectorAll<HTMLAnchorElement>('a[href]')) if (link.dataset.ovTip !== link.href) link.dataset.ovTip = link.href; };
    const take = (event: Event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return;
      event.preventDefault();
      if (event.type === 'click') copied(link.href);
    };
    const drawn = new MutationObserver(links), ways = ['click', 'auxclick', 'contextmenu', 'dragstart'] as const;
    links();
    drawn.observe(place, { childList: true, subtree: true });
    for (const way of ways) place.addEventListener(way, take);
    return () => { drawn.disconnect(); for (const way of ways) place.removeEventListener(way, take); };
  }, [root, copied]);
}

/** The text of a stranger: the kit draws no HTML and loads no picture of it. */
function ReadmeText({ asking: { chart, version }, path, text }: { readonly asking: Asking; readonly path: string; readonly text: string }) {
  const { parts, rest } = useMemo(() => partsOf(text), [text]), root = useRef<HTMLDivElement>(null), [said, say] = useState<string>(), [whole, setWhole] = useState(false);
  useAddresses(root, useCallback((address: string) => { void copy(address).then(() => { say(`Copied ${address}`); }, () => { say('Copy failed'); }); }, []));
  const more = <Button size="compact" onClick={() => { setWhole(!whole); }}>{whole ? 'Show formatted' : 'Show all as text'}</Button>;
  // One element stays around both views, so that the links of the second are watched as those of the first.
  return <div ref={root}>
    {said && <div role="status" className={styles.said}><Status role="info">{said}</Status></div>}
    {whole ? <Stack gap={8}><Stack direction="row">{more}</Stack><div className={styles.document}><CodeEditor uri={`helm-chart:/${chart.source}/${chart.name}/${version}/${path}`} language="text" readOnly value={text} accessibleLabel={`Readme of ${chart.name}`} /></div></Stack>
      : <><Drawn key={text} label={`Readme of ${chart.name}`} parts={parts} />{rest && <Stack direction="row" align="center" gap={8}><Text tone="muted">Cut here</Text>{more}</Stack>}</>}
  </div>;
}

export function Readme({ asking, contents, versions, published, now }: { readonly asking: Asking; readonly contents: Contents; readonly versions: ChartVersions | undefined; readonly published?: string | undefined; readonly now: string }) {
  const readme = contents.files.find(({ kind }) => kind === 'readme'), { answer, again } = useFile(asking, readme?.state === 'text' ? readme.path : undefined);
  return <div className={styles.detail}>
    <div className={styles.prose}>
      {!readme ? <EmptyState compact icon="file-text" title="No readme" /> : readme.state !== 'text' ? <EmptyState compact icon="file-text" title={readme.state === 'large' ? 'Readme too large' : 'Readme not readable'} />
        : answer?.state === 'ready' ? <ReadmeText asking={asking} path={readme.path} text={answer.value} />
        : answer?.state === 'failed' ? <Fault refused={answer.refused} source={asking.chart.source} retry={again} /> : <LoadingBody label="Readme" columns={1} />}
    </div>
    <div className={styles.column}><InstalledIn versions={versions} version={asking.version} /><About asking={asking} contents={contents} published={published} now={now} /><Package contents={contents} /></div>
  </div>;
}
