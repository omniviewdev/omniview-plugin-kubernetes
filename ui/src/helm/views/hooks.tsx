import { Button, DataTable, Icon, MiddleEllipsis, Status, Text, tip, useWidth, type DataTableColumn, type IconName } from '@omniviewdev/kit';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTextScale } from './collection';
import type { HookMember, ReleaseFacts } from './facts';
import { awayOf, glyphOf, NAME_END, nameLines, wordRoom } from './objects';
import { Clock } from './parts';
import { Kind, Placed } from './refs';
import { stagesOf, took, type Mark } from './stages';
import { hookStatusIn } from './standing';
import styles from './views.module.css';
import { absolute, clock, hookFace, plural, rev, statusProps, utc } from './words';

const marks: Record<Mark, { readonly icon: IconName; readonly word: (number: number) => string }> = {
  passed: { icon: 'status-success', word: () => 'Succeeded' }, failed: { icon: 'status-error', word: () => 'Failed' }, waited: { icon: 'status-warning', word: () => 'Wait ended' }, 'not passed': { icon: 'status-warning', word: () => 'Did not pass' }, running: { icon: 'loader-circle', word: () => 'Running' },
  'not run': { icon: 'circle', word: number => `Not run in ${rev(number)}` }, unknown: { icon: 'circle', word: number => `Not recorded in ${rev(number)}` },
};
/** The least of a name. */
const NAMED = 170;
/** The room of a header word and the insets of its cell. */
const roomOf = (stage: string, strong: boolean) => 20 + Math.ceil((strong ? 7.2 : 5.9) * stage.length);

/** What each hook of the newest revision did, stage by stage. */
export function Hooks({ facts, selected, select }: { readonly facts: ReleaseFacts; readonly selected: string | undefined; readonly select: (id: string) => void }) {
  const { connection, release, head, members, record, pending } = facts, { number } = head;
  const { hooks, all: stages, before, after, mark, first } = useMemo(() => stagesOf({ members, head, record, pending }), [members, head, record, pending]);
  const starts = useMemo(() => new Set(hooks.filter((hook, index) => index > 0 && first(hook) !== first(hooks[index - 1]))), [hooks, first]);
  const frame = useRef<HTMLDivElement>(null), width = useWidth(frame, 0) || undefined, [whole, showWhole] = useState(false), pressed = useRef(false), scale = useTextScale();
  // The button moves with the columns, and a browser drops the focus of what moves.
  useLayoutEffect(() => { if (pressed.current) frame.current?.querySelector<HTMLElement>('[data-stages] button')?.focus(); pressed.current = false; }, [whole, frame]);
  const all = useMemo((): readonly DataTableColumn<HookMember>[] => {
    // The day is the one of the revision, but a test can run on any later one.
    const dayOf = (from: string) => { const said = head.at === undefined ? '' : absolute(from, head.at); return said.includes(',') ? said.slice(0, said.indexOf(',')) : ''; }, dated = hooks.some(({ hook: { from } }) => from !== undefined && dayOf(from) !== '');
    const isOwn = (stage: string) => stage === before || stage === after;
    return [
      { id: 'kind', header: 'Kind', fit: 'fixed', width: Math.min(240, Math.max(...hooks.map(({ ref }) => 48 + wordRoom(ref.kind, scale)))), cell: ({ ref }) => <Kind visual={glyphOf(connection, ref)}>{ref.kind}</Kind> },
      { id: 'name', header: 'Name', fit: 'id', stem: `${release.name}-`, text: hook => nameLines(hook.ref.name, awayOf(hook, { connection, release }), scale), cell: hook => <Placed name={hook.ref.name} stem={`${release.name}-`} namespace={awayOf(hook, { connection, release })}><MiddleEllipsis tail={NAME_END}>{hook.ref.name}</MiddleEllipsis></Placed> },
      ...(hooks.some(({ hook }) => hook.weight !== 0) ? [{ id: 'weight', header: 'Weight', fit: 'fixed', width: 66, align: 'end', cell: ({ hook: { weight } }) => weight ? `${weight}`.replace('-', '−') : <Text tone="muted">0</Text> } satisfies DataTableColumn<HookMember>] : []),
      ...stages.map((stage): DataTableColumn<HookMember> => ({ id: `at:${stage}`, header: stage, fit: 'fixed', width: roomOf(stage, isOwn(stage)), head: <span className={styles.hookStage} data-strong={isOwn(stage) || undefined}>{stage}</span>,
        cell: hook => { const did = mark(hook, stage); if (!did) return null; const { icon, word } = marks[did], says = `${stage} · ${word(number)}`; return <span className={styles.hookStage} data-mark={did} role="img" aria-label={says} {...tip(says)}><Icon name={icon} size={icon === 'circle' ? 12 : 16} /></span>; } })),
      { id: 'result', header: 'Result', fit: 'fixed', width: 104, cell: hook => { const status = hookStatusIn({ pending }, hook), shown = hookFace(status); return <Status {...statusProps(shown)}>{shown.label}</Status>; } },
      { id: 'started', header: 'Started', fit: 'fixed', width: dated ? 150 : 76, cell: ({ hook: { from } }) => !from ? null : dated ? <time dateTime={from} {...tip(utc(from))}>{[dayOf(from), clock(from, true)].filter(Boolean).join(', ')}</time> : <Clock at={from} /> },
      { id: 'took', header: 'Took', fit: 'fixed', width: 58, align: 'end', cell: ({ hook: { from, to } }) => from && to ? took(from, to) : null },
    ];
  }, [connection, release, hooks, stages, before, after, mark, number, head.at, pending, scale]);
  // The stages of other operations did not come in this one, so they give way together where there is no room for all. A button shows them, after the result, which has to stay in view.
  const columns = useMemo(() => {
    const isOther = (id: string) => id.startsWith('at:') && ![`at:${before}`, `at:${after}`, 'at:test'].includes(id);
    const others = all.filter(({ id }) => isOther(id)).length;
    if (width === undefined || !others || all.reduce((sum, column) => sum + (column.width ?? NAMED), 0) <= width) return all;
    const label = `+${plural(others, 'stage')}`, more: DataTableColumn<HookMember> = { id: 'more', header: label, fit: 'fixed', width: 120, head: <span data-stages=""><Button size="row" variant="ghost" icon={whole ? 'chevron-down' : 'chevron-right'} aria-expanded={whole} onClick={() => { pressed.current = true; showWhole(!whole); }}>{label}</Button></span>, cell: () => null };
    if (whole) { const result = all.filter(({ id }) => id === 'result'); return [...all.filter(({ id }) => ['kind', 'name', 'weight'].includes(id)), ...result, more, ...all.filter(({ id }) => !['kind', 'name', 'weight', 'result'].includes(id))]; }
    return all.flatMap(column => column.id === 'result' ? [more, column] : isOther(column.id) ? [] : [column]);
  }, [all, before, after, width, whole]);
  return <div ref={frame} className={styles.whole}><DataTable label={`Hooks of ${release.name}`} rows={hooks} columns={columns} getRowKey={({ id }) => id} groupStart={hook => starts.has(hook)} current={selected}
    onRowActivate={({ id }) => { select(id); }} onRowFocus={hook => { if (hook && hook.id !== selected) select(hook.id); }} /></div>;
}
