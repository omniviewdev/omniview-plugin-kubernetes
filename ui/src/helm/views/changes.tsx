import { DataTable, IconButton, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { Fragment, useMemo } from 'react';

import { isSame } from './compared';
import { fieldColumn, sideColumn, word, type Side } from './contents';
import { changeParts } from './differences';
import { valueOf, type ChangedObject, type ChangeSet, type Known, type Place, type ReleaseAct } from './facts';
import { namedIn, titleOf, unnamedWord } from './objects';
import { Unknown } from './parts';
import { differences, rev } from './words';

type Row = { readonly id: string; readonly object?: ChangedObject | undefined; readonly label: string; readonly path: string; readonly from: Side; readonly to: Side };

const isCovered = ({ from, to }: Place) => from?.masked === true || to?.masked === true;
const sides = ({ change, from, to }: Place): Pick<Row, 'from' | 'to'> => change === 'order' ? { from: word(''), to: word('Reordered') } : { from, to };

function rowsOf({ values, objects }: ChangeSet): readonly Row[] {
  const listed = (objects && valueOf(objects)?.listed) ?? [], supplied = valueOf(values), { named: places, unnamed } = namedIn(supplied?.places ?? [], isCovered);
  const unlisted = supplied?.places ? supplied.settings - supplied.places.length : 0;
  return [
    ...listed.flatMap((object, index): Row[] => {
      const { change, more = 0, hook } = object, { named: places, unnamed } = namedIn(object.places ?? [], isCovered);
      const label = `${titleOf(object.ref)}${hook ? ' (hook)' : ''}`;
      const at = (part: number | string) => `${index}:${part}`;
      if (!places.length && !unnamed && !more) return [{ id: at(''), object, label, path: '', from: word(''), to: word(differences[change]) }];
      return [...places.map((place, part): Row => ({ id: at(part), object, label, path: place.path, ...sides(place) })), ...(unnamed ? [{ id: at('unnamed'), object, label, path: unnamedWord(unnamed), from: word(''), to: word('') }] : []), ...(more ? [{ id: at('more'), object, label, path: `+${more}`, from: word(''), to: word('') }] : [])];
    }),
    ...places.map((place, index): Row => ({ id: `values:${index}`, label: 'Value', path: place.path, ...sides(place) })),
    ...(unnamed > 0 ? [{ id: 'values:unnamed', label: 'Values', path: unnamedWord(unnamed), from: word(''), to: word('') }] : []),
    ...(unlisted > 0 ? [{ id: 'values:more', label: 'Values', path: `+${unlisted}`, from: word(''), to: word('') }] : []),
  ];
}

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
    return [
      fieldColumn(), sideColumn('from', rev(against), ({ from }) => from), sideColumn('to', rev(to), row => row.to, true),
      ...(openManifest ? [{ id: 'open', header: 'Stored text', hideHeader: true, fit: 'fixed', width: 40,
        cell: ({ object, label }: Row) => object && <IconButton icon="file-diff" size="row" label={`Stored text of ${label}`} onClick={() => { openManifest(object.id, true); }} /> } satisfies DataTableColumn<Row>] : []),
    ];
  }, [against, to, openManifest]);
  // Only a whole comparison says that nothing differs.
  if (!rows.length) return isSame(change) ? <Stack pad={12}><Text tone="muted">No changes</Text></Stack> : null;
  return <DataTable label={`Places that differ, ${rev(against)} and ${rev(to)}`} rows={rows} columns={columns} getRowKey={row => row.id} lines={2} maxHeight={320}
    onRowActivate={({ object }) => { if (object) openManifest?.(object.id, true); }} />;
}
