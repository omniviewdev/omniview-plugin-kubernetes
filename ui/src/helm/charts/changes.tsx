import { Button, Chip, IconButton, Link, ResourceGlyph, SectionCard, Status, Text, tip } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import type { ObjectGlyph, ReleaseName } from '../views/facts';
import { glyphOf } from '../views/objects';
import { grantWord, some } from '../views/operations';
import { Unknown } from '../views/parts';
import { plural } from '../views/words';

import type { Answer, Asking } from './ask';
import styles from './charts.module.css';
import { Data, Reaches, Requests, useOutline, whyNot } from './gets';
import { chartTarget, type ChartRef, type Fits, type KindChange, type Loss, type Losses, type Outline, type UpgradeChange } from './model';
import { called, isLoud, looksSame, type Fact } from './outlines';
import { Fault } from './parts';

// Versions of a chart beside each other, each with what it makes. Only what differs has a row.

type Column = { readonly version: string; readonly chart: ChartRef; readonly fits: Fits | undefined; readonly answer: Answer<Outline> | undefined; readonly again: () => void };
/** `draw`: the cell of a column. */
type Row = { readonly label: string; readonly draw: (at: number) => ReactNode };
const SHOWN = 8;

/** What is new and what is gone of a kind. The chip leads to its first template, in the version that has it. */
function Kinds({ kinds, objectGlyph, from, to }: { readonly objectGlyph: ObjectGlyph; readonly kinds: readonly KindChange[]; readonly from: Column; readonly to: Column }) {
  const [all, showAll] = useState(false), shown = all ? kinds : kinds.slice(0, SHOWN);
  return <>{shown.map(({ kind, group, file, added, gone, names }) => {
    const { chart, version } = added ? to : from, more = added + gone - names.length;
    return <span key={`${group}/${kind}`} className={styles.chips} {...tip([...names.map(called), ...(more > 0 ? [`+${more} more`] : [])].join(', '))}><Chip size="small" tone="muted">{[added && `+${added}`, gone && `−${gone}`].filter(Boolean).join(' ')}</Chip><ResourceGlyph {...glyphOf({ objectGlyph }, { group, kind })} size={16} decorative /><Link to={chartTarget({ ...chart, version }, { tab: 'templates', file })}>{kind}</Link></span>;
  })}{shown.length < kinds.length && <Button size="row" variant="ghost" onClick={() => { showAll(true); }}>{`+${plural(kinds.length - shown.length, 'kind')}`}</Button>}</>;
}
export const Cells = ({ children }: { readonly children: ReactNode }) => <span className={styles.facts}>{children}</span>;
export const Stand = ({ outline, again }: { readonly outline: Outline; readonly again: () => void }) => <Cells><Status role="attention">{whyNot(outline)}</Status>{outline.needs.length > 0 && <Text tone="muted">{some(outline.needs, 3)}</Text>}{outline.limit === 'time' && <IconButton icon="refresh" size="row" label="Render again" onClick={again} />}</Cells>;

const More = ({ count }: { readonly count: number }) => count > SHOWN && <Text tone="muted">{`+${count - SHOWN} more`}</Text>;
const CRD = 'CustomResourceDefinition', short: Readonly<Record<string, string>> = { PersistentVolumeClaim: 'Claim', [CRD]: 'CRD' };
const nameOf = ({ kind, name }: Pick<Loss, 'kind' | 'name'>) => `${short[kind] ?? kind} ${called(name)}`;
const lossOf = (loss: Loss) => nameOf(loss).trim() + (loss.claims ? ` · ${plural(loss.claims, 'claim')}` : '') + (loss.asks ? ' · Asks the cluster' : '');
const Lost = ({ losses: { count, items }, role }: { readonly losses: Losses; readonly role: 'error' | 'attention' }) => <>{items.slice(0, SHOWN).map(loss => <Status key={lossOf(loss)} role={role}>{lossOf(loss)}</Status>)}<More count={count} /></>;
const notCompared = 'The objects could not be compared';
/** Where both versions rendered and the plugin could not compare them. */
const none: Losses = { count: 0, items: [] }, silent: UpgradeChange = { partial: true, kinds: [], changed: 0, same: [], deleted: none, unknown: none, left: none, fixed: { count: 0, items: [] }, rights: [], notInstalled: 0, notUpdated: 0, asks: false };
/** What nobody can undo. An object that goes and that no rule knows is named as well. */
const goes = ({ deleted }: UpgradeChange) => deleted.count, unclear = ({ unknown }: UpgradeChange) => unknown.items.filter(({ asks }) => !asks), asked = ({ unknown }: UpgradeChange) => unknown.items.filter(({ asks }) => asks), stays = ({ left }: UpgradeChange) => left.count;
const Open = ({ items, why }: { readonly items: readonly Loss[]; readonly why: string }) => <>{items.slice(0, SHOWN).map(loss => <span key={lossOf(loss)} className={styles.chips}><Text>{lossOf(loss)}</Text><Unknown word why={why} /></span>)}<More count={items.length} /></>;
const Deleted = ({ change, change: { partial, deleted, own } }: { readonly change: UpgradeChange }) => <Cells>{partial && <Unknown word why={notCompared} />}<Lost losses={deleted} role="error" />
  <Open items={unclear(change)} why="May delete data" /><Named own={own} count={goes} role="error" what="deleted" />
  {own?.change.partial && <span className={styles.chips}><Text>{`Named ${own.name}`}</Text><Unknown word why={notCompared} /></span>}{own && unclear(own.change).length > unclear(change).length && <span className={styles.chips}><Text>{`Named ${own.name}: ${unclear(own.change).length}`}</Text><Unknown word why="May delete data" /></span>}</Cells>;
/** At what an upgrade fails, because Kubernetes lets nobody change it. */
const Fixed = ({ change: { fixed: { count, items: all }, notInstalled, notUpdated } }: { readonly change: UpgradeChange }) => {
  const free = all.filter(({ parts }) => parts.includes('owner')), items = all.filter(({ parts }) => !parts.includes('owner')), crds = free.filter(({ kind }) => kind === CRD), others = free.filter(({ kind }) => kind !== CRD);
  // Helm takes nothing that it did not make as a part of the release.
  return <Cells>{crds.length > 0 && <span {...tip(some(crds.map(({ name }) => name), 8))}><Status role="error">Upgrade fails · CRDs owned by nobody</Status></span>}{others.slice(0, SHOWN).map(item => <Status key={nameOf(item)} role="error">{`Upgrade fails · ${nameOf(item)} owned by nobody`}</Status>)}
    {items.slice(0, SHOWN).map(item => <span key={nameOf(item)} className={styles.chips} {...tip(`Changed: ${item.parts.join(', ')}`)}><Status role="attention">{`Needs a new ${nameOf(item)}`}</Status>{item.loses && <Status role="error">Deletes its claims</Status>}</span>)}<More count={count - free.length} />
    {notInstalled > 0 && <Status role="attention">{`Not installed · ${plural(notInstalled, 'CRD')}`}</Status>}{notUpdated > 0 && <Status role="attention">{`Not updated · ${plural(notUpdated, 'CRD')}`}</Status>}</Cells>;
};
/** A release that is called like its chart, where that changes what happens. */
const Named = ({ own, count, role, what }: { readonly own: UpgradeChange['own']; readonly count: (change: UpgradeChange) => number; readonly role: 'error' | 'attention'; readonly what: string }) => own && count(own.change) > 0 && <Status role={role}>{`Named ${own.name}: ${count(own.change)} ${what}`}</Status>;
/** Rights that have the word of one before, for another account or in another place. */
const widened = (before: Outline, rights: UpgradeChange['rights'] = []) => before.grants.filter(grant => rights.some(right => right.grant === grant));
const Rights = ({ rights, before }: { readonly rights: UpgradeChange['rights']; readonly before: Outline }) => <>{widened(before, rights).map(grant => {
  const [{ where, who }] = rights.filter(right => right.grant === grant);
  return <Chip key={grant} size="small" tone="warning" tip={`${who.replace('/', ' ')} · ${where === '' ? 'All namespaces' : where}`}>{`+ ${grantWord(grant)}`}</Chip>;
})}</>;

function rowsOf(columns: readonly Column[], objectGlyph: ObjectGlyph): { readonly rows: readonly Row[]; readonly same: readonly string[] } {
  const outlines = columns.map(({ answer }) => answer?.state === 'ready' ? answer.value : undefined), told = outlines.filter(outline => outline !== undefined), rows: Row[] = [], same: string[] = [];
  // Whoever is not read yet is neither the same nor another one.
  const all = told.length === columns.length;
  const stated = (label: string, text: (outline: Outline) => string | undefined, none: string, unfit?: (at: number) => boolean) => {
    if (all && !columns.some((_, at) => unfit?.(at)) && told.every(outline => text(outline) === text(told[0]))) { if (text(told[0]) !== undefined || none === 'Any') same.push(label); return; }
    if (told.length) rows.push({ label, draw: at => { const outline = outlines[at]; return outline && (unfit?.(at) ? <Status role="error">{text(outline) ?? 'Does not fit'}</Status> : text(outline) ?? <Text tone="muted">{none}</Text>); } });
  };
  stated('App', ({ app }) => app, 'Not stated'); stated('Kubernetes', ({ allows }) => allows, 'Any', at => columns[at].fits === 'no');
  const rendered = told.filter(({ state }) => state === 'ready'), whole = rendered.length === columns.length;
  // The plugin compares each version with the one before it.
  const changes = columns.map((_, at) => whole && at > 0 ? outlines[at]?.change ?? silent : undefined), are = (label: string) => whole && changes.slice(1).every(change => change?.same.includes(label));
  // What goes, stays behind or fails is of the objects too, and so is what the cluster decides.
  const moved = (change: UpgradeChange): boolean => change.asks || change.partial || goes(change) + stays(change) + change.unknown.items.length + change.fixed.count + change.notInstalled + change.notUpdated > 0 || (change.own !== undefined && moved(change.own.change));
  if (are('Objects') && !changes.some(change => change && moved(change))) same.push('Objects');
  else if (told.length) rows.push({ label: 'Objects', draw: at => {
    const outline = outlines[at], change = changes[at];
    return outline && (outline.state !== 'ready' ? <Stand outline={outline} again={columns[at].again} /> : <Cells>{outline.objects}{change?.partial && <Unknown word why={notCompared} />}{change === silent && <IconButton icon="refresh" size="row" label="Compare again" onClick={columns[at].again} />}{change && <Kinds objectGlyph={objectGlyph} kinds={change.kinds} from={columns[at - 1]} to={columns[at]} />}{change && change.changed > 0 && <Text tone="muted">{`${change.changed} changed`}</Text>}{change?.asks && <Text tone="muted">Asks the cluster</Text>}</Cells>);
  } });
  if (!whole) return { rows, same };
  const add = (label: string, has: (change: UpgradeChange) => boolean, draw: (change: UpgradeChange) => ReactNode) => { if (changes.some(change => change && has(change))) rows.push({ label, draw: at => { const change = changes[at]; return change && draw(change); } }); };
  add('Upgrade', ({ fixed, notInstalled, notUpdated }) => fixed.count + notInstalled + notUpdated > 0, change => <Fixed change={change} />);
  add('Deleted', change => change.partial || goes(change) + unclear(change).length + (change.own ? goes(change.own.change) + unclear(change.own.change).length + Number(change.own.change.partial) : 0) > 0, change => <Deleted change={change} />);
  add('Left behind', ({ left, own }) => left.count + (own ? stays(own.change) : 0) > 0, change => <Cells><Lost losses={change.left} role="attention" /><Named own={change.own} count={stays} role="attention" what="left behind" /></Cells>);
  // What only the cluster decides is no word that something goes.
  add('Not known', change => asked(change).length > 0, change => <Cells><Open items={asked(change)} why="Cluster decides" /></Cells>);
  const drawn: Readonly<Record<Fact, (outline: Outline, at: number) => ReactNode>> = {
    Data: ({ data }) => <Data data={data} />, Requests: ({ requests }) => <Requests requests={requests} />,
    Reach: (outline, at) => <><Reaches outline={outline} />{changes[at] && <Rights rights={changes[at].rights} before={rendered[at - 1]} />}</>,
    Images: ({ images }, at) => { const before = rendered[at - 1]?.images, other = before ? images.filter(image => !before.includes(image)).length : 0; return <Cells>{images.length}{other > 0 && <Chip size="small" tone="muted">{`${other} changed`}</Chip>}</Cells>; },
  };
  for (const [label, draw] of Object.entries(drawn) as [Fact, (typeof drawn)[Fact]][]) {
    if (are(label) && !rendered.some(isLoud[label])) same.push(label);
    // Two texts can be the same where what they stand for is not.
    else rows.push({ label, draw: at => <Cells>{draw(rendered[at], at)}{at > 0 && !are(label) && looksSame(label, rendered[at - 1], rendered[at]) && !(label === 'Reach' && widened(rendered[at - 1], changes[at]?.rights).length) && <Text tone="muted">Changed</Text>}</Cells> });
  }
  return { rows, same };
}

/** `release`: the one that has the version before, where it is known. Its name decides over the names of its objects. */
export function WhatChanges({ asking, objectGlyph, from, fitsOf, release }: { readonly asking: Asking; readonly objectGlyph: ObjectGlyph; readonly from: string; /** Whether the cluster is one that a version allows. */ readonly fitsOf: (version: string) => Fits | undefined; readonly release?: ReleaseName | undefined }) {
  const { chart, version } = asking, before = useOutline({ ...asking, version: from, digest: undefined });
  // Without the version before there is nothing to compare with, and that is no fault of this one.
  const after = useOutline(asking, before.answer?.state === 'failed' ? undefined : from, release);
  const columns: readonly Column[] = [{ version: from, chart, fits: fitsOf(from), ...before }, { version, chart, fits: fitsOf(version), ...after }], { rows, same } = rowsOf(columns, objectGlyph);
  const kubes = [...new Set(columns.flatMap(({ answer }) => answer?.state === 'ready' && answer.value.kube ? [answer.value.kube.replace(/^v/, '')] : []))];
  return <SectionCard title="What changes" meta={['Default values', ...(release ? [`Release ${release.name}`] : []), ...(kubes.length ? [`Kubernetes ${kubes.join(' → ')}`] : [])].join(' · ')} pad>
    <table className={styles.versus} aria-label="What changes">
      <thead><tr><td />{columns.map(({ version: of }) => <th key={of} scope="col">{of}</th>)}</tr></thead>
      <tbody>
        {columns.some(({ answer }) => answer?.state !== 'ready') && <tr><td />{columns.map(({ version: of, answer, again }) => <td key={of}>{answer?.state === 'failed' ? <Fault refused={answer.refused} source={chart.source} retry={again} /> : answer?.state !== 'ready' && <Status role="progress">Reading</Status>}</td>)}</tr>}
        {rows.map(({ label, draw }) => <tr key={label}><th scope="row">{label}</th>{columns.map(({ version: of }, at) => <td key={of}>{draw(at)}</td>)}</tr>)}
      </tbody>
    </table>
    {same.length > 0 && <div className={styles.alike}>{`Same: ${same.join(', ')}`}</div>}
  </SectionCard>;
}
