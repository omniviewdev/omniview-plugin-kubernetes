import { Button, Chip, IconButton, KeyValue, Link, LoadingBody, ResourceGlyph, SectionCard, Status, Text, tip } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import type { ObjectGlyph } from '../contribution';
import { glyphOf } from '../views/objects';
import { some } from '../views/operations';
import type { ReleaseName } from '../views/facts';
import { Unknown } from '../views/parts';
import { Reach } from '../views/reach';
import { plural } from '../views/words';

import { useAnswer, type Asking } from './ask';
import styles from './charts.module.css';
import { chartTarget, outlineOf, type Outline } from './model';
import { Fault } from './parts';

// What a chart makes with its own values. The plugin renders it. No cluster is asked, so this is what the chart says and not what one of them will do with it.

const SHOWN = 8, IMAGES = 3;
const short = (value: number) => String(Math.round(value * 10) / 10);
/** A size as Kubernetes writes it. */
export function sizeOf(bytes: number): string {
  const units = ['', ' Ki', ' Mi', ' Gi', ' Ti', ' Pi'], step = bytes < 1 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  return `${short(bytes / 1024 ** step)}${units[step]}`;
}
const askOf = (cpu: number, memory: number) => [cpu > 0 && `${cpu % 1000 ? `${cpu}m` : cpu / 1000} CPU`, memory > 0 && sizeOf(memory)].filter(Boolean).join(' · ');

const elsewhere = { existing: 'Needs a claim', server: 'On a server', node: 'On the node' } as const;
export function Data({ data: { places, claims, bytes, unsized, kept } }: Pick<Outline, 'data'>) {
  if (!places.length) return <Text tone="muted">None</Text>;
  // A scratch folder beside other data says nothing of that.
  const lost = places.every(place => place === 'temporary');
  return <span className={styles.facts}>
    {places.includes('claims') && <><Text>{bytes > 0 ? sizeOf(bytes) : plural(claims, 'claim')}</Text>{bytes > 0 && <Text tone="muted">{plural(claims, 'claim')}</Text>}{unsized > 0 && bytes > 0 && <Chip size="small" tone="muted">{`${unsized} without size`}</Chip>}
      {claims > kept && <Chip size="small" tone="warning">{kept ? `${claims - kept} deleted on uninstall` : 'Deleted on uninstall'}</Chip>}</>}
    {(['existing', 'server', 'node'] as const).filter(place => places.includes(place)).map(place => <Chip key={place} size="small" tone="warning">{elsewhere[place]}</Chip>)}
    {places.includes('unknown') && <Unknown word why="Data place unknown" />}
    {lost && <Text tone="muted">Not kept</Text>}
  </span>;
}
export function Requests({ requests: { cpu, memory, nodeCpu, nodeMemory, containers, bare, jobs } }: Pick<Outline, 'requests'>) {
  if (!containers) return <Text tone="muted">{jobs ? 'Only Jobs' : 'No Pods'}</Text>;
  const all = askOf(cpu, memory), node = askOf(nodeCpu, nodeMemory);
  if (!all && !node) return <Status role="attention">Not set</Status>;
  return <span className={styles.facts}>{all && <Text>{all}</Text>}{node && <Text>{`${all ? '+ ' : ''}${node} per node`}</Text>}{bare > 0 && <Chip size="small" tone="warning">{`${bare} of ${containers} not set`}</Chip>}</span>;
}

/** How far the objects reach. What is not known is said, and nothing here is a good mark: with other values it can be more. */
export function Reaches({ outline: { cluster, others, grants, unknown, strange } }: { readonly outline: Outline }) {
  const why = [strange.length && `Unknown reach: ${some(strange, 4)}`, unknown && 'Role not read'].filter(Boolean).join('. ');
  return <span className={styles.facts}>
    {others.slice(0, 2).map(({ name, count }) => <Chip key={name} size="small" tone="warning">{`+${count} in ${name}`}</Chip>)}
    {others.length > 2 && <Chip size="small" tone="warning" tip={some(others.slice(2).map(({ name }) => name), 8)}>{`+${others.length - 2} namespaces`}</Chip>}
    {(cluster > 0 || grants.length > 0) && <Reach reach={{ everywhere: cluster > 0, others: false, grants, to: [] }} />}
    {why && <Unknown word why={why} />}
    {!why && !cluster && !others.length && !grants.length && <Text>Own namespace</Text>}
  </span>;
}

function Gets({ outline, asking: { chart, version }, objectGlyph }: { readonly outline: Outline; readonly asking: Asking; readonly objectGlyph: ObjectGlyph }) {
  const { objects, kinds, data, requests, images } = outline;
  const [all, showAll] = useState(false), [every, showEvery] = useState(false), shown = all ? kinds : kinds.slice(0, SHOWN), some = every ? images : images.slice(0, IMAGES);
  return <div className={styles.gets}>
    <div className={styles.kinds}>
      <div className={styles.objects}><b>{objects}</b>{objects === 1 ? ' object' : ' objects'}</div>
      <ul aria-label="Kinds">{shown.map(({ kind, group, count, file }) => <li key={`${group}/${kind}`} {...tip(kind)}>
        <ResourceGlyph {...glyphOf({ objectGlyph }, { group, kind })} size={16} decorative /><Link to={chartTarget({ ...chart, version }, { tab: 'templates', file })}>{kind}</Link><b>{count}</b>
      </li>)}</ul>
      {shown.length < kinds.length && <Button size="row" variant="ghost" onClick={() => { showAll(true); }}>{`+${plural(kinds.length - shown.length, 'kind')}`}</Button>}
    </div>
    <KeyValue labelWidth={96} rows={[
      { label: 'Data', value: <Data data={data} /> }, { label: 'Requests', value: <Requests requests={requests} /> },
      { label: 'Reach', value: <Reaches outline={outline} /> },
      { label: 'Images', value: images.length ? <span className={styles.images}>{some.map(image => <code key={image} className={styles.mono}>{image}</code>)}{some.length < images.length && <Button size="row" variant="ghost" onClick={() => { showEvery(true); }}>{`+${plural(images.length - some.length, 'image')}`}</Button>}</span> : <Text tone="muted">None</Text> },
    ]} />
  </div>;
}

/** The state of a chart that is not rendered. */
export const whyNot = ({ state, limit }: Outline) => state === 'needsValues' ? 'Needs values' : limit === 'size' ? 'Too large to render' : limit === 'time' ? 'Took too long' : 'Not rendered';

/** It names the Kubernetes that it is for, so it holds without a cluster too. */
const itself = (outline: Outline) => outline;
/** What one version makes. `from`: for a release that has this version, and what the upgrade does. `release`: that one, where it is known. */
export function useOutline({ plugin, charts, chart: { source, mark, name }, version, digest }: Asking, from?: string, release?: ReleaseName) {
  return useAnswer(plugin, charts, 'helm.charts.render', useMemo(() => ({ source, name, version, ...(mark ? { mark } : {}), ...(digest ? { digest } : {}), ...(from ? { from } : {}), ...(release ? { release: release.name, namespace: release.namespace } : {}) }), [source, name, version, mark, digest, from, release?.name, release?.namespace]), outlineOf, itself);
}

/** The card of a chart above its readme. Nothing waits for it. */
export function WhatYouGet({ asking, objectGlyph }: { readonly asking: Asking; readonly objectGlyph: ObjectGlyph }) {
  const { chart, version } = asking, { source } = chart, { answer, again } = useOutline(asking);
  const outline = answer?.state === 'ready' ? answer.value : undefined, retry = <IconButton icon="refresh" size="row" label="Render again" onClick={again} />;
  const at = outline?.where && <Link to={chartTarget({ ...chart, version }, { tab: 'templates', file: outline.where })}>{outline.where}</Link>;
  return <SectionCard title="What you get" meta={outline?.state === 'ready' ? ['Default values', `Kubernetes ${outline.kube.replace(/^v/, '')}${asking.charts.kube || asking.charts.about === undefined ? '' : ', cluster not known'}`, outline.looks && 'Asks the cluster'].filter(Boolean).join(' · ') : undefined} pad>
    <div className={styles.held} aria-busy={!answer || answer.state === 'reading' || undefined}>
      {answer?.state === 'failed' ? <Fault refused={answer.refused} source={source} retry={again} />
        : !outline ? <LoadingBody label="What you get" columns={2} />
        : outline.state === 'ready' ? <Gets outline={outline} asking={asking} objectGlyph={objectGlyph} />
        : outline.state === 'needsValues' ? <span className={styles.facts}><Status role="attention">Needs values</Status>{outline.needs.map(path => <Link key={path} to={chartTarget({ ...chart, version }, { tab: 'values', field: path })}><code className={styles.mono}>{path}</code></Link>)}{!outline.needs.length && at}</span>
        : <span className={styles.facts}><Status role="attention">{whyNot(outline)}</Status>{at}{outline.limit !== 'size' && retry}</span>}
    </div>
  </SectionCard>;
}
