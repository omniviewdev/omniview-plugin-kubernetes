import { DataTable, FieldPath, Icon, IconButton, MissingValue, SectionCard, SegmentedControl, Stack, Text, Timeline, tip, useWidth, type DataTableColumn } from '@omniviewdev/kit';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useTextScale } from './collection';
import type { ReleaseAct, ReleaseFacts } from './facts';
import { drawnOf, firstOf, happenedOf, isAsking, isReady, leads, notesOf, rangeFor, ranges, type Happened, type Life, type Range } from './living';
import { awayIn, glyphOf, NAME_END, nameLines, releaseGlyph } from './objects';
import { CopyRequest } from './parts';
import { Kind, Name, Placed, useLinks, type LinkOf } from './refs';
import styles from './views.module.css';
import { accessRequest, amount, clock, face, rev, utc } from './words';

const LISTED = 8;
/** An answer can stay away. After this long the list says what is known without it. */
const PATIENCE = 4000;
const days = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
function When({ at }: { readonly at: number }) {
  if (!isFinite(at)) return <MissingValue name="Time unknown" />;
  const iso = new Date(at).toISOString();
  return <time dateTime={iso} className={styles.moment} {...tip(utc(iso))}>{days.format(at)} <Text tone="muted">{clock(iso, true)}</Text></time>;
}
/** The sign that the lane of it has. */
function Sign({ row, tone }: Pick<Happened, 'row' | 'tone'>) {
  if (row === 'revisions') return <span className={styles.diamond} data-tone={tone} />;
  const lead = row === 'outside' ? leads.outside : leads.cluster;
  return row === 'outside' || row === 'cluster' ? <span className={styles.lead} data-tone={lead.tone}><Icon name={lead.icon} size={12} /></span> : <span className={styles.lead} data-tone={tone}><Icon name="activity" size={12} /></span>;
}
function Change({ what, detail, fields = [], more = 0, revision }: Happened) {
  const [first, ...rest] = fields;
  if (first !== undefined) return more ? <span className={styles.places}><FieldPath path={first} /><Text tone="muted">{`+${amount(rest.length + more)}`}</Text></span> : <FieldPath path={first} more={rest} />;
  if (fields.length === 0 && more) return <Text tone="muted">{`${amount(more)} fields`}</Text>;
  return <span className={styles.cut} data-ov-clip="">{revision ? <strong>{what}</strong> : what}{detail && <Text tone="muted">{` ${detail}`}</Text>}</span>;
}

/** What each column has where there is room, and the least of it. What changed is what the table is for, so it keeps its room and these give way. */
const WHEN = 132, OPEN = 48, CHANGE = 260, most = { by: 196, kind: 246, name: 204 }, least = { by: 104, kind: 130, name: 150 };
type Widths = { readonly [column in keyof typeof most]: number };
export function widthsIn(table: number | undefined): Widths {
  const sum = (of: Widths) => of.by + of.kind + of.name, part = table === undefined ? 1 : Math.min(1, Math.max(0, (table - WHEN - OPEN - CHANGE - sum(least)) / (sum(most) - sum(least))));
  const at = (column: keyof Widths) => Math.floor(least[column] + (most[column] - least[column]) * part);
  return { by: at('by'), kind: at('kind'), name: at('name') };
}
function columnsOf({ connection, release, visual, deployed, head }: Pick<ReleaseFacts, 'connection' | 'release' | 'visual' | 'deployed' | 'head'>, { setParams, compareLive, link }: ReleaseAct, linkOf: LinkOf, { by: byWidth, kind: kindWidth, name: nameWidth }: Widths, scale: number): readonly DataTableColumn<Happened>[] {
  const against = rev((deployed ?? head).number), look = releaseGlyph(connection, visual), stem = `${release.name}-`;
  // Widths of their own and none of the text, so that the answers move no column.
  return [
    { id: 'at', header: 'When', fit: 'fixed', width: WHEN, cell: ({ at }) => <When at={at} /> },
    { id: 'by', header: 'By', fit: 'fixed', width: byWidth, cell: ({ row, tone, by = 'Cluster' }) => <span className={styles.kind}><Sign row={row} tone={tone} /><span className={styles.cut} data-ov-clip="">{by}</span></span> },
    { id: 'kind', header: 'Kind', fit: 'fixed', width: kindWidth, cell: ({ ref }) => <Kind visual={ref ? glyphOf(connection, ref) : look}>{ref?.kind ?? 'Release'}</Kind> },
    { id: 'name', header: 'Name', fit: 'fixed', width: nameWidth, stem, text: ({ ref }) => nameLines(ref?.name ?? release.name, ref && awayIn(ref, release), scale),
      cell: ({ ref, object, revision }) => { const name = ref?.name ?? release.name; return <Placed name={name} stem={stem} namespace={ref && awayIn(ref, release)}><Name to={revision ? link.tab('history', { to: rev(revision) }) : linkOf(object)} tail={NAME_END}>{name}</Name></Placed>; } },
    { id: 'change', header: 'Change', fit: 'id', cell: row => <Change {...row} /> },
    { id: 'open', header: 'Open', hideHeader: true, fit: 'fixed', width: OPEN, align: 'end', cell: ({ write, revision }) =>
      write && compareLive ? <IconButton size="row" icon="file-diff" label={`Compare with ${against}`} onClick={() => { compareLive(write); }} />
        : revision ? <IconButton size="row" icon="arrow-down" label={`Show ${rev(revision)}`} onClick={() => { setParams({ to: rev(revision), from: undefined }); }} /> : null },
  ];
}

/** True until all answers are in, once. What is asked again later stays as it was until its answer comes. */
function useFirstAnswers(asking: boolean): boolean {
  const [open, close] = useState(true);
  if (open && !asking) close(false);
  useEffect(() => { if (!open) return; const timer = setTimeout(() => { close(false); }, PATIENCE); return () => { clearTimeout(timer); }; }, [open]);
  return open && asking;
}
/** Brings the row of a chosen mark into sight. A long list draws only the rows in view, so its place is counted. */
function reveal(box: HTMLElement | null, index: number) {
  const region = box?.querySelector<HTMLElement>('[role="region"]'), row = region?.querySelector('tbody tr')?.getBoundingClientRect().height, head = region?.querySelector('thead')?.getBoundingClientRect().height ?? 0;
  if (!region || !row) return;
  const top = index * row, room = region.clientHeight - head;
  if (top < region.scrollTop) region.scrollTop = top; else if (top + row > region.scrollTop + room) region.scrollTop = top + row - room;
}

/** Revisions, Pods and what was written from outside on one axis, and under it all that happened. It says what came when, and never why. */
export function LifeCard({ life, facts, act }: { readonly life: Life; readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const frame = useRef<HTMLDivElement>(null), width = useWidth(frame, 0) || undefined, box = useRef<HTMLDivElement>(null);
  const { now: instant, connection, release, visual, deployed, head } = facts, now = Date.parse(instant);
  const happened = useMemo(() => happenedOf(facts, life), [facts, life]), pending = useFirstAnswers(isAsking(facts, life));
  const [picked, pick] = useState<Range>(), range = picked ?? rangeFor(facts, now);
  const drawn = useMemo(() => drawnOf(facts, life, happened, range, now), [facts, life, happened, range, now]);
  const ready = useMemo(() => isReady(facts), [facts]);
  const [chosen, choose] = useState<string>();
  const held = pending ? undefined : happened.find(({ id }) => id === chosen) ?? firstOf(happened, now - ranges.find(({ value }) => value === range)!.size, ready);
  const linkOf = useLinks(facts, act), scale = useTextScale(), columns = useMemo(() => columnsOf({ connection, release, visual, deployed, head }, act, linkOf, widthsIn(width === undefined ? undefined : width + 24), scale), [connection, release, visual, deployed, head, act, linkOf, scale, width]);
  const { outside } = life, needs = outside.state === 'known' ? outside.value.needs : [], read = outside.state === 'known' ? outside.value.read : undefined;
  const meta = [...notesOf(life).slice(1), drawn.more > 0 && `+${amount(drawn.more)} workloads`].filter(Boolean).join(' · ');
  return <SectionCard title="Life" status={ready ? face('healthy', 'All ready') : undefined} meta={meta || undefined} actions={<>
    {needs.length > 0 && <CopyRequest copy={act.copy} text={accessRequest(connection.label, needs.join(', '), `Without it nobody can say who changed ${release.name}.`)} />}
    <span className={styles.read}>{read && <time dateTime={read} {...tip('Read')}><Text tone="muted">{clock(read, true)}</Text></time>}</span>
    <SegmentedControl label="Range" value={range} onValueChange={value => { pick(value); }} options={ranges.map(({ value, label }) => ({ value, label }))} />
    <IconButton size="row" icon="refresh" label="Read again" onClick={life.again} />
  </>}>
    <Stack pad={12}>
      <div ref={frame}><Timeline label={`Life of ${release.name}`} domain={drawn.domain} format={drawn.format} rows={drawn.rows} labelWidth={width !== undefined && width < 480 ? 96 : 220} selectedId={held?.row} selectedItem={held && drawn.marks.get(held.id)}
        onSelect={(row, item) => { const id = item ?? happened.find(it => it.row === row)?.id, index = happened.findIndex(it => it.id === id); if (index >= 0) { choose(id); reveal(box.current, index); } }} /></div>
    </Stack>
    <div ref={box} className={styles.happened}><DataTable label="Events" columns={columns} rows={pending ? [] : happened} getRowKey={({ id }) => id} pending={pending} pendingRows={LISTED} current={held?.id}
      onRowActivate={({ id }) => { choose(id); }} onRowFocus={row => { if (row) choose(row.id); }} /></div>
  </SectionCard>;
}
