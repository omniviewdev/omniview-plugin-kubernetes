import { Link, Text, type KeyValueRow } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { hooksOf } from './compared';
import { text, valueOf, type ChangeSet, type FieldChange, type ReleaseAct, type Revision, type Shown } from './facts';
import { shownText } from './objects';
import { Marks, Moved, Unknown } from './parts';
import { sentOf } from './stages';
import { amount, plural, rev } from './words';
import styles from './views.module.css';

// ---- Changes ----

const order = ['image', 'replicas', 'chart', 'app', 'port'];

const byWeight = ({ fields }: ChangeSet) => [...fields].sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));

/** Two tags of one image say which image once. */
function sidesOf({ field, from, to }: FieldChange): { readonly from: Shown; readonly to: Shown } {
  const [name, old] = field === 'image' && !from.masked ? splitImage(from.text) : [], [other, next] = !to.masked ? splitImage(to.text) : [];
  return old && next && name === other ? { from: text(`${name.slice(name.lastIndexOf('/') + 1)}:${old}`), to: text(next) } : { from, to };
}
const splitImage = (image: string) => /^(.*):([^:/@]+)$/.exec(image)?.slice(1) ?? [];
/** This many places of one kind stand in a list. The history has them all. */
const LISTED = 4;
function told(change: ChangeSet) {
  const sorted = byWeight(change);
  const shown = sorted.filter((item, index) => sorted.slice(0, index).filter(({ field }) => field === item.field).length < LISTED);
  return { shown, more: sorted.length - shown.length + (change.unlisted ?? 0) };
}

/** The names of the supplied values that differ, and how many more there are. */
function valuesOf(values: ChangeSet['values'], but: readonly string[] = []): ReactNode {
  const value = valueOf(values);
  if (!value) return <Unknown word why={values.state === 'unknown' ? values.reason : undefined} />;
  const names = value.names.map(({ name }) => name).filter(name => !but.includes(name)), more = value.settings - value.names.length;
  return [...names, ...(more > 0 ? [`+${more}`] : [])].join(', ');
}
/** `finished`: only then it is known what became of an object. */
function objectsOf(objects: NonNullable<ChangeSet['objects']>, finished = true): ReactNode {
  const value = valueOf(objects);
  if (!value) return <Unknown word why={objects.state === 'unknown' ? objects.reason : undefined} />;
  return <span className={styles.mark}>{finished ? <Marks added={value.added} changed={value.differs} removed={value.removed} /> : <Marks added={0} changed={value.added + value.differs + value.removed} removed={0} />}{hooksOf(value) > 0 && <Text tone="muted">{plural(hooksOf(value), 'hook')}</Text>}{value.unidentified && <Unknown why="Some not compared" />}</span>;
}
const isMoved = (objects: ChangeSet['objects']) => { const value = objects && valueOf(objects); return !!objects && (!value || value.unidentified || value.added + value.removed + value.differs + hooksOf(value) > 0); };

/** From one stored revision to another. Supplied values are named and never shown: nothing says which of them are secret. */
export function changeRows(change: ChangeSet, chart?: ReleaseAct['link']['chart']): KeyValueRow[] {
  const { values, objects } = change, { shown, more } = told(change);
  return [
    ...shown.map(item => ({ id: item.field === 'app' ? 'app' : item.label, label: item.label, value: <Moved {...sidesOf(item)}>{item.field === 'chart' && chart && !item.to.masked ? <Link to={chart(item.to.text)} label={`Chart ${item.to.text}`}>{item.to.text}</Link> : undefined}</Moved> })),
    ...(more > 0 ? [{ label: 'Images, counts', value: `+${more}` }] : []),
    // A comparison that names each place has a table of its own.
    ...(valueOf(values)?.settings === 0 || valueOf(values)?.places ? [] : [{ label: 'Values', value: valuesOf(values) }]),
    ...(isMoved(objects) ? [{ label: 'Objects', value: objectsOf(objects!) }] : []),
    ...(change.notes ? [{ label: 'Release notes', value: 'Changed' }] : []),
  ];
}

/** The same in one line of a table, part by part: the image first, then what else moved. A supplied value of the same name is most likely what moved it, and is not said twice. */
export function changeParts(change: ChangeSet, finished = true): readonly { readonly id: string; readonly part: ReactNode }[] {
  const { shown, more } = told(change), values = valuesOf(change.values, shown.map(({ field }) => field));
  return [
    ...shown.filter(({ field }) => field !== 'app').map(item => ({ id: item.label, part: <>{item.label[0].toLowerCase()}{item.label.slice(1)} <Moved {...sidesOf(item)} /></> })),
    ...(more > 0 ? [{ id: 'more', part: `+${more}` }] : []), ...(values === '' ? [] : [{ id: 'values', part: values }]), ...(isMoved(change.objects) ? [{ id: 'objects', part: objectsOf(change.objects!, finished) }] : []),
  ];
}
/** What the history says where it names no change. */
export function lineWord({ change, number, ...did }: Revision) {
  const sent = sentOf(did, change);
  if (sent === 'not applied') return 'Not applied';
  if (sent === 'changed') return undefined;
  return sent === 'applied' || (!sent && change.state === 'absent') ? number === 1 ? 'First revision' : 'Installed' : 'Unknown';
}
/** What a revision without a difference says. Where the older one is not the revision before it, that one is named. */
export const sameWord = ({ against }: ChangeSet, neighbour: number | undefined) => against === neighbour ? 'No changes' : `Same as ${rev(against)}`;
type Objects = NonNullable<ReturnType<typeof countsOf>>;
const countsOf = ({ objects }: ChangeSet) => objects && valueOf(objects);
/** `2 of r2 may remain`. */
export const behindWord = ({ count, of }: NonNullable<Objects['behind']>) => `${amount(count)} of ${of.map(rev).join(', ')} may remain`;
/** What can still be in the cluster, although the revision does not have it. */
export function remainWords(change: ChangeSet): readonly string[] {
  const { mayRemain, behind } = countsOf(change) ?? {};
  return [...(mayRemain ? [`${amount(mayRemain)} may remain`] : []), ...(behind ? [behindWord(behind)] : [])];
}
/** What a table measures for that line. */
export const changeText = (revision: Revision) => lineWord(revision) ?? (valueOf(revision.change)?.fields ?? []).map(({ label, from, to }) => [label, shownText(from, ''), shownText(to, '')].join(' ')).join(' · ');
