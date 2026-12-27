import { Button, DataTable, IconButton, MissingValue, SectionCard, SegmentedControl, Stack, Text, Timeline, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { useWidth } from './collection';
import type { ReleaseAct, ReleaseFacts } from './facts';
import { beforeOf, drawnOf, firstOf, happenedOf, notesOf, rangeFor, readyOf, ranges, type Happened, type Life, type Range } from './living';
import { CopyRequest } from './parts';
import { accessRequest, amount, clock, rev } from './words';

const timeOf = (at: number) => clock(new Date(at).toISOString(), true);

function columnsOf({ setParams, compareLive }: ReleaseAct): readonly DataTableColumn<Happened>[] {
  return [
    { id: 'at', header: 'Time', fit: 'fixed', width: 84, sortKey: row => row.at, cell: row => isFinite(row.at) ? timeOf(row.at) : <MissingValue name="Time unknown" /> },
    { id: 'what', header: 'What', fit: 'flex', text: row => row.what, cell: row => row.what },
    { id: 'object', header: 'Object', fit: 'id', text: row => row.object, cell: row => row.object || <MissingValue name="No object" /> },
    { id: 'detail', header: 'Detail', fit: 'flex', text: row => row.detail, cell: row => row.detail },
    { id: 'open', header: 'Open', hideHeader: true, fit: 'fixed', width: 116, align: 'end', cell: ({ write, revision }) =>
      write && compareLive ? <Button size="row" variant="ghost" icon="file-diff" onClick={() => { compareLive(write); }}>Compare</Button>
        : revision ? <IconButton size="row" icon="arrow-down" label={`Show ${rev(revision)}`} onClick={() => { setParams({ to: rev(revision), from: undefined }); }} /> : null },
  ];
}

/** Revisions, Pods and what was written from outside on one axis, and what happened before the time that a person looks at. It says what came before, and never why. */
export function LifeCard({ life, facts, act }: { readonly life: Life; readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const [frame, width] = useWidth();
  const { now: instant, connection, release } = facts, now = Date.parse(instant);
  const happened = useMemo(() => happenedOf(facts, life), [facts, life]);
  const [picked, pick] = useState<Range>(), range = picked ?? rangeFor(happened, now);
  const drawn = useMemo(() => drawnOf(facts, life, happened, range, now), [facts, life, happened, range, now]);
  const [chosen, choose] = useState<{ readonly row: string; readonly item: string }>();
  const ready = useMemo(() => readyOf(facts, life), [facts, life]);
  const first = useMemo(() => firstOf(happened, now - ranges.find(({ value }) => value === range)!.size, ready !== undefined), [happened, now, range, ready]);
  // What a person chose can be out of the range that is drawn now.
  const held = chosen && drawn.at.has(`${chosen.row} ${chosen.item}`) ? chosen : first && { row: first.row, item: first.id };
  const at = held && (drawn.at.get(`${held.row} ${held.item}`) ?? first?.at), { items: before, older } = useMemo(() => at === undefined ? { items: [], older: 0 } : beforeOf(happened, at, now - ranges.find(({ value }) => value === range)!.size), [happened, at, now, range]);
  const [all, setAll] = useState(false), rest = happened.length - before.length, trace = facts.deployed ?? facts.head;
  const columns = useMemo(() => columnsOf(act), [act]);
  const { outside } = life, needs = outside.state === 'known' ? outside.value.needs : [];
  const meta = [ready && ['All ready', ready.since !== undefined && `since ${timeOf(ready.since)}`].filter(Boolean).join(' '),
    // An upgrade that writes the same field takes the trace of a change away, whatever others left.
    outside.state === 'known' && (outside.value.writes.some(({ cluster }) => !cluster) ? trace.number > 1 ? 'Upgrades erase traces' : 'Last change per tool' : `No trace since ${rev(trace.number)}`), outside.state === 'known' && outside.value.read && `read ${clock(outside.value.read, true)}`, ...notesOf(life).slice(1), drawn.more > 0 && `+${amount(drawn.more)} workloads`].filter(Boolean).join(' · ');
  return <SectionCard title="Life" meta={meta || undefined} actions={<>
    {needs.length > 0 && <CopyRequest copy={act.copy} text={accessRequest(connection.label, needs.join(', '), `Without it nobody can say who changed ${release.name}.`)} />}
    <SegmentedControl label="Range" value={range} onValueChange={value => { pick(value); }} options={ranges.map(({ value, label }) => ({ value, label }))} />
    <IconButton size="row" icon="refresh" label="Read again" onClick={life.again} />
  </>}>
    <Stack gap={8} pad={12}>
      <div ref={frame}><Timeline label={`Life of ${release.name}`} domain={drawn.domain} format={drawn.format} rows={drawn.rows} labelWidth={width !== undefined && width < 480 ? 96 : 160} selectedId={held?.row} selectedItem={held?.item}
        onSelect={(row, item) => { const last = item ?? happened.find(it => it.row === row && drawn.at.has(`${row} ${it.id}`))?.id; if (last) { choose({ row, item: last }); setAll(false); } }} /></div>
    </Stack>
    {before.length > 0 && at !== undefined && <DataTable label={all ? 'All events' : `Before ${timeOf(at)}`} columns={columns} rows={all ? happened : before} getRowKey={row => row.id} maxHeight={208} />}
    {rest > 0 && <Stack direction="row" pad={4}><Button size="row" variant="ghost" onClick={() => { setAll(!all); }}>{all ? 'Show less' : `Show all · ${amount(happened.length)}`}</Button>{!all && older > 0 && <Text tone="muted">+{amount(older)} older</Text>}</Stack>}
  </SectionCard>;
}
