import { Badge, Button, DataTable, IconButton, MissingValue, Notice, SectionCard, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useCallback, useMemo, useState } from 'react';

import { fieldColumn, ImageName, isImage, sideColumn, word, type Differing, type Side } from './contents';
import type { ObjectId, ReleaseAct, ReleaseFacts, Shown } from './facts';
import { refIn, titleIn, type Refusal } from './operations';
import { CopyRequest } from './parts';
import { useLinks } from './refs';
import { busyWord } from './standing';
import styles from './views.module.css';
import { accessRequest, age, clock, rev, writerWord } from './words';

/** One place that is not as it was stored. `by`: the program that wrote it last, as the cluster keeps it. */
export type LivePlace = {
  readonly path: string; /** `added`: it is there and was never stored. `drift`: it is not as it was stored, and storing it again leaves it. */ readonly change?: 'added' | 'drift' | 'order' | undefined; /** Nothing but the difference is told of what is in it. */ readonly whole?: boolean | undefined;
  readonly stored?: Shown | undefined; readonly live?: Shown | undefined; readonly by?: string | undefined; readonly at?: string | undefined;
};
export type LiveObject = {
  readonly id: ObjectId; readonly state: 'differs' | 'missing' | 'taken' | 'unsure' | 'unknown';
  /** How far the API server went along with a dry run of storing it again. Absent where there was nothing to try. */
  readonly dry?: 'tried' | 'owned' | 'refused' | 'untried' | undefined;
  /** The program that the API server refused it for. */
  readonly holder?: string | undefined;
  /** Something is there beside what was stored, and nobody can say who put it there. */
  readonly unexplained?: boolean | undefined;
  readonly why?: string | undefined; readonly needs?: string | undefined; readonly places: readonly LivePlace[]; readonly more: number;
};
/** What is not in the cluster as a revision states it. */
export type LiveDiff = {
  readonly revision: number; readonly at: string; readonly counts: { readonly [state in 'same' | LiveObject['state'] | 'untried']: number };
  /** The objects to look at, the troubled ones first. */
  readonly objects: readonly LiveObject[]; readonly more: number;
  /** What the dry run of the rollback said: `held` are the programs that the API server refused it for, and `repair` whether it would change an object, or only a number that an autoscaler sets again. Absent: it did not say of each one. The rest is what the cluster itself changed, which is nobody's change. */
  readonly held: readonly string[]; readonly repair?: 'changes' | 'nothing' | 'scaled' | undefined;
  readonly byCluster: number; readonly cluster: readonly { readonly id: ObjectId; readonly places: readonly LivePlace[] }[];
};
/** A comparison that a person asked for. The last answer stays while another one is made. */
export type LiveReading = { readonly revision: number; readonly diff?: LiveDiff | undefined; readonly making: boolean; readonly refused?: Refusal | undefined; readonly again: () => void; /** The object that a person came for stands first. */ readonly first?: ObjectId | undefined };

type Row = Differing & { readonly id: string; readonly object?: ObjectId; readonly from: Side; readonly to: Side; readonly by: string; readonly dry?: LiveObject['dry']; readonly owner?: string | undefined; readonly why?: string | undefined; /** Somebody wrote it, whether that is known or not. */ readonly whose?: boolean; /** To where a person can take away what was added. */ readonly open?: (() => void) | undefined };
const states = { missing: 'Missing', taken: 'Other release', unknown: 'Unknown', unsure: 'Additions not known', differs: 'Differs' } as const;
const tried = (dry: Row['dry'], owner: string | undefined) => dry === 'owned' ? `Owned by ${owner ?? 'others'}` : dry === 'refused' ? 'Refused' : 'Not tried';

/** A name that is not told is a star, and one alone says nothing. */
const pathOf = ({ path }: LivePlace) => path === '*' ? '' : path;
const wrote = ({ by, at }: LivePlace, now: string) => [by && writerWord(by), at && `${age(at, now)} ago`].filter(Boolean).join(' · ');
const sidesOf = ({ change, whole, stored, live }: LivePlace) => whole ? { from: word(change === 'added' ? 'Added' : 'Changed'), to: word('Fields not shown') } : change === 'order' ? { from: word('Order'), to: word('Other order') } : { from: change === 'added' ? word('Added') : stored, to: live };

function rowsOf({ objects, more, cluster }: LiveDiff, now: string, all: boolean, openerOf: (id: ObjectId) => (() => void) | undefined): readonly Row[] {
  return [...objects.flatMap(({ id, state, dry, why, holder, unexplained, places, more: rest }): Row[] => {
    const label = titleIn(id), of = { label, object: id, ref: refIn(id), dry, why, owner: holder && writerWord(holder) };
    return [
      ...(places.length && state === 'differs' ? [] : [{ ...of, id, path: '', from: word(state === 'missing' ? 'Present' : ''), to: word(states[state]), by: '' }]),
      // A name that is not told is a star, so two places can have one path.
      ...places.map((place, index) => ({ ...of, id: `${id}:${index}`, path: pathOf(place), ...sidesOf(place), ...(place.change ? { open: place === places.find(({ change }) => change) ? openerOf(id) : undefined } : {}), ...(place.change === 'added' ? { dry: undefined } : {}), whose: true, by: wrote(place, now) })),
      ...(unexplained && places.length ? [{ ...of, dry: undefined, id: `${id}:unsure`, path: '', from: word(''), to: word(states.unsure), by: '' }] : []),
      ...(rest ? [{ ...of, id: `${id}:more`, path: '', note: `+${rest} more`, from: word(''), to: word(''), by: '' }] : []),
    ];
  }), ...(more ? [{ id: 'more', label: `+${more} more`, path: '', from: word(''), to: word(''), by: '' }] : []),
  ...(all ? cluster.flatMap(({ id, places }) => places.map((place, index) => ({ id: `cluster:${id}:${index}`, label: titleIn(id), path: pathOf(place), ...sidesOf(place), by: ['Cluster', wrote(place, now)].filter(Boolean).join(' · ') }))) : [])];
}

/** One side of a place. An image is cut in front of its name. */
function side(id: string, header: string, read: (row: Row) => Side): DataTableColumn<Row> {
  const column = sideColumn(id, header, read, id === 'live');
  return { ...column, cell: row => { const value = read(row); return isImage(row.path) && value && 'text' in value && value.text ? <span className={styles.code}><ImageName>{value.text}</ImageName></span> : column.cell(row); } };
}

/** Where the cluster is not as the deployed revision states it, who changed that, and the way to the review of a rollback that puts it back. */
export function LiveCard({ live: { revision, diff: read, making, refused, again, first }, facts, act }: { readonly live: LiveReading; readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { now, connection, release, members } = facts, { rollback } = act;
  const diff = useMemo(() => read && first ? { ...read, objects: read.objects.toSorted((a, b) => Number(b.id === first) - Number(a.id === first)) } : read, [read, first]);
  const { openObject } = act, linkOf = useLinks(facts, act);
  const openerOf = useCallback((id: ObjectId) => { const member = members.find(item => item.id === id); return member && openObject ? () => { openObject(member); } : undefined; }, [members, openObject]);
  const [all, showAll] = useState(false), rows = useMemo(() => diff ? rowsOf(diff, now, all, openerOf) : [], [diff, now, all, openerOf]);
  const dries = rows.some(({ dry }) => dry && dry !== 'tried'), written = rows.some(({ by, whose }) => by || whose);
  const columns = useMemo((): readonly DataTableColumn<Row>[] => [
    fieldColumn(connection, ({ object }) => linkOf(object), release), side('stored', rev(revision), ({ from }) => from), side('live', 'Live', ({ to }) => to),
    ...(written ? [{ id: 'by', header: 'Changed by', fit: 'flex', text: row => row.by, cell: row => row.by || (row.whose ? <MissingValue name="Not recorded" /> : null) } satisfies DataTableColumn<Row>] : []),
    ...(dries ? [{ id: 'dry', header: 'Dry run', fit: 'flex', text: ({ dry, owner }) => dry && dry !== 'tried' ? `••• ${tried(dry, owner)}` : '', cell: ({ dry, owner, why }) => dry && dry !== 'tried' ? <Stack direction="row" gap={4}><Badge icon="circle-help" label={tried(dry, owner)} detail={why} /><Text tone="muted">{tried(dry, owner)}</Text></Stack> : null } satisfies DataTableColumn<Row>] : []),
    ...(rows.some(({ open }) => open) ? [{ id: 'open', header: 'Open', hideHeader: true, fit: 'fixed', width: 40, cell: ({ open, label }) => open && <IconButton icon="arrow-right" size="row" label={`Open ${label}`} onClick={open} /> } satisfies DataTableColumn<Row>] : []),
  ], [connection, release, linkOf, revision, written, dries, rows]);
  const { differs = 0, missing = 0, taken = 0, unknown = 0, unsure = 0, untried = 0 } = diff?.counts ?? {};
  const said = [differs && `${differs} changed`, missing && `${missing} missing`, taken && `${taken} taken`, unknown && `${unknown} unknown`, unsure && `${unsure} with unknown additions`, untried && `${untried} not tried`].filter(Boolean).join(' · ');
  const needs = [...new Set(diff?.objects.flatMap(object => object.needs ?? []) ?? [])];
  const running = busyWord(facts);
  // It was a comparison with what was deployed then. After another change, putting it back would take that change back.
  const past = facts.deployed?.number !== revision;
  const stuck = diff?.held.length ? `Owned by ${[...new Set(diff.held.map(writerWord))].join(', ')}` : diff?.objects.some(({ dry }) => dry === 'refused' || dry === 'owned') ? 'Dry run refused' : undefined;
  // Only Helm's own dry run knows it. Where it did not say so, the way to the review stays open, and that says it.
  const nothing = diff?.repair === 'nothing' ? 'Rollback changes nothing here' : diff?.repair === 'scaled' ? 'Autoscaler sets the replicas' : undefined;
  return <SectionCard title={past ? `${rev(revision)}, no longer deployed` : `${rev(revision)} vs live`} meta={diff && [said, `${age(diff.at, now)} ago`].filter(Boolean).join(' · ')}
    actions={<>{needs.length > 0 && <CopyRequest copy={act.copy} text={accessRequest(connection.label, needs.join(', '), `Without it nobody can say whether ${release.name} is as it was installed.`)} />}
      {diff && diff.byCluster > 0 && <Button size="row" variant="ghost" icon={all ? 'chevron-up' : 'chevron-down'} aria-expanded={all} onClick={() => { showAll(!all); }}>{`${diff.byCluster} by the cluster`}</Button>}
      {!past && <Button size="row" variant="ghost" icon="refresh" disabledReason={making ? 'Comparing' : undefined} onClick={again}>Compare again</Button>}
      {rollback && !past && diff && diff.objects.length > 0 && <Button size="row" variant="ghost" icon="undo" disabledReason={making ? 'Comparing' : running ?? stuck ?? nothing} description={[`Review a rollback to ${rev(revision)}`, unknown && `${unknown} not read`].filter(Boolean).join(' · ')} onClick={() => { rollback(revision, true); }}>Repair…</Button>}</>}>
    {refused && !making ? <Stack pad={12}><Notice tone="warning" icon="circle-help" title="Not compared">{refused.message}</Notice></Stack>
      : !diff ? <Stack pad={12}><Text tone="muted">Loading…</Text></Stack>
      : rows.length ? <DataTable label={`Places that differ, ${rev(revision)} and live`} rows={rows} columns={columns} getRowKey={row => row.id} lines={2} maxHeight={400} />
      : <Stack pad={12}><Text tone="muted">{`Same as ${rev(revision)} · ${clock(diff.at)}`}</Text></Stack>}
  </SectionCard>;
}
