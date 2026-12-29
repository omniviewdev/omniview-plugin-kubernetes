import { Button, DataTable, IdentityCell, KeyValue, MissingValue, Notice, SectionCard, SectionGrid, Select, Stack, Text, tip, type DataTableColumn } from '@omniviewdev/kit';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { RevisionCard } from './changed';
import { ChangeLine, PlaceTable } from './changes';
import { hasPlaces, pairOf } from './compared';
import { sortIn, sortParam } from './conditions';
import { changeRows, changeText } from './differences';
import { isUnanswered, valueOf, whyNot, type Asked, type ChangedObject, type ChangeSet, type Connection, type ReleaseAct, type ReleaseFacts, type ReleaseViewProps, type Revision } from './facts';
import { glyphOf, shownText } from './objects';
import { BlockedNotice } from './overview';
import { LiveCard, type LiveReading } from './live';
import { LifeCard } from './life';
import type { Life } from './living';
import { Masked, Unknown, When, Word } from './parts';
import { Kind, Name, useLinks, type LinkOf } from './refs';
import { busyWord, headFace } from './standing';
import styles from './views.module.css';
import { amount, differences, helmFace, helmRank, makerWord, rev } from './words';

const sentence = /^(?:Release|Upgrade|Rollback|Uninstall)(?: "[^"]*")? failed: /;
/** What Helm says of one that failed. A refused rollback is called superseded later. */
const failure = ({ status, finished, note }: Revision) => status === 'Failed' || (!finished && note && sentence.test(note)) ? note : undefined;
/** Without its beginning, which the status says. */
const reason = (row: Revision) => failure(row)?.replace(sentence, '');
const line = (row: Revision) => [changeText(row), reason(row), row.comment].filter(Boolean).join(' · ');
/** What a revision changed, and after it why it failed. The tip has the whole of it. */
const Line = ({ row, neighbour }: { readonly row: Revision; readonly neighbour: number | undefined }) => row.unread ? <Unknown why={row.unread} />
  : <span className={`${styles.cut} ${styles.cutLine}`} {...(failure(row) ? tip(failure(row)) : { 'data-ov-clip': '' })}><ChangeLine revision={row} neighbour={neighbour} />{reason(row) && ` · ${reason(row)!}`}{row.comment && <Text tone="muted">{` · ${row.comment}`}</Text>}</span>;
const changedColumns = (connection: Connection, linkOf: LinkOf): readonly DataTableColumn<ChangedObject>[] => [
  { id: 'change', header: 'Change', fit: 'fixed', width: 100, cell: row => differences[row.change] },
  { id: 'kind', header: 'Kind', fit: 'flex', lead: 22, text: row => row.ref.kind, cell: row => <span className={styles.about}><Kind visual={glyphOf(connection, row.ref)}>{row.ref.kind}</Kind>{row.hook && <Text tone="muted">hook</Text>}</span> },
  { id: 'name', header: 'Name', fit: 'id', text: row => row.ref.name, cell: row => <Name to={linkOf(row.id)}>{row.ref.name}</Name> },
];

/** Which objects differ, where nobody can say in what. */
function ChangedObjects({ label, objects, connection, linkOf }: { readonly label: string; readonly objects: readonly ChangedObject[]; readonly connection: Connection; readonly linkOf: LinkOf }) {
  const columns = useMemo(() => changedColumns(connection, linkOf), [connection, linkOf]);
  return <DataTable label={label} rows={objects} maxHeight={240} columns={columns} getRowKey={row => `${row.change}:${row.id}`} />;
}

function revisionColumns(facts: ReleaseFacts, { link, rollback }: ReleaseAct, shown: Revision): readonly DataTableColumn<Revision>[] {
  const { deployed, head, now, revisions: { items } } = facts, busy = busyWord(facts), before = (row: Revision) => items[items.indexOf(row) + 1]?.number;
  return [
    { id: 'revision', header: 'Rev.', fit: 'fixed', width: 72, text: row => rev(row.number), sortKind: 'number', sortKey: row => row.number,
      cell: row => <IdentityCell name={rev(row.number)} to={link.tab('history', { to: rev(row.number) })} marks={row === shown ? [{ icon: 'eye', label: 'Shown below' }] : undefined} /> },
    { id: 'status', header: 'Helm status', fit: 'fixed', width: 146, sortKind: 'number', sortKey: row => helmRank(row.status),
      cell: row => row === deployed ? row === head ? 'Deployed' : 'Last deployed' : <Word face={row === head ? headFace(facts) : helmFace(row.status)} /> },
    { id: 'changed', header: 'Changed', fit: 'id', text: line, cell: row => <Line row={row} neighbour={before(row)} /> },
    { id: 'updated', header: 'Updated', fit: 'fixed', width: 258, sortKey: row => row.at, cell: row => row.at ? <When at={row.at} now={now} /> : <MissingValue name="No time" reason={row.unread} /> },
    ...(facts.revisions.items.some(row => row.by) ? [{ id: 'by', header: 'By', fit: 'flex', text: row => row.by ? makerWord(row.by) : '', sortKey: row => row.by && makerWord(row.by), cell: row => row.by ? makerWord(row.by) : <MissingValue name="No name" reason={row.unread} /> } satisfies DataTableColumn<Revision>] : []),
    ...(rollback ? [{ id: 'rollback', header: 'Rollback', fit: 'fixed', width: 126, align: 'end', cell: row => row === deployed && row === head ? <Text tone="muted">Current</Text>
      : row.unusable === undefined ? <Button size="row" variant="ghost" icon="undo" disabledReason={busy} description={`Review a rollback to ${rev(row.number)}`} onClick={() => { rollback(row.number); }}>{`Review ${rev(row.number)}…`}</Button>
      : <MissingValue name="No rollback" reason={row.unusable} /> } satisfies DataTableColumn<Revision>] : []),
  ];
}

/** `compared` is what came of the comparison of those two. Without it only neighbours are compared. */
type HistoryProps = ReleaseViewProps & {
  readonly compared?: Asked<ChangeSet> | undefined;
  /** The comparison with the cluster, once a person asked for it. */
  readonly live?: LiveReading | undefined;
  /** A revision that came while a person reads another pair. The page offers it, and never goes to it by itself. */
  readonly arrived?: { readonly number: number; readonly show: () => void } | undefined;
  /** What happened over time. Absent where a page does not ask for it. */
  readonly life?: Life | undefined;
};
/** Every stored revision, and under them what the chosen one changed. */
export function History({ facts, act, params, compared, arrived, live, life }: HistoryProps) {
  const { revisions: { items, missing, omitted }, head, deployed, release, connection } = facts;
  const { link, rollback, setParams, compareLive } = act;
  // Who comes from an object that was changed wants to see the answer about it, which stands further down.
  const place = useRef<HTMLDivElement>(null), came = live?.first, answered = live?.diff !== undefined;
  useEffect(() => { if (came) place.current?.scrollIntoView?.({ block: 'nearest' }); }, [came, answered]);
  const { shown, from } = pairOf(facts, params, compared !== undefined);
  const own = valueOf(shown.change);
  const answer = !from || !compared || compared.state === 'reading' ? undefined : compared;
  // What the history itself says of two neighbours stands until the whole answer is there, and where there is none.
  const change = (answer && valueOf(answer)) ?? (from && from.number === own?.against ? own : undefined);
  const why = answer && isUnanswered(answer) ? whyNot(answer) : undefined;
  const several = compared !== undefined && items.length > 1, deep = change && hasPlaces(change);
  const [unchanged, setUnchanged] = useState(false);
  const columns = revisionColumns(facts, act, shown), linkOf = useLinks(facts, act);
  const objects = valueOf(change?.objects ?? { state: 'absent' })?.listed ?? [];
  const same = change?.unchanged ?? [];
  const rows = change ? changeRows(change, link.chart) : [];
  const gap = from && from.number < shown.number - 1 && !items.some(({ number }) => number > from.number && number < shown.number) ? `${shown.number - 1 - from.number} not stored between` : undefined;
  const lost = [missing.length > 0 && `Not stored: ${missing.join(', ')}`, omitted > 0 && `${amount(omitted)} older not read`].filter(Boolean).join(' · ');
  // The older of the two is the one to go back to. The newest revision is what runs, or what failed last.
  const back = [from, shown].filter(row => row !== undefined).filter(row => row !== head && row.unusable === undefined).sort((a, b) => a.number - b.number)[0];
  const nothing = shown.change.state === 'absent' && !several && !from;
  // Places need the width of the page: an image that is cut says nothing.
  const parts = ({ changes, record }: { readonly changes: ReactNode; readonly record: ReactNode }) => nothing ? record : deep || several ? <>{changes}{record}</>
    : <SectionGrid sections={[{ id: 'changes', content: changes }, { id: 'record', content: record }]} />;
  // A comparison of places alone is a table, which sits flush in its card.
  const told = !deep || several || rows.length > 0 || same.length > 0;
  return <Stack gap={16}>
    {arrived && <Notice tone="info" live="status" title={`${rev(arrived.number)} arrived`} actions={<Button size="compact" onClick={arrived.show}>{`Show ${rev(arrived.number)}`}</Button>} />}
    {deployed && <BlockedNotice facts={facts} act={act} />}
    {life && <LifeCard life={life} facts={facts} act={act} />}
    <SectionCard title="Revisions" count={items.length} meta={lost || undefined}
      actions={deployed && compareLive && <Button size="row" variant="ghost" icon="file-diff" onClick={() => { compareLive(); }}>{`Compare ${rev(deployed.number)} with live`}</Button>}>
      <DataTable label={`Revisions of ${release.name}`} columns={columns} rows={items} getRowKey={row => rev(row.number)} maxHeight={256}
        sort={sortIn(params) ?? { column: 'revision', direction: 'descending' }} onSortChange={sort => { setParams(sortParam(sort)); }} onRowActivate={row => { setParams({ to: rev(row.number), from: undefined }); }} />
    </SectionCard>
    {live && <div ref={place}><LiveCard live={live} facts={facts} act={act} /></div>}
    {parts({
      changes: <SectionCard title={from ? `${rev(from.number)} vs ${rev(shown.number)}` : `Changed in ${rev(shown.number)}`}
        meta={change ? gap : shown.change.state === 'absent' ? shown.number === 1 ? 'First revision' : 'Installed' : undefined}
        actions={<>{change?.withheld && <Masked label="Values withheld" />}{rollback && back && from && <Button size="row" variant="ghost" icon="undo" disabledReason={busyWord(facts)} onClick={() => { rollback(back.number); }}>{`Review rollback to ${rev(back.number)}…`}</Button>}</>}>
        {told && <Stack gap={8} pad={12}>
          {(several || rows.length > 0) && <KeyValue rows={[
            ...(several ? [{ label: 'Compare with', value: <Select width="normal" label={`Compare ${rev(shown.number)} with`} value={from ? rev(from.number) : ''} placeholder="Choose a revision"
              onValueChange={key => { setParams({ to: rev(shown.number), from: key }); }} options={items.filter(row => row !== shown).map(row => ({ value: rev(row.number), label: rev(row.number) }))} /> }] : []),
            ...rows, ...(unchanged ? same.map(({ label, value }) => ({ label, value: <Text tone="muted">{`${shownText(value, 'withheld')} · unchanged`}</Text> })) : []),
          ]} />}
          {same.length > 0 && <Stack direction="row"><Button size="row" variant="ghost" icon={unchanged ? 'chevron-up' : 'chevron-down'} aria-expanded={unchanged} onClick={() => { setUnchanged(!unchanged); }}>{`${unchanged ? 'Hide' : 'Show'} ${same.length} unchanged`}</Button></Stack>}
          {why && <Notice tone="warning" icon="circle-help" title="Not compared">{why}</Notice>}
          {from && compared?.state === 'reading' && <Text tone="muted">Loading…</Text>}
          {!change && !from && shown.change.state !== 'absent' && <Unknown word why={shown.change.state === 'unknown' ? shown.change.reason : undefined} />}
          {change && !rows.length && !deep && <Text tone="muted">No changes</Text>}
        </Stack>}
        {deep && <PlaceTable connection={connection} home={release} linkOf={linkOf} change={change} to={shown.number} act={act} />}
        {!deep && objects.length > 0 && <ChangedObjects label={`Objects that differ in ${rev(shown.number)}`} objects={objects} connection={connection} linkOf={linkOf} />}
      </SectionCard>,
      record: <RevisionCard facts={facts} act={act} shown={shown} />,
    })}
  </Stack>;
}
