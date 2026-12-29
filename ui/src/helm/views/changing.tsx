import { Badge, Button, Chip, DataTable, EmptyState, FieldPath, IconButton, menuTrigger, ResourceGlyph, SectionCard, Stack, Text, tip, useMenu, type DataTableColumn } from '@omniviewdev/kit';
import { useCallback, useMemo, useState } from 'react';

import { ImageName, imagesOf, isImage, SideCell } from './contents';
import type { Connection, ReleaseName, Shown } from './facts';
import { glyphOf, NAME_END, namedIn, shownText, titleOf, unnamedWord, withPlace } from './objects';
import { actionWord, blockers, isCompared, revStep, undoOf, type ChangePlan, type Loss, type Operation, type PlannedAction, type PlannedField, type PlannedObject } from './operations';
import { Marks, Masked, Moved, Unknown } from './parts';
import { hasRisk, isWeighty, Reach, reachIndex, risksIn, type Risk } from './reach';
import { Away, Name, Ref, type LinkOf } from './refs';
import styles from './views.module.css';
import { plural } from './words';

// What a plan changes, as a list of source control shows it: each object with its fields under it. Of many objects those to weigh stand first, and the others are grouped by kind.

/** Objects of one kind that the plan does the same with. */
type Group = { readonly id: string; readonly kind: string; readonly action: PlannedAction; readonly objects: readonly PlannedObject[]; readonly open: boolean };
type Row = { readonly id: string; readonly group: Group; readonly object?: undefined; readonly inside?: undefined; readonly field?: undefined; readonly more?: undefined; readonly rights?: undefined }
  | { readonly id: string; readonly group?: undefined; readonly object: PlannedObject; /** The row of its group says the kind. */ readonly inside?: boolean; /** Undefined: the row of the object itself. */ readonly field?: PlannedField | undefined; /** What is said of the fields that the plan does not name. */ readonly more?: string; /** The row of what its rights open besides. */ readonly rights?: boolean };

const order: readonly PlannedAction[] = ['exists', 'unknown', 'delete', 'change', 'create', 'keep', 'notOurs', 'gone', 'same'];
/** Of an uninstall the page lists apart what stays. */
const apart: ReadonlySet<PlannedAction> = new Set(['keep', 'notOurs']);
/** These stand on their own in a plan of any size. */
const weighty: ReadonlySet<PlannedAction> = new Set(['exists', 'unknown', 'delete']);
/** From here on the objects are grouped, and a group that is longer than the second starts folded. */
const MANY = 12, LONG = 10;
/** `grown`: whether an object gets a row of its own for what its rights open. */
type Grown = (id: string) => boolean;
const rowsOf = (objects: readonly PlannedObject[], grown: Grown, inside = false): readonly Row[] => objects.flatMap((object): Row[] => { const { named, unnamed } = namedIn(object.fields, ({ change, whole, stored, live, after }) => !whole && change !== 'stays' && (stored?.masked === true || live?.masked === true || after?.masked === true)); return [
  { id: object.id, object, inside },
  ...(grown(object.id) ? [{ id: `${object.id}:rights`, object, inside, rights: true }] : []),
  // What is changed stands before what is left, and what a person has to look after stands before both.
  ...(['stays', 'changes', 'order', 'drift'] as const).flatMap(change => named.filter(field => field.change === change)).map((field, index) => ({ id: `${object.id}:${index}`, object, inside, field })),
  ...[unnamed > 0 && unnamedWord(unnamed), object.more > 0 && `+${object.more} more`].flatMap((more, index) => more ? [{ id: `${object.id}:more${index}`, object, inside, more }] : []),
]; });

function groupsOf(objects: readonly PlannedObject[], grown: Grown, folded: ReadonlyMap<string, boolean>): readonly Row[] {
  const groups = new Map<string, { readonly kind: string; readonly action: PlannedAction; readonly objects: PlannedObject[] }>();
  for (const object of objects) {
    const id = `${object.action}:${object.ref.kind}`, group = groups.get(id);
    if (group) group.objects.push(object); else groups.set(id, { kind: object.ref.kind, action: object.action, objects: [object] });
  }
  // One object is no group. It stands before the groups that the plan does the same with.
  const late = (group: { readonly action: PlannedAction; readonly objects: readonly PlannedObject[] }) => order.indexOf(group.action) * 2 + Number(group.objects.length > 1);
  return [...groups].sort(([, a], [, b]) => late(a) - late(b)).flatMap(([id, group]): readonly Row[] => {
    if (group.objects.length === 1) return rowsOf(group.objects, grown);
    const open = !(folded.get(id) ?? group.objects.length > LONG);
    return [{ id: `group:${id}`, group: { ...group, id, open } }, ...(open ? rowsOf(group.objects, grown, true) : [])];
  });
}

/** The mark that leads an object. What stays has none. With a count it stands for a group. */
export function Mark({ object: { action, reason }, count }: { readonly object: Pick<PlannedObject, 'action' | 'reason'>; readonly count?: number }) {
  switch (action) {
    case 'create': return <Badge icon="plus" tone="success" label="Created" count={count} focusable={false} />;
    case 'change': return <Badge icon="pencil" tone="info" label="Changed" count={count} focusable={false} />;
    case 'delete': return <Badge icon="minus" tone="error" label="Deleted" count={count} focusable={false} />;
    case 'exists': return <Badge status="error" label={actionWord(action)} detail={reason} focusable={false} />;
    case 'same': return <Badge status="attention" label="Changed parts stay" focusable={false} />;
    case 'unknown': return <Badge icon="circle-help" label="Unknown" focusable={false} />;
    default: return <Badge icon="lock" label={actionWord(action)} count={count} detail={reason} focusable={false} />;
  }
}

const textOf = (value: Shown | undefined) => value ? shownText(value) || 'Empty' : 'Not set';
/** The mark of these tells their reason, and nothing of them has to be tried. */
const settled = new Set<PlannedAction>(['exists', 'keep', 'notOurs', 'gone']);
/** What the cluster has where that is not what Helm stored. Of a value that is not told only a plan that says so knows it. */
const differs = ({ change, stored, live }: PlannedField) => change === 'drift' || (change === 'changes' && live !== undefined && !live.masked && !stored?.masked && textOf(live) !== textOf(stored));
/** Where that is so, the step begins at what is there now. Then what was stored is said beside it, unless the step leads back to that. */
const startOf = (field: PlannedField) => differs(field) ? field.live : field.stored;
const strays = (field: PlannedField) => differs(field) && !(field.change === 'changes' && textOf(field.stored) === textOf(field.after));
function stepText(field: PlannedField): string {
  const { change, live, after } = field, from = startOf(field);
  if (change === 'order') return 'Reordered';
  if (field.whole && leaves(field)) return 'Stays, not shown';
  if (change === 'stays') return `Stays${live?.text ? ` ${isImage(field.path) ? imagesOf(live.text, live.text)[0] : live.text}` : ''}`;
  if (change === 'drift') return `Kept ${from?.masked ? '••' : textOf(from)}`;
  if (from?.masked || after?.masked) return '••';
  const [old, next] = isImage(field.path) ? imagesOf(textOf(from), textOf(after)) : [textOf(from), textOf(after)];
  return `${old} → ${next}`;
}
function Step({ field }: { readonly field: PlannedField }) {
  const { path, change, after } = field, from = startOf(field);
  if (leaves(field)) return <span className={styles.object}><Badge status="attention" label="Not removed" focusable={false} /><span {...tip(field.live?.text ?? '')}>{stepText(field)}</span>{field.live?.masked && !field.whole && <Masked label="Value withheld" />}</span>;
  if (change !== 'changes' || from?.masked || after?.masked) return change === 'changes' ? <Masked label="Changed, value withheld" /> : change === 'drift' && from?.masked ? <Masked label="Kept, value withheld" /> : <Text tone="muted">{stepText(field)}</Text>;
  if (!isImage(path) || !from?.text || !after?.text) return <><span className={styles.code}><Moved from={from} to={after} /></span>{field.scaled && <Chip size="small" tone="warning" tip={field.scaled === 'sets' ? 'The autoscaler sets its own number again' : 'This change deletes the autoscaler, so the new number stays'}>{field.scaled === 'sets' ? `Autoscaler has ${textOf(field.live)}` : 'Autoscaler deleted'}</Chip>}</>;
  const [old, next] = imagesOf(from.text, after.text);
  return <span className={styles.images} {...tip(`${from.text} → ${after.text}`)}><ImageName>{old}</ImageName><span>→</span><ImageName>{next}</ImageName></span>;
}

/** The steps are what a person came for, so the names give way before them. In px: a character of the code font, and the inset. */
const stepWidth = (rows: readonly Row[]) => Math.min(320, Math.max(136, ...rows.map(({ field }) => field ? stepText(field).length * 7.4 + (field.change === 'stays' || field.whole ? 52 : field.scaled ? 160 : 28) : 0)));

/** Others made it, and it stays so. */
const leaves = (field: PlannedField | undefined) => field !== undefined && (field.change === 'stays' || (field.change === 'drift' && field.whole === true));

type RiskItem = ReturnType<typeof risksIn>[number];
/** Each risk as a filter of the list. The lane has room for two, and the others are in a menu. */
function Risks({ risks, picked, pick }: { readonly risks: readonly RiskItem[]; readonly picked: Risk | undefined; readonly pick: (risk: Risk | undefined) => void }) {
  const lead = risks.slice(0, 2), chosen = risks.find(({ risk }) => risk === picked), shown = chosen && !lead.includes(chosen) ? [...lead.slice(0, 1), chosen] : lead, rest = risks.filter(item => !shown.includes(item));
  const menu = useMenu(() => rest.map(({ risk, label }) => ({ kind: 'action', id: risk, label, onSelect: () => { pick(risk); } })));
  return <>
    {shown.map(({ risk, label }) => <Button key={risk} size="row" pressed={picked === risk} onClick={() => { pick(picked === risk ? undefined : risk); }}>{label}</Button>)}
    {rest.length > 0 && <Button size="row" chevron {...menuTrigger(menu, 'risks')}>{`${rest.length} more`}</Button>}
  </>;
}

type ChangesProps = { readonly plan: ChangePlan; readonly noun: Operation; readonly connection: Connection; readonly release: ReleaseName; readonly loss: Loss | undefined; /** The objects that the plan before did something else with. */ readonly fresh: ReadonlySet<string>; readonly openText: (id: string) => void;
  /** The page of the object, where what was added can be taken away. */ readonly openObject?: ((id: string) => (() => void) | undefined) | undefined; readonly linkOf?: LinkOf | undefined; /** What the steps are between, where that is not two revisions. */ readonly step?: string | undefined };
export function Changes({ plan, noun, connection, release, loss, fresh, openText, openObject, linkOf, step }: ChangesProps) {
  const { objects, from, result, operation } = plan;
  const [folded, setFolded] = useState<ReadonlyMap<string, boolean>>(new Map()), [only, setOnly] = useState<Risk>();
  const reach = useMemo(() => reachIndex(plan.operation === 'uninstall' ? undefined : plan.reach), [plan]);
  const risks = useMemo(() => risksIn(reach, objects.map(({ id }) => id)), [objects, reach]);
  // Another plan may not have the risk that was looked at.
  const picked = risks.some(({ risk }) => risk === only) ? only : undefined;
  const rows = useMemo(() => {
    // A binding can stay as it is while its role gets more rights, and an object while it is not as it was stored.
    const added = new Set(objects.filter(({ fields }) => fields.some(({ change }) => change === 'stays' || change === 'drift')).map(({ id }) => id));
    const shown = objects.filter(({ id, action }) => (action !== 'same' || reach.of(id) || added.has(id)) && !(operation === 'uninstall' && apart.has(action)) && (!picked || hasRisk(reach.of(id), picked)));
    // The columns of a comparison leave no room for the rights, so they stand under the object.
    const grown = (id: string) => operation !== 'install' && reach.of(id) !== undefined;
    // An uninstall deletes nearly everything, so that alone singles out nothing.
    const leads = ({ id, action }: PlannedObject) => fresh.has(id) || added.has(id) || (weighty.has(action) && !(operation === 'uninstall' && action === 'delete')) || isWeighty(reach.of(id)) || loss?.objects.includes(id) === true || loss?.later.includes(id) === true;
    const sorted = shown.sort((a, b) => Number(fresh.has(b.id)) - Number(fresh.has(a.id)) || Number(leads(b)) - Number(leads(a)) || order.indexOf(a.action) - order.indexOf(b.action));
    if (picked || sorted.length <= MANY) return rowsOf(sorted, grown);
    const at = sorted.findIndex(object => !leads(object));
    return at < 0 ? rowsOf(sorted, grown) : [...rowsOf(sorted.slice(0, at), grown), ...groupsOf(sorted.slice(at), grown, folded)];
  }, [objects, operation, reach, loss, fresh, picked, folded]);
  const fold = useCallback(({ id, open }: Group) => { setFolded(before => new Map(before).set(id, open)); }, []);
  // The text of a new object is in the plan alone, and a large plan leaves some out.
  const readable = useMemo(() => new Set(objects.filter(({ action, text }) => operation === 'rollback' || operation === 'uninstall' || text !== undefined || (operation === 'upgrade' && action !== 'create')).map(({ id }) => id)), [objects, operation]);
  const columns = useMemo((): readonly DataTableColumn<Row>[] => [
    { id: 'object', header: 'Object', fit: 'id', lead: 64, text: ({ group, object, field, more, rights }) => group ? group.kind : rights ? '' : field?.path ?? more ?? withPlace(object.ref.name, object.ref, release),
      cell: ({ group, object, inside, field, more, rights }) => group ? <span className={styles.object}>
        <Button size="row" variant="ghost" icon={group.open ? 'chevron-down' : 'chevron-right'} aria-expanded={group.open} onClick={() => { fold(group); }}>{group.kind}</Button><ResourceGlyph {...glyphOf(connection, group.objects[0].ref)} size={16} decorative /><Mark object={group} count={group.objects.length} />
      </span> : rights ? <span className={styles.field} data-inside={inside || undefined}><Reach reach={reach.of(object.id)!} grown={object.action !== 'create'} /></span> : field || more ? <span className={styles.field} data-inside={inside || undefined}>{field ? field.path === '*' ? 'Fields' : <FieldPath path={field.path} /> : <Text tone="muted">{more}</Text>}</span> : <span className={styles.object} data-inside={inside || undefined}>
        <Mark object={object} />{inside ? <Away of={object.ref} home={release}><Name to={object.action === 'create' ? undefined : linkOf?.(object.id)} tail={NAME_END}>{object.ref.name}</Name></Away> : <Ref connection={connection} of={object.ref} home={release} to={object.action === 'create' ? undefined : linkOf?.(object.id)} />}
        {fresh.has(object.id) && <Chip size="small" tone="warning">New in plan</Chip>}
        {loss?.objects.includes(object.id) && <Badge status="error" label={loss.sure ? 'Deletes data' : 'May delete data'} />}
        {loss?.later.includes(object.id) && <Badge status="error" label={`Data deleted on ${undoOf(operation)}`} />}
        {(object.action === 'keep' || object.action === 'notOurs') && <Text tone="muted">{actionWord(object.action)}</Text>}
        {object.unsteady && <Badge status="attention" label="Renders differently each time" />}
        {!settled.has(object.action) && (object.reason ?? (!object.tried && (object.action === 'create' || object.action === 'change'))) && <Badge icon="circle-help" label="Not tried" detail={object.reason} />}
      </span> },
    ...(from ? [{ id: 'change', header: step ?? revStep(from.revision, result), fit: 'fixed', width: stepWidth(rows), text: ({ field }) => field ? stepText(field) : '', cell: ({ field }) => field && <Step field={field} /> } satisfies DataTableColumn<Row>] : []),
    ...(operation === 'install' && reach.some ? [{ id: 'reach', header: 'Reach', fit: 'fixed', width: 248, cell: ({ object }) => { const own = object && reach.of(object.id); return own && <Reach reach={own} />; } } satisfies DataTableColumn<Row>] : []),
    ...(rows.some(({ field }) => field && strays(field)) ? [{ id: 'stored', header: 'Stored', fit: 'flex', text: ({ field }) => field && strays(field) ? field.stored?.masked ? '••' : textOf(field.stored) : '',
      cell: ({ field }) => field && strays(field) && (field.stored?.masked ? <Masked label="Stored value differs, withheld" /> : <SideCell side={field.stored} />) } satisfies DataTableColumn<Row>] : []),
    { id: 'open', header: 'Text', hideHeader: true, fit: 'fixed', width: 40, cell: ({ object, field, more, rights }) => object && leaves(field) && field === object.fields.find(leaves) && openObject?.(object.id) ? <IconButton icon="arrow-right" size="row" label={`Open ${titleOf(object.ref)}`} onClick={openObject(object.id)} /> : object && !field && !more && !rights && readable.has(object.id)
      && <span className={styles.reveal}><IconButton icon="file-diff" size="row" label={`${object.text === undefined ? 'Stored' : 'Planned'} text of ${titleOf(object.ref)}`} onClick={() => { openText(object.id); }} /></span> },
  ], [rows, from, result, step, operation, reach, connection, release, loss, fresh, readable, openText, openObject, linkOf, fold]);
  if (operation === 'uninstall' ? !objects.length && blockers(plan.checks).length > 0 : !isCompared(plan)) return <SectionCard title="Changes" actions={<Unknown word why="A check failed" />} />;
  const count = (action: PlannedAction) => objects.filter(item => item.action === action).length;
  const history = plan.operation === 'uninstall' ? `${plan.options.keepHistory ? 'Keeps' : 'Deletes'} ${plural(plan.revisions, 'revision')}` : undefined;
  return <SectionCard title="Changes" meta={history} actions={<>
    <Risks risks={risks} picked={picked} pick={setOnly} />
    <Marks added={count('create')} changed={count('change')} removed={count('delete')} /></>}>
    {rows.length > 0 ? <DataTable label={`Changes of the ${noun}`} rows={rows} columns={columns} getRowKey={row => row.id} groupStart={({ field, more, rights }) => !field && !more && !rights} maxHeight={420} onRowActivate={({ group, object }) => { if (group) fold(group); else if (readable.has(object.id)) openText(object.id); }} />
      : <Stack pad={12}><EmptyState compact icon="circle-check" title="No object changes" /></Stack>}
  </SectionCard>;
}
