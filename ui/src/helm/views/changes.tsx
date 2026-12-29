import { DataTable, IconButton, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { Fragment, useEffect, useMemo, useRef } from 'react';

import { isSame } from './compared';
import { fieldColumn, sideColumn, word, type Differing, type Side } from './contents';
import { changeParts, lineWord, remainWords, sameWord } from './differences';
import { valueOf, type ChangedObject, type ChangeSet, type Connection, type Place, type ReleaseAct, type ReleaseName, type Revision } from './facts';
import { namedIn, titleOf, unnamedWord } from './objects';
import { Unknown } from './parts';
import type { LinkOf } from './refs';
import styles from './views.module.css';
import { amount, differences, rev } from './words';

type Row = Differing & { readonly id: string; readonly object?: ChangedObject | undefined; readonly from: Side; readonly to: Side; /** The line above the rows of a group. */ readonly heads?: true | undefined };

const isCovered = ({ from, to }: Place) => from?.masked === true || to?.masked === true;
const sides = ({ change, from, to }: Place): Pick<Row, 'from' | 'to'> => change === 'order' ? { from: word(''), to: word('Reordered') } : { from, to };

/** `both`: an object of two releases has a name in each of them. */
function rowsOf({ values, objects }: ChangeSet, both = false): readonly Row[] {
  const listed = (objects && valueOf(objects)?.listed) ?? [], supplied = valueOf(values), { named: places, unnamed } = namedIn(supplied?.places ?? [], isCovered);
  const unlisted = supplied?.places ? supplied.settings - supplied.places.length : 0;
  return [
    ...listed.flatMap((object, index): Row[] => {
      const { change, more = 0, hook } = object, { named: places, unnamed } = namedIn(object.places ?? [], isCovered);
      const { was, ref } = object, end = hook ? ' (hook)' : '', pair = both && was && was !== ref.name ? [was, ref.name] as const : undefined;
      const label = pair ? `${titleOf({ ...ref, name: pair[0] })} / ${pair[1]}${end}` : `${titleOf(ref)}${end}`;
      const of = { object, label, ref, pair, hook }, at = (part: number | string) => `${index}:${part}`;
      if (!places.length && !unnamed && !more) return [{ id: at(''), ...of, path: '', from: word(''), to: word(differences[change]) }];
      return [...places.map((place, part): Row => ({ id: at(part), ...of, path: place.path, ...sides(place) })), ...(unnamed ? [{ id: at('unnamed'), ...of, path: '', note: unnamedWord(unnamed), from: word(''), to: word('') }] : []), ...(more ? [{ id: at('more'), ...of, path: '', note: `+${more}`, from: word(''), to: word('') }] : [])];
    }),
    ...places.map((place, index): Row => ({ id: `values:${index}`, label: 'Value', path: place.path, ...sides(place) })),
    ...(unnamed > 0 ? [{ id: 'values:unnamed', label: 'Values', path: '', note: unnamedWord(unnamed), from: word(''), to: word('') }] : []),
    ...(unlisted > 0 ? [{ id: 'values:more', label: 'Values', path: '', note: `+${unlisted}`, from: word(''), to: word('') }] : []),
  ];
}

/** What a revision changed, in one line of the history. Its card says the same. */
export function ChangeLine({ revision, neighbour }: { readonly revision: Revision; /** The stored revision before it. */ readonly neighbour: number | undefined }) {
  const { change } = revision, word = lineWord(revision);
  if (word === 'Unknown') return <Unknown word why={change.state === 'unknown' ? change.reason : undefined} />;
  if (word) return <Text tone="muted">{word}</Text>;
  const value = valueOf(change);
  if (!value) return <Unknown why={change.state === 'unknown' ? change.reason : undefined} />;
  const parts = changeParts(value, revision.finished), rest = remainWords(value);
  return <>{parts.length ? parts.map(({ id, part }, index) => <Fragment key={id}>{index > 0 && ' · '}{part}</Fragment>) : <Text tone="muted">{sameWord(value, neighbour)}</Text>}
    {(rest.length > 0 || (parts.length > 0 && value.against !== neighbour)) && <Text tone="muted">{['', ...rest, ...(parts.length > 0 && value.against !== neighbour ? [`vs ${rev(value.against)}`] : [])].join(' · ')}</Text>}</>;
}

/** An object that only one of two releases has. A revision after another one adds or removes it. */
const present = (rows: readonly Row[]) => rows.map((row): Row => row.object && !row.path && !row.note && row.object.change !== 'differs' ? { ...row, from: word(row.object.change === 'added' ? 'Missing' : 'Present'), to: word(row.object.change === 'added' ? 'Present' : 'Missing') } : row);

/** Places that are no difference. They are listed after the others when a person asks for them. */
type OwnNames = { readonly count: number; readonly change: ChangeSet; readonly open: boolean };
const OWN = 'own';
/** The rows of both, and for the width of a column the longest text of all: a list that opens moves nothing above it. */
function withOwn(rows: readonly Row[], own: OwnNames | undefined, columns: readonly DataTableColumn<Row>[]) {
  if (!own?.count) return { rows, columns };
  const more = rowsOf(own.change, true).map((row): Row => ({ ...row, id: `${OWN}:${row.id}` })), all = [...rows, ...more];
  const shown: readonly Row[] = own.open ? [...rows, { id: OWN, label: `Own names ${amount(own.count)}`, path: '', from: word(''), to: word(''), heads: true }, ...more] : rows;
  return { rows: shown, columns: columns.map((column): DataTableColumn<Row> => {
    const { text, cell } = column;
    if (!text) return column;
    const longest = all.reduce((last: string, row) => { const next = text(row); return typeof next === 'string' && next.length > last.length ? next : last; }, '');
    return { ...column, text: () => longest, cell: row => row.heads ? column.id === 'field' && <span tabIndex={-1} data-group={OWN}><Text tone="muted">{row.label}</Text></span> : cell(row) };
  }) };
}
/** Brings the line above the own names into view once they open, and gives it the focus. A long table draws only the rows in sight, so its place is counted. */
function useArrival(open: boolean, before: number) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const region = open ? box.current?.querySelector<HTMLElement>('[role="region"]') : undefined;
    if (!region) return;
    const arrive = () => { const line = region.querySelector<HTMLElement>(`[data-group="${OWN}"]`); line?.focus({ preventScroll: true }); line?.scrollIntoView({ block: 'nearest' }); return line !== null; };
    const height = region.querySelector('tbody tr[data-index], tbody tr')?.getBoundingClientRect().height ?? 0;
    // One row of the own names is in sight too, or the line comes to the top.
    if ((before + 3) * height > region.clientHeight) region.scrollTop = before * height;
    if (arrive()) return;
    const drawn = new MutationObserver(() => { if (arrive()) drawn.disconnect(); });
    drawn.observe(region, { childList: true, subtree: true });
    return () => { drawn.disconnect(); };
  }, [open]); // oxlint-disable-line react/exhaustive-deps
  return box;
}
type PlaceTableProps = { readonly change: ChangeSet; readonly connection: Pick<Connection, 'objectGlyph'>; readonly own?: OwnNames | undefined } & ({ readonly to: number; readonly home: ReleaseName; readonly act: ReleaseAct; readonly linkOf: LinkOf; readonly titles?: undefined } | { /** Two releases, and not two revisions of one. */ readonly titles: readonly [string, string]; readonly to?: undefined; readonly home?: undefined; readonly act?: undefined; readonly linkOf?: undefined });
/** Every place that differs, of every object, in one list. */
export function PlaceTable({ change, connection, to, home, act, linkOf, titles, own }: PlaceTableProps) {
  const [before, after] = titles ?? [rev(change.against), rev(to)], openManifest = act?.openManifest;
  const places = useMemo(() => titles ? present(rowsOf(change, true)) : rowsOf(change), [change, titles]);
  const sided = useMemo((): readonly DataTableColumn<Row>[] => {
    return [
      fieldColumn(connection, ({ object }) => linkOf?.(object?.id), home), sideColumn('from', before, ({ from }) => from), sideColumn('to', after, row => row.to, true),
      ...(openManifest ? [{ id: 'open', header: 'Stored text', hideHeader: true, fit: 'fixed', width: 40,
        cell: ({ object, label }: Row) => object && <IconButton icon="file-diff" size="row" label={`Stored text of ${label}`} onClick={() => { openManifest(object.id, true); }} /> } satisfies DataTableColumn<Row>] : []),
    ];
  }, [connection, home, linkOf, before, after, openManifest]);
  const { rows, columns } = useMemo(() => withOwn(places, own, sided), [places, sided, own?.count, own?.change, own?.open]); // oxlint-disable-line react/exhaustive-deps
  const box = useArrival(own?.open === true && own.count > 0, places.length);
  // Only a whole comparison says that nothing differs.
  if (!rows.length) return isSame(change) ? <Stack pad={12}><Text tone="muted">No changes</Text></Stack> : null;
  const table = <DataTable label={`Places that differ, ${before} and ${after}`} rows={rows} columns={columns} getRowKey={row => row.id} groupStart={row => row.heads === true} lines={2} maxHeight={titles ? 520 : 320}
    onRowActivate={({ object }) => { if (object) openManifest?.(object.id, true); }} />;
  return own ? <div ref={box} className={own.count > 0 ? styles.opens : undefined}>{table}</div> : table;
}
