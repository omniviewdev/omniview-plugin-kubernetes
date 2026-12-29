import { Button, DataTable, LoadingBody, Notice, SectionCard, Stack, Status, Text, type DataTableColumn, type IdentityRef } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { emptyWord } from './operations';
import { ClusterName, Unknown, Word } from './parts';
import styles from './views.module.css';
import { amount, helmFace, rev, type HelmStatus } from './words';

/** Why a value does not go over. */
export type CopyWhy = 'secret' | 'address' | 'place' | 'unknown';
export type CopyFrom = { readonly name: string; readonly namespace: string; readonly revision: number; readonly uid: string; readonly chart?: string | undefined; readonly version?: string | undefined; readonly status: HelmStatus | undefined };
/** What becomes of the values of a release in a new one. Every name is one of the chart. `typed`: the person wrote there, another value or nothing. */
export type CopyTable = {
  readonly from: CopyFrom;
  readonly left: readonly { readonly path: string; readonly why: CopyWhy; /** The person left it empty. */ readonly empty?: boolean | undefined; /** How many entries stay there, of a list or of a group. None: it is one value. */ readonly entries: number; readonly typed: boolean }[];
  readonly copied: readonly { readonly path: string; readonly typed: boolean; readonly empty?: boolean | undefined }[];
  /** How many entries at the top have a name that the chart does not state. */
  readonly unnamed: number;
};
const reasons: Record<CopyWhy, string> = { secret: 'Secret', address: 'Address', place: 'This cluster', unknown: 'Not known' };

type Row = { readonly id: string; readonly label: string; readonly entries?: number | undefined; readonly unnamed: boolean; readonly why: string; readonly typed: boolean; readonly empty?: boolean | undefined; readonly stays: boolean };
const entriesOf = ({ entries }: Row) => entries ? `: ${amount(entries)} ${entries === 1 ? 'entry' : 'entries'}` : '';
export type CopySource = { readonly label: string; readonly identity?: IdentityRef | undefined; readonly away: boolean; readonly word: string | undefined; readonly busy: boolean; readonly connect: (() => void) | undefined };
export type CopiedProps = {
  readonly table: CopyTable | undefined; readonly reading: boolean; readonly refused: { readonly message: string } | undefined; readonly again: () => void;
  /** The cluster of the first release. */ readonly source: CopySource;
  /** The chart and its version that the new release gets. */ readonly chart: string | undefined; readonly version: string | undefined;
  readonly leave: readonly string[]; readonly unnamed: boolean; readonly open: number;
  /** The review says what was decided, and changes nothing. */ readonly reviewed?: boolean | undefined;
  readonly decide: (path: string, stays: boolean) => void; readonly leaveUnnamed: (stays: boolean) => void; readonly leaveAll: () => void;
};
/** The values that are left out, each with a decision to make, and those that go over. */
export function CopiedValues({ table, reading, refused, again, source: { label, identity, away, word, busy, connect }, chart, version, leave, unnamed, open, reviewed = false, decide, leaveUnnamed, leaveAll }: CopiedProps) {
  const left = useMemo((): readonly Row[] => table ? [
    ...table.left.map(({ path, why, entries, typed, empty }) => ({ id: path, label: path, entries, unnamed: false, why: reasons[why], typed, empty, stays: leave.includes(path) })),
    ...(table.unnamed ? [{ id: '', label: 'Top level', entries: table.unnamed, unnamed: true, why: reasons.unknown, typed: false, stays: unnamed }] : []),
  ] : [], [table, leave, unnamed]);
  const copied = useMemo((): readonly Row[] => table?.copied.map(({ path, typed, empty }) => ({ id: path, label: path, unnamed: false, why: '', typed, empty, stays: leave.includes(path) })) ?? [], [table, leave]);
  const columns = useMemo(() => {
    const set = (row: Row, stays: boolean) => { if (row.unnamed) leaveUnnamed(stays); else decide(row.id, stays); };
    const path: DataTableColumn<Row> = { id: 'path', header: 'Value', fit: 'id', text: row => `${row.label}${entriesOf(row)}`, cell: row => <><div>{row.unnamed ? <Text>{row.label}</Text> : <span className={styles.code}>{row.label}</span>}{row.entries ? <Text>{entriesOf(row)}</Text> : null}</div>{row.why && <Text tone="muted">{row.why}</Text>}</> };
    // What becomes of a value and the press that changes it stand together, so neither covers the other on a narrow page.
    const what = (isLeft: boolean, label: string): DataTableColumn<Row> => ({ id: 'what', header: 'New release', fit: 'fixed', width: 220, cell: row => {
      const word = row.empty ? <Status role="attention">{emptyWord({ id: 'empty', path: row.id, becomes: 'nothing' })}</Status> : row.typed ? 'Your value' : row.stays ? 'Chart default' : isLeft ? <Status role="attention">Open</Status> : 'Copied';
      return <div className={styles.decision}><span>{word}</span>{!reviewed && !row.typed && (row.stays ? <Button size="row" variant="ghost" description={row.label} onClick={() => { set(row, false); }}>Undo</Button> : <Button size="row" description={row.label} onClick={() => { set(row, true); }}>{label}</Button>)}</div>;
    } });
    return { left: [path, what(true, 'Chart default')], copied: [path, what(false, 'Leave out')] };
  }, [decide, leaveUnnamed, reviewed]);
  const was = table?.from, ran = [was?.chart, was?.version].filter(Boolean).join(' '), other = Boolean(chart && was?.chart && chart !== was.chart), moved = other || Boolean(version && was?.version && version !== was.version);
  if (away) return <SectionCard title="Copied values" pad><Stack direction="row" align="center" gap={12}><ClusterName identity={identity}>{label}</ClusterName><Status role="attention">{word ?? 'Not connected'}</Status>{connect && <Button size="row" disabledReason={busy ? word : undefined} onClick={connect}>Connect</Button>}</Stack></SectionCard>;
  if (refused) return <SectionCard title="Copied values" pad><Stack direction="row" align="center" gap={12}><Status role="error">{refused.message}</Status><Button size="row" onClick={again}>Retry</Button></Stack></SectionCard>;
  if (!table) return <SectionCard title="Copied values"><LoadingBody label="Copied values" columns={3} /></SectionCard>;
  return <div aria-busy={reading || undefined}><Stack gap={16}>
    <Stack direction="row" align="center" gap={8}>
      <ClusterName identity={identity}>{`${table.from.name} ${rev(table.from.revision)} · ${label} / ${table.from.namespace}`}</ClusterName>
      {/* One that is not deployed is said to be so, before anybody makes another one after it. */}
      {table.from.status !== 'Deployed' && (table.from.status ? <Word face={helmFace(table.from.status)} /> : <Unknown word />)}
    </Stack>
    {moved && (other ? <Notice tone="warning" title={`Chart was ${ran}`} description={`New release: ${[chart, version].filter(Boolean).join(' ')}`} /> : <Text tone="muted">{`Chart was ${ran}`}</Text>)}
    {left.length > 0 && <SectionCard title="Left out" count={left.length} actions={!reviewed && <Button size="row" disabledReason={open === 0 ? 'None open' : undefined} onClick={leaveAll}>All to chart default</Button>}>
      <DataTable label="Left out" rows={left} columns={columns.left} getRowKey={row => row.id} lines={2} maxHeight={320} />
    </SectionCard>}
    <SectionCard title="Copied values" count={copied.length} pad={copied.length === 0}>
      {copied.length ? <DataTable label="Copied values" rows={copied} columns={columns.copied} getRowKey={row => row.id} maxHeight={200} /> : <Text tone="muted">None</Text>}
    </SectionCard>
  </Stack></div>;
}
