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

/** An object that only one of two releases has. A revision after another one adds or removes it. */
const present = (rows: readonly Row[]) => rows.map((row): Row => row.object && !row.path && row.object.change !== 'differs' ? { ...row, from: word(row.object.change === 'added' ? 'Missing' : 'Present'), to: word(row.object.change === 'added' ? 'Present' : 'Missing') } : row);

type PlaceTableProps = { readonly change: ChangeSet } & ({ readonly to: number; readonly act: ReleaseAct; readonly titles?: undefined } | { /** Two releases, and not two revisions of one. */ readonly titles: readonly [string, string]; readonly to?: undefined; readonly act?: undefined });
/** Every place that differs, of every object, in one list. */
export function PlaceTable({ change, to, act, titles }: PlaceTableProps) {
  const [before, after] = titles ?? [rev(change.against), rev(to)], openManifest = act?.openManifest;
  const rows = useMemo(() => titles ? present(rowsOf(change)) : rowsOf(change), [change, titles]);
  const columns = useMemo((): readonly DataTableColumn<Row>[] => {
    return [
      fieldColumn(), sideColumn('from', before, ({ from }) => from), sideColumn('to', after, row => row.to, true),
      ...(openManifest ? [{ id: 'open', header: 'Stored text', hideHeader: true, fit: 'fixed', width: 40,
        cell: ({ object, label }: Row) => object && <IconButton icon="file-diff" size="row" label={`Stored text of ${label}`} onClick={() => { openManifest(object.id, true); }} /> } satisfies DataTableColumn<Row>] : []),
    ];
  }, [before, after, openManifest]);
  // Only a whole comparison says that nothing differs.
  if (!rows.length) return isSame(change) ? <Stack pad={12}><Text tone="muted">No changes</Text></Stack> : null;
  return <DataTable label={`Places that differ, ${before} and ${after}`} rows={rows} columns={columns} getRowKey={row => row.id} lines={2} maxHeight={titles ? 520 : 320}
    onRowActivate={({ object }) => { if (object) openManifest?.(object.id, true); }} />;
}
