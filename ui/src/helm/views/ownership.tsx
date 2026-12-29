import { Button, Chip, Count, createMatcher, DataTable, EmptyState, FilterList, Highlight, MiddleEllipsis, PopoverPanel, SearchField, Text, tip, type DataTableColumn, type DataTableNest, type FilterListItem, type Matcher, type VisualRef } from '@omniviewdev/kit';
import { useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { chosenIn, conditionOf } from './conditions';
import { coverageLine, homeOf, valueOf, type Connection, type Member, type Params, type ReleaseAct, type ReleaseFacts } from './facts';
import { useTextScale } from './collection';
import { bareFace, glyphOf, isFailing, isIssue, isPod, isWorkload, liveFace, NAME_END, podTail, releaseAmongOthers, rolloutOf, stateOf, wordRoom } from './objects';
import { NoContents, Word } from './parts';
import { Kind } from './refs';
import { headFace } from './standing';
import styles from './views.module.css';
import { amount, attemptWord, face, hookFace, lastSeen, rev, type Face } from './words';

// What a release holds as an outline of columns: its objects, under each what it made, and the hooks of its newest revision.

export const RELEASE = 'release', HOOKS = 'hooks';
const kindRow = (kind: string) => `kind:${kind}`;
/** A row of the outline that stands for the release or for many objects, and for none by itself. */
export const isGroup = (id: string) => id === RELEASE || id === HOOKS || id.startsWith('kind:');

type Owned = {
  readonly id: string; readonly kind: string; readonly visual: VisualRef;
  /** The object. A row for many has none. */
  readonly member?: Member | undefined;
  readonly name?: string | undefined; /** What a row above says of the name already. */ readonly stem?: string | undefined; readonly namespace?: string | undefined;
  readonly face?: Face | undefined; readonly ready?: string | undefined; readonly detail?: string | undefined;
  readonly children?: readonly Owned[] | undefined;
};

/** From this many objects of one kind with nothing under them and nothing wrong, the kind stands for them. */
const FOLD_AT = 8;
const templateOf = (member: Member) => member.relation === 'controller' ? member.template ?? 0 : 0;
const wrong = (member: Member) => stateOf(member).role === 'error';

/** The state in a word, how many are ready, and the rest of what is known. */
function toldOf(member: Member): Pick<Owned, 'face' | 'ready' | 'detail'> {
  if (member.relation === 'hook') return { face: hookFace(member.hook.status), detail: member.live.state === 'absent' && member.hook.status !== 'Not run' ? 'removed' : undefined };
  const { live } = member, value = valueOf(live), { replicas, endpoints, type, problem } = value ?? {};
  // Nobody asked for the state of this object. Its absence says so once, below the outline, and not on every row.
  if (live.state === 'unknown' && !live.word) return {};
  const detail = [member.relation === 'controller' && member.template && rev(member.template), type, rolloutOf(member), isPod(member.ref) && (problem?.brief ?? problem?.title.split(': ')[0])].filter(Boolean).join(' · ') || undefined;
  if (endpoints && value?.state.role === 'info') {
    const all = endpoints.ready + endpoints.notReady, shown = all > 0 && endpoints.ready === all ? face('healthy', 'Ready') : face('info', all ? 'Not all ready' : 'No endpoints');
    return { face: live.state === 'stale' ? lastSeen(shown.label) : shown, ready: all ? `${endpoints.ready}/${all}` : undefined, detail };
  }
  const shown = bareFace(liveFace(live));
  return { face: type && shown.label === type ? undefined : shown, ready: replicas && `${replicas.ready}/${replicas.desired}`, detail };
}

/** What starts with the name of what it stands under says the rest of it. */
const stemOf = (name: string, above: string) => name.length > above.length + 1 && name.startsWith(`${above}-`) ? `${above}-` : undefined;

function outlineOf({ connection, release, visual, head, deployed, members, health }: ReleaseFacts, keeps?: ReadonlySet<Member>): readonly Owned[] {
  const owned = new Map<string, Member[]>(), known = new Set<string>(), home = homeOf(release);
  for (const member of members) {
    known.add(member.id);
    if (member.relation === 'controller') { const list = owned.get(member.owner); if (list) list.push(member); else owned.set(member.owner, [member]); }
  }
  const glyphs = new Map<string, VisualRef>();
  const glyph = (ref: Member['ref']) => { const key = `${ref.group}/${ref.kind}`, found = glyphs.get(key) ?? glyphOf(connection, ref); glyphs.set(key, found); return found; };
  const failing = (member: Member): boolean => isFailing(member) || (owned.get(member.id)?.some(failing) ?? false);
  /** Undefined: neither the object nor anything under it is asked for. */
  const place = (member: Member, above: string): Owned | undefined => {
    const { id, ref } = member, below = owned.get(id), stem = stemOf(ref.name, above) ?? stemOf(ref.name, release.name);
    const children = below && [...below].sort((a, b) => Number(wrong(b)) - Number(wrong(a)) || templateOf(b) - templateOf(a)).flatMap(item => place(item, ref.name) ?? []);
    if (keeps && !children?.length && !keeps.has(member)) return undefined;
    return { id, member, kind: ref.kind, name: ref.name, stem, visual: glyph(ref), ...toldOf(member), namespace: ref.namespace && ref.namespace !== home ? ref.namespace : undefined, children: children?.length ? children : undefined };
  };
  const placed = (list: readonly Member[]) => list.flatMap(item => place(item, release.name) ?? []);
  const roots: Member[] = [], hooks: Member[] = [], orphans: Member[] = [], alone = new Map<string, Member[]>();
  for (const member of members) {
    if (member.relation === 'hook') hooks.push(member);
    else if (member.relation === 'controller') { if (!known.has(member.owner)) orphans.push(member); }
    else if (owned.has(member.id) || failing(member)) roots.push(member);
    else { const { kind } = member.ref, list = alone.get(kind); if (list) list.push(member); else alone.set(kind, [member]); }
  }
  // The answer has the objects by kind. Those of a kind that is folded leave that order, and the others keep it.
  const folds = new Set([...alone].flatMap(([kind, list]) => list.length >= FOLD_AT ? [kind] : []));
  const single = new Set([...roots, ...[...alone].flatMap(([kind, list]) => folds.has(kind) ? [] : list)]), rank = (member: Member) => owned.has(member.id) || isWorkload(member.ref) ? 0 : isIssue(member) ? 1 : 2;
  const group = (id: string, kind: string, look: VisualRef, list: readonly Member[], more: Partial<Owned> = {}): readonly Owned[] => { const children = placed(list); return children.length ? [{ id, kind, visual: look, children, ...more }] : []; };
  const failed = hooks.filter(isFailing).length;
  const tree = [
    ...placed(members.filter(member => single.has(member)).sort((a, b) => rank(a) - rank(b))), ...placed(orphans),
    ...[...folds].sort((a, b) => Number(isWorkload(alone.get(b)![0].ref)) - Number(isWorkload(alone.get(a)![0].ref)) || a.localeCompare(b)).flatMap(kind => group(kindRow(kind), kind, glyph(alone.get(kind)![0].ref), alone.get(kind)!)),
    ...group(HOOKS, 'Hooks', { fallback: 'workflow' }, hooks, { detail: rev(head.number), face: failed ? face('error', `${amount(failed)} failed`) : undefined }),
  ];
  if (!tree.length) return [];
  const all = valueOf(health), own = headFace({ head });
  return [{ id: RELEASE, kind: 'Release', name: release.name, visual: releaseAmongOthers(connection, visual), face: own, ready: all?.ready === undefined || all.desired === undefined ? undefined : `${all.ready}/${all.desired}`,
    detail: deployed === undefined || deployed === head ? rev(head.number) : `${rev(deployed.number)} deployed · ${rev(head.number)} ${attemptWord(head.status)}`, children: tree }];
}

const branches = (rows: readonly Owned[], out: Owned[] = []): Owned[] => { for (const row of rows) if (row.children) { out.push(row); branches(row.children, out); } return out; };
/** Everything is open except a group that stands for many, unless it holds what is selected, and a ready set of Pods beside one that is not. */
function opensItself({ id, member, children }: Owned, siblings: ReadonlyMap<string, number>, selected: string | undefined) {
  if (!member) return !id.startsWith('kind:') || !!children?.some(child => child.id === selected);
  return member.relation !== 'controller' || siblings.get(member.owner) === 1 || !!children?.some(child => child.face?.role !== 'healthy');
}
/** `all`: what is asked for is in sight, whatever a person closed before. */
function openIn(groups: readonly Owned[], members: readonly Member[], opened: Readonly<Record<string, boolean>>, selected: string | undefined, all: boolean): ReadonlySet<string> {
  const siblings = new Map<string, number>();
  for (const member of members) if (member.relation === 'controller') siblings.set(member.owner, (siblings.get(member.owner) ?? 0) + 1);
  return new Set(groups.filter(row => all || (opened[row.id] ?? opensItself(row, siblings, selected))).map(({ id }) => id));
}
/** What a person opened and closed so far, with what they did now. */
const openedIn = (groups: readonly Owned[], open: ReadonlySet<string>, next: ReadonlySet<string>) => Object.fromEntries(groups.filter(({ id }) => next.has(id) !== open.has(id)).map(({ id }) => [id, next.has(id)]));

// ---- The cells ----

/** A name with what was looked for in it. What a row above says of it gives way first. */
function Found({ name, stem = '', matcher }: { readonly name: string; readonly stem?: string | undefined; readonly matcher: Matcher }) {
  const cut = stem.length, piece = (from: number, to: number) => { // A match can begin in the one part and end in the other.
    const text = name.slice(from, to);
    return <Highlight text={text} matcher={{ test: () => true, ranges: () => matcher.ranges(name).flatMap(([start, end]) => { const a = Math.max(start, from) - from, b = Math.min(end, to) - from; return b > a ? [[a, b] as const] : []; }) }} />;
  };
  return <span className={styles.found} {...tip(name)}>{cut > 0 && <span className={styles.foundStem}>{piece(0, cut)}</span>}<span className={styles.foundName}>{piece(cut, name.length)}</span></span>;
}

/** What the columns make room for: the longest of all rows, asked for or not and open or not, so that nothing moves while a person types or folds. */
type Room = { readonly placed: boolean; readonly kind: string; readonly lead: number; readonly state: number; readonly detail: string };
function roomIn(rows: readonly Owned[]): Room {
  let kind = '', detail = '', state = 0, deep = 0, placed = false;
  const visit = (list: readonly Owned[], level: number) => { for (const row of list) {
    if (row.kind.length > kind.length) kind = row.kind;
    placed ||= row.namespace !== undefined;
    if (row.detail && row.detail.length > detail.length) detail = row.detail;
    state = Math.max(state, row.face?.label.length ?? 0); deep = Math.max(deep, 20 * level + 7 * row.kind.length);
    if (row.children) visit(row.children, level + 1);
  } };
  visit(rows, 1);
  // The table makes room for two levels by itself.
  return { placed, kind, detail, state: Math.min(196, Math.max(112, 40 + 7 * state)), lead: 22 + Math.max(0, deep - 7 * kind.length - 52) };
}
/** The gap, the padding and the edges of the namespace beside a name. */
const CHIP = 18;
/** So many characters at the end of a name keep their room, and with a namespace beside it so many more. */
const KEPT = 10, KEPT_PLACED = 18;
/** The room of a name in the unit its cell is drawn in. */
const ems = (name: string) => wordRoom(name, 1) / 13;
const columnsOf = (stem: string, scale: number, room: Room, matcher: Matcher | undefined): readonly DataTableColumn<Owned>[] => [
  { id: 'kind', header: 'Kind', fit: 'id', lead: room.lead, text: () => room.kind, cell: ({ kind, visual }) => <Kind visual={visual}><Highlight text={kind} matcher={matcher} /></Kind> },
  { id: 'name', header: 'Name', fit: 'flex', stem, text: ({ name = '', namespace }) => [{ text: name, extra: namespace ? CHIP + wordRoom(namespace, scale) : 0 }], keepEnd: () => room.placed ? KEPT_PLACED : KEPT,
    cell: ({ name, stem: own, member, namespace, children }): ReactNode => name === undefined ? <Count value={children?.length ?? 0} /> : <div className={styles.measured}><span className={styles.named} data-strong={member ? undefined : ''}>
      {matcher?.test(name) ? <Found name={name} stem={own} matcher={matcher} /> : <MiddleEllipsis stem={own ?? ''} tail={member && isPod(member.ref) ? podTail() : NAME_END}>{name}</MiddleEllipsis>}
      {namespace && <span className={styles.place} style={{ '--whole': ems(name), '--rest': ems(own ? `…${name.slice(own.length)}` : name) } as CSSProperties}><Chip size="small" tip={`Namespace ${namespace}`}>{namespace}</Chip></span>}</span></div> },
  { id: 'state', header: 'State', fit: 'fixed', width: room.state, cell: ({ face: shown }) => shown && <Word face={shown} /> },
  { id: 'ready', header: 'Ready', fit: 'fixed', width: 62, align: 'end', cell: ({ ready }) => ready },
  { id: 'detail', header: 'Detail', fit: 'flex', text: () => room.detail, cell: ({ detail }) => detail && <Text tone="muted">{detail}</Text> },
];

// ---- What is asked for ----

const failingRows = (members: readonly Member[]) => {
  const failing = members.filter(isFailing), byId = new Map(members.map(item => [item.id, item])), explained = new Set<string>();
  // Of a chain from a Deployment down to its Pod, the Pod is the one problem.
  for (const member of failing) for (let at: Member | undefined = member; at?.relation === 'controller';) { explained.add(at.owner); at = byId.get(at.owner); }
  return failing.filter(({ id, ref, relation }) => isPod(ref) || relation === 'hook' || !explained.has(id));
};
const problemsIn = (members: readonly Member[]) => failingRows(members).length;

/** That nothing is wrong is said only where every state was read and is of now. */
export function ProblemsToggle({ members, pressed, setParams }: { readonly members: readonly Member[]; readonly pressed: boolean; readonly setParams: ReleaseAct['setParams'] }) {
  const count = useMemo(() => problemsIn(members), [members]), clear = useMemo(() => !members.some(({ live, relation }) => relation !== 'hook' && (live.state === 'stale' || live.state === 'denied' || live.state === 'unknown')), [members]);
  return <Button icon={count ? 'status-error' : clear ? 'status-success' : 'circle-help'} pressed={pressed} disabledReason={count || pressed || !clear ? undefined : 'No problems'} onClick={() => { setParams({ problems: pressed ? undefined : '1' }); }}>{`Problems ${amount(count)}`}</Button>;
}

function KindFilter({ members, connection, chosen, choose }: { readonly members: readonly Member[]; readonly connection: Connection; readonly chosen: readonly string[]; readonly choose: (kinds: readonly string[]) => void }) {
  const [open, setOpen] = useState(false), anchor = useRef<HTMLSpanElement>(null), id = useId();
  const items = useMemo((): readonly FilterListItem[] => {
    const kinds = new Map<string, { count: number; readonly visual: VisualRef }>();
    if (open) for (const { ref } of members) { const seen = kinds.get(ref.kind); if (seen) seen.count += 1; else kinds.set(ref.kind, { count: 1, visual: glyphOf(connection, ref) }); }
    return [...kinds].sort(([a], [b]) => a.localeCompare(b)).map(([kind, { count, visual }]) => ({ id: kind, label: kind, count, visual, checked: chosen.includes(kind) }));
  }, [open, members, connection, chosen]);
  const close = (back: boolean) => { setOpen(false); if (back) anchor.current?.querySelector('button')?.focus({ preventScroll: true }); };
  return <span ref={anchor}>
    <Button chevron aria-expanded={open} aria-controls={open ? id : undefined} pressed={chosen.length > 0} onClick={() => { setOpen(!open); }}>{chosen.length === 1 ? chosen[0] : chosen.length ? `${chosen.length} kinds` : 'Kind'}</Button>
    {open && <PopoverPanel id={id} label="Kind" anchor={anchor} width={300} align="start" onClose={close}>
      <FilterList label="Kind" groups={[{ id: 'kind', label: 'Kind', items }]} onChange={(_, kind, checked) => { choose(checked ? [...chosen, kind] : chosen.filter(item => item !== kind)); }} />
    </PopoverPanel>}
  </span>;
}

/** What a person asks of the outline. It stands in the address of the page. */
function askedIn(params: Params) {
  const query = params.find?.trim() ?? '', kinds = chosenIn(params, 'kinds'), problems = params.problems === '1';
  return { query, kinds, problems, any: query !== '' || kinds.length > 0 || problems };
}
export function useOutline(facts: ReleaseFacts, params: Params) {
  const { find, kinds: some, problems: only } = params, { members } = facts;
  const asked = useMemo(() => askedIn({ find, kinds: some, problems: only }), [find, some, only]);
  const matcher = useMemo(() => { const made = createMatcher(asked.query); return asked.query && !('error' in made) ? made : undefined; }, [asked.query]);
  const found = useMemo(() => {
    if (!asked.any) return undefined;
    const kinds = new Set(asked.kinds);
    return new Set(members.filter(member => (!kinds.size || kinds.has(member.ref.kind)) && (!matcher || matcher.test(`${member.ref.kind} ${member.ref.name}`)) && (!asked.problems || isFailing(member))));
  }, [members, asked, matcher]);
  return { ...asked, matcher, found };
}
export type Outline = ReturnType<typeof useOutline>;

export function OutlineTools({ facts, act, params, outline: { kinds, problems, found } }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly params: Params; readonly outline: Outline }) {
  const { members, connection } = facts;
  return <>
    <div className={styles.find}><SearchField label="Find an object" placeholder="Find" value={params.find ?? ''} count={found ? `${amount(found.size)} of ${amount(members.length)}` : ''} onValueChange={find => { act.setParams({ find: find || undefined }); }} /></div>
    <KindFilter members={members} connection={connection} chosen={kinds} choose={next => { act.setParams({ kinds: conditionOf(...next) }); }} />
    <ProblemsToggle members={members} pressed={problems} setParams={act.setParams} />
  </>;
}

type OwnershipProps = {
  readonly facts: ReleaseFacts; readonly outline: Outline; readonly selected: string | undefined; readonly select: (id: string) => void; readonly open: (id: string) => void;
  /** What a person opened or closed, when the owner keeps it across the tabs. */
  readonly opened: Readonly<Record<string, boolean>>; readonly onOpened: (opened: Readonly<Record<string, boolean>>) => void;
};
function drawn(facts: ReleaseFacts, keeps?: ReadonlySet<Member>) { const rows = outlineOf(facts, keeps); return { rows, groups: branches(rows), room: roomIn(rows) }; }
const keyOf = ({ id }: Owned) => id, childrenOf = ({ children }: Owned) => children;
export function Ownership({ facts, outline: { matcher, found, any, query, kinds }, selected, select, open: openObject, opened, onOpened }: OwnershipProps) {
  const { members, release } = facts;
  const all = useMemo(() => drawn(facts), [facts]), some = useMemo(() => found && drawn(facts, found), [facts, found]);
  const { rows, groups } = some ?? all, { room } = all;
  const open = useMemo(() => openIn(groups, members, opened, selected, any), [groups, members, opened, selected, any]);
  const nest = useMemo((): DataTableNest<Owned> => ({ children: childrenOf, open, onOpenChange: next => { onOpened({ ...opened, ...openedIn(groups, open, next) }); } }), [open, opened, onOpened, groups]);
  const scale = useTextScale(), columns = useMemo(() => columnsOf(`${release.name}-`, scale, room, matcher), [release.name, scale, room, matcher]);
  if (!members.length) return <NoContents title="Ownership" facts={facts} />;
  if (!rows.length) return query || kinds.length ? <EmptyState icon="search-x" title="No match" /> : <EmptyState icon="circle-check" title="No problems" hint={coverageLine(facts) || undefined} />;
  return <DataTable label={`Ownership of ${release.name}`} rows={rows} columns={columns} getRowKey={keyOf} nest={nest} rowsAreImmutable current={selected}
    // Enter comes as a click without a pointer.
    onRowActivate={({ id }, { detail }) => { if (detail === 1) select(id); else openObject(id); }} onRowFocus={row => { if (row && row.id !== selected) select(row.id); }} />;
}
