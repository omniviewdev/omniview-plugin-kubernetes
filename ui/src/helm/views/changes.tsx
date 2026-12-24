import { DataTable, IconButton, MissingValue, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { Fragment, useMemo } from 'react';

import { isSame } from './compared';
import { changeParts } from './differences';
import { valueOf, type ChangedObject, type ChangeSet, type Known, type Place, type ReleaseAct, type Shown } from './facts';
import { shownText, titleOf } from './objects';
import { Masked, Unknown } from './parts';
import styles from './views.module.css';
import { differences, rev } from './words';

/** One side of a place: a value, one that is withheld, none, or a word about the place. */
type Side = Shown | { readonly word: string } | undefined;
type Row = { readonly id: string; readonly object?: ChangedObject | undefined; readonly label: string; readonly path: string; readonly from: Side; readonly to: Side };

const word = (text: string): Side => ({ word: text });
const sides = ({ change, from, to }: Place): Pick<Row, 'from' | 'to'> => change === 'order' ? { from: word(''), to: word('Reordered') } : { from, to };
const sideText = (side: Side) => side === undefined ? '' : 'word' in side ? side.word : shownText(side, '');
function SideCell({ side, strong }: { readonly side: Side; readonly strong: boolean }) {
  if (side === undefined) return <MissingValue name="Not set" />;
  if ('word' in side) return side.word;
  return side.masked ? <Masked /> : side.text ? <span className={styles.code} data-strong={strong || undefined}>{side.text}</span> : <MissingValue name="Empty" />;
}

function rowsOf({ values, objects }: ChangeSet): readonly Row[] {
  const listed = (objects && valueOf(objects)?.listed) ?? [], supplied = valueOf(values), places = supplied?.places ?? [];
  const unlisted = supplied?.places ? supplied.settings - places.length : 0;
  return [
    ...listed.flatMap((object, index): Row[] => {
      const { change, places = [], more = 0, hook } = object;
      const label = `${titleOf(object.ref)}${hook ? ' (hook)' : ''}`;
      const at = (part: number | string) => `${index}:${part}`;
      if (!places.length && !more) return [{ id: at(''), object, label, path: '', from: word(''), to: word(differences[change]) }];
      // A name that is not told is a star, so two places can have one path.
      return [...places.map((place, part): Row => ({ id: at(part), object, label, path: place.path, ...sides(place) })), ...(more ? [{ id: at('more'), object, label, path: `+${more}`, from: word(''), to: word('') }] : [])];
    }),
    ...places.map((place, index): Row => ({ id: `values:${index}`, label: 'Value', path: place.path, ...sides(place) })),
    ...(unlisted > 0 ? [{ id: 'values:more', label: 'Values', path: `+${unlisted}`, from: word(''), to: word('') }] : []),
  ];
}
const short = (path: string) => path.replace('spec.template.spec.', '');

/** What a revision changed, in one line of the history. */
export function ChangeLine({ change }: { readonly change: Known<ChangeSet> }) {
  if (change.state === 'absent') return <Text tone="muted">First revision</Text>;
  const value = valueOf(change);
  if (!value) return <Unknown why={change.state === 'unknown' ? change.reason : undefined} />;
  const parts = changeParts(value);
  return parts.length ? parts.map(({ id, part }, index) => <Fragment key={id}>{index > 0 && ' · '}{part}</Fragment>) : <Text tone="muted">No changes</Text>;
}

/** Every place that differs, of every object, in one list. */
export function PlaceTable({ change, to, act }: { readonly change: ChangeSet; readonly to: number; readonly act: ReleaseAct }) {
  const { against } = change;
  const { openManifest } = act;
  const rows = useMemo(() => rowsOf(change), [change]);
  const columns = useMemo((): readonly DataTableColumn<Row>[] => {
    const side = (key: 'from' | 'to', header: string): DataTableColumn<Row> => ({ id: key, header, fit: 'flex', text: row => sideText(row[key]), cell: row => <SideCell side={row[key]} strong={key === 'to'} /> });
    return [
      { id: 'field', header: 'Object and field', fit: 'id', text: ({ label, path }) => label.length > path.length ? label : path, cell: ({ label, path }) => <><div>{label}</div><div className={styles.path}>{short(path)}</div></> },
      side('from', rev(against)), side('to', rev(to)),
      ...(openManifest ? [{ id: 'open', header: 'Stored text', hideHeader: true, fit: 'fixed', width: 40,
        cell: ({ object, label }: Row) => object && <IconButton icon="file-diff" size="row" label={`Stored text of ${label}`} onClick={() => { openManifest(object.id, true); }} /> } satisfies DataTableColumn<Row>] : []),
    ];
  }, [against, to, openManifest]);
  // Only a whole comparison says that nothing differs.
  if (!rows.length) return isSame(change) ? <Stack pad={12}><Text tone="muted">No changes</Text></Stack> : null;
  return <DataTable label={`Places that differ, ${rev(against)} and ${rev(to)}`} rows={rows} columns={columns} getRowKey={row => row.id} lines={2} maxHeight={320}
    onRowActivate={({ object }) => { if (object) openManifest?.(object.id, true); }} />;
}
