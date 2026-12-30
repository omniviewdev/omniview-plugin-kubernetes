import { Button, Chip, ChipRow, IconButton, KeyValue, Link, LoadingBody, ResourceGlyph, SectionCard, Status, Text, tip, type ChipRowItem } from '@omniviewdev/kit';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';

import type { ObjectGlyph } from '../contribution';
import { glyphOf } from '../views/objects';
import { grantWord, some } from '../views/operations';
import type { ReleaseName } from '../views/facts';
import { Unknown } from '../views/parts';
import { Reach } from '../views/reach';
import { plural } from '../views/words';

import { useAnswer, type Asking } from './ask';
import styles from './charts.module.css';
import { chartTarget, outlineOf, type Outline } from './model';
import { Fault } from './parts';

// What a chart makes with its own values. The plugin renders it. No cluster is asked, so this is what the chart says and not what one of them will do with it.

const SHOWN = 4;
const short = (value: number) => String(Math.round(value * 10) / 10);
/** A size as Kubernetes writes it. */
export function sizeOf(bytes: number): string {
  const units = ['', ' Ki', ' Mi', ' Gi', ' Ti', ' Pi'], step = bytes < 1 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  return `${short(bytes / 1024 ** step)}${units[step]}`;
}
const askOf = (cpu: number, memory: number) => [cpu > 0 && `${cpu % 1000 ? `${cpu}m` : cpu / 1000} CPU`, memory > 0 && sizeOf(memory)].filter(Boolean).join(' · ');

const elsewhere = { existing: 'Needs a claim', server: 'On a server', node: 'On the node' } as const;
const textItem = (label: string, muted = false): ChipRowItem => ({ key: label, label, node: <Text tone={muted ? 'muted' : undefined}>{label}</Text> });
const warnItem = (label: string, says?: string): ChipRowItem => ({ key: label, label, node: <Chip size="small" tone="warning" tip={says}>{label}</Chip> });
const unknownItem = (why: string): ChipRowItem => ({ key: 'unknown', label: `Unknown. ${why}`, node: <Unknown word why={why} /> });
const InLines = ({ items }: { readonly items: readonly ChipRowItem[] }) => <span className={styles.facts}>{items.map(({ key, node }) => <Fragment key={key}>{node}</Fragment>)}</span>;

function dataItems({ places, claims, bytes, unsized, kept }: Outline['data']): readonly ChipRowItem[] {
  if (!places.length) return [textItem('None', true)];
  return [
    ...(!places.includes('claims') ? [] : [
      ...(bytes > 0 ? [textItem(sizeOf(bytes)), textItem(plural(claims, 'claim'), true)] : [textItem(plural(claims, 'claim'))]),
      ...(unsized > 0 && bytes > 0 ? [{ key: 'unsized', label: `${unsized} without size`, node: <Chip size="small" tone="muted">{`${unsized} without size`}</Chip> }] : []),
      ...(claims > kept ? [warnItem(kept ? `${claims - kept} deleted on uninstall` : 'Deleted on uninstall')] : []),
    ]),
    ...(['existing', 'server', 'node'] as const).filter(place => places.includes(place)).map(place => warnItem(elsewhere[place])),
    ...(places.includes('unknown') ? [unknownItem('Data place unknown')] : []),
    // A scratch folder beside other data says nothing of that.
    ...(places.every(place => place === 'temporary') ? [textItem('Not kept', true)] : []),
  ];
}
export const Data = ({ data }: Pick<Outline, 'data'>) => <InLines items={dataItems(data)} />;

function requestItems({ cpu, memory, nodeCpu, nodeMemory, containers, bare, jobs }: Outline['requests']): readonly ChipRowItem[] {
  if (!containers) return [textItem(jobs ? 'Only Jobs' : 'No Pods', true)];
  const all = askOf(cpu, memory), node = askOf(nodeCpu, nodeMemory);
  if (!all && !node) return [{ key: 'none', label: 'Not set', node: <Status role="attention">Not set</Status> }];
  return [...(all ? [textItem(all)] : []), ...(node ? [textItem(`${all ? '+ ' : ''}${node} per node`)] : []), ...(bare > 0 ? [warnItem(`${bare} of ${containers} not set`)] : [])];
}
export const Requests = ({ requests }: Pick<Outline, 'requests'>) => <InLines items={requestItems(requests)} />;

/** How far the objects reach. What is not known is said, and nothing here is a good mark: with other values it can be more. */
function reachItems({ cluster, others, grants, unknown, strange }: Outline): readonly ChipRowItem[] {
  const why = [strange.length && `Unknown reach: ${some(strange, 4)}`, unknown && 'Role not read'].filter(Boolean).join('. ');
  return [
    ...others.slice(0, 2).map(({ name, count }) => warnItem(`+${count} in ${name}`)),
    ...(others.length > 2 ? [warnItem(`+${others.length - 2} namespaces`, some(others.slice(2).map(({ name }) => name), 8))] : []),
    ...(cluster > 0 || grants.length > 0 ? [{ key: 'reach', label: [...(cluster > 0 ? ['Cluster-wide'] : []), ...grants.map(grantWord)].join(', '), node: <Reach reach={{ everywhere: cluster > 0, others: false, grants, to: [] }} /> }] : []),
    ...(why ? [unknownItem(why)] : []),
    ...(!why && !cluster && !others.length && !grants.length ? [textItem('Own namespace')] : []),
  ];
}
export const Reaches = ({ outline }: { readonly outline: Outline }) => <InLines items={reachItems(outline)} />;

function Gets({ outline, asking: { chart, version }, objectGlyph }: { readonly outline: Outline; readonly asking: Asking; readonly objectGlyph: ObjectGlyph }) {
  const { objects, kinds, data, requests, images } = outline;
  const [all, showAll] = useState(false), [every, showEvery] = useState(false), shown = all ? kinds : kinds.slice(0, SHOWN), box = useRef<HTMLDivElement>(null);
  // The button that a person pressed is gone, so the focus goes to the first thing that came.
  useEffect(() => { if (all) box.current?.querySelectorAll<HTMLElement>('li a')[SHOWN]?.focus(); }, [all]);
  useEffect(() => { if (every) box.current?.querySelectorAll<HTMLElement>('[data-image]')[1]?.focus(); }, [every]);
  return <div ref={box} className={styles.gets}>
    <div className={styles.kinds}>
      <div className={styles.objects}><span><b>{objects}</b>{objects === 1 ? ' object' : ' objects'}</span>
        {shown.length < kinds.length && <Button size="row" variant="ghost" onClick={() => { showAll(true); }}>{`+${plural(kinds.length - shown.length, 'kind')}`}</Button>}</div>
      <ul aria-label="Kinds">{shown.map(({ kind, group, count, file }) => <li key={`${group}/${kind}`} {...tip(kind)}>
        <ResourceGlyph {...glyphOf({ objectGlyph }, { group, kind })} size={16} decorative /><Link to={chartTarget({ ...chart, version }, { tab: 'templates', file })}>{kind}</Link><b>{count}</b>
      </li>)}</ul>
    </div>
    <KeyValue labelWidth={96} rows={[
      { label: 'Data', value: <ChipRow items={dataItems(data)} /> }, { label: 'Requests', value: <ChipRow items={requestItems(requests)} /> },
      { label: 'Reach', value: <ChipRow items={reachItems(outline)} /> },
      { label: 'Images', value: !images.length ? <Text tone="muted">None</Text> : <span className={styles.images} data-all={every || undefined}>{(every ? images : images.slice(0, 1)).map(image => <code key={image} data-image="" tabIndex={every ? -1 : undefined} className={styles.mono} {...tip(image)}>{image}</code>)}
        {/* The tab of the images has those of the default values alone, and these are of what is rendered. */}
        {!every && images.length > 1 && <Button size="row" variant="ghost" onClick={() => { showEvery(true); }}>{`+${plural(images.length - 1, 'image')}`}</Button>}</span> },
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
    <div className={styles.what}><div className={styles.held} aria-busy={!answer || answer.state === 'reading' || undefined}>
      {answer?.state === 'failed' ? <Fault refused={answer.refused} source={source} retry={again} />
        : !outline ? <LoadingBody label="What you get" columns={2} />
        : outline.state === 'ready' ? <Gets outline={outline} asking={asking} objectGlyph={objectGlyph} />
        : outline.state === 'needsValues' ? <span className={styles.facts}><Status role="attention">Needs values</Status>{outline.needs.map(path => <Link key={path} to={chartTarget({ ...chart, version }, { tab: 'values', field: path })}><code className={styles.mono}>{path}</code></Link>)}{!outline.needs.length && at}</span>
        : <span className={styles.facts}><Status role="attention">{whyNot(outline)}</Status>{at}{outline.limit !== 'size' && retry}</span>}
    </div></div>
  </SectionCard>;
}
