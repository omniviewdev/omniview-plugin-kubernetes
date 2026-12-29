import { Chip, DataTable, EmptyState, FieldPath, ListRows, LoadingBody, SectionCard, SegmentedControl, Text, type DataTableColumn, type ListRow } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { isLost, laneNames, laneOf, mapOf, objectIn, reasonOf, totalsOf, wordOf, type Affected as Answer, type AffectedLane, type AffectedNode, type Effect, type EffectKind } from './affecting';
import { Mark } from './changing';
import { nameOf, valueOf, whyNot, type ChangeFacts, type Known, type ReleaseName } from './facts';
import { LayerCard, saidOf } from './layerCard';
import { Layers, reachOf, type Lane } from './layers';
import { ObjectMark } from './objectMark';
import { titleOf, withPlace } from './objects';
import { titleIn, type ChangePlan } from './operations';
import { Marks, Unknown, Word } from './parts';
import { LISTED_FROM } from './path';
import { Ref, RefIn, Refs } from './refs';
import styles from './views.module.css';
import { amount, face } from './words';

type AffectedProps = { readonly plan: ChangePlan; readonly facts: ChangeFacts; readonly answer: { readonly state: 'reading' } | Known<Answer> };
/** The second view of a review. It asks nothing of the person, and nothing waits for it. */
export function Affected({ plan, facts, answer }: AffectedProps) {
  // A plan is made again while somebody looks. What was chosen stays where the new one has it too.
  const [view, setView] = useState<View>({});
  if (answer.state === 'reading') return <SectionCard title="Affected"><LoadingBody label="Affected" columns={3} /></SectionCard>;
  const found = valueOf(answer);
  if (!found) return <SectionCard title="Affected"><EmptyState compact icon="circle-help" title="Affected unknown" hint={answer.state === 'known' || answer.state === 'stale' ? undefined : whyNot(answer)} /></SectionCard>;
  return <Found plan={plan} facts={facts} found={found} view={view} setView={setView} />;
}

type View = { readonly only?: EffectKind | undefined; readonly selected?: string | undefined; readonly asList?: boolean | undefined; readonly open?: boolean | undefined };
const LEFT = 20;

const spoken = ({ ref, title, of, change, lines }: AffectedNode) => [ref.kind, title, of && `of ${of}`, change && { create: 'created', change: 'changed', delete: 'deleted' }[change.action as 'create' | 'change' | 'delete'], ...lines.map(saidOf)].filter(Boolean).join(', ');
function Found({ plan, facts: { connection, release }, found, view, setView }: { readonly plan: ChangePlan; readonly facts: ChangeFacts; readonly found: Answer; readonly view: View; readonly setView: (view: View) => void }) {
  const { effects, followers, unread, unreadObjects, more, notJudged, moreNotJudged, beyond } = found;
  const { selected, asList, open } = view, only = view.only && found.totals[view.only] ? view.only : undefined, left = notJudged.length + moreNotJudged;
  const map = useMemo(() => mapOf(found, plan, nameOf(release)), [found, plan, release]);
  const listed = asList ?? map.nodes.size > LISTED_FROM, card = selected !== undefined && map.nodes.has(selected) ? selected : undefined, id = card && objectIn(card);
  const lanes = useMemo(() => (Object.entries(laneNames) as [AffectedLane, string][]).flatMap(([lane, label]): Lane | [] => map.strands.some(({ cells }) => cells[lane]?.length) ? { id: lane, label } : []), [map]);
  const strong = useMemo(() => {
    if (card) return reachOf(map.lines, card);
    if (!only) return undefined;
    const hit = [...map.nodes.values()].filter(node => node.effects.includes(only)).map(node => node.id), by = new Set(effects.flatMap(effect => effect.kind === only ? effect.by.map(from => `change:${from}`) : []));
    return new Set([...hit, ...by]);
  }, [map, card, only, effects]);
  const unknowns = [...unread.map(({ kind, namespace, why }) => `${kind} in ${namespace}: ${whyNot(why)}`), ...unreadObjects.map(titleIn), ...(beyond ? ['Webhooks and other namespaces: not read'] : [])];
  const count = (action: string) => plan.objects.filter(object => object.action === action).length;
  const about = !card || !id ? [] : card.startsWith('change:') ? effects.filter(({ by }) => by.includes(id)).map((effect, index): ListRow => ({ id: `${index}`, title: <Ref connection={connection} of={effect.object.ref} home={release} />, detail: <FieldPath path={effect.field} />, meta: wordOf(effect) }))
    : [...effects.filter(effect => effect.object.id === id && laneOf(effect) === (card.startsWith('on:') ? 'on' : 'pods')).map(effect => ({ id: effect.kind, title: wordOf(effect), detail: <FieldPath path={effect.field} /> })),
      ...(card.startsWith('on:') ? followers.filter(({ object }) => object.id === id).map(({ of, field }) => ({ id: of, title: <RefIn connection={connection} id={of} home={release} />, detail: <FieldPath path={field} />, meta: 'Leads to' })) : [])];
  return <SectionCard title="Affected" actions={<div className={styles.group}><Marks added={count('create')} changed={count('change')} removed={count('delete')} />
    {map.nodes.size > 0 && <SegmentedControl label="Show as" value={listed ? 'list' : 'map'} onValueChange={next => { setView({ ...view, asList: next === 'list' }); }} options={[{ value: 'map', label: 'Map', icon: 'waypoints' }, { value: 'list', label: 'List', icon: 'list' }]} />}</div>}>
    <div className={styles.effects}><div className={styles.group} role="group" aria-label="Effects">
      {totalsOf(found).map(({ kind, label, tone }) => <Chip key={kind} tone={tone} pressed={only === kind} onClick={() => { setView({ ...view, selected: undefined, only: only === kind ? undefined : kind }); }}>{label}</Chip>)}
      {unknowns.length > 0 && <><Text tone="muted">{amount(unknowns.length)}</Text><Unknown word why={unknowns.slice(0, 5).join(' · ')} /></>}
      {left > 0 && <Chip pressed={!!open} onClick={() => { setView({ ...view, open: !open }); }}>{`${amount(left)} not judged`}</Chip>}
      {!effects.length && !unknowns.length && !left && <Text tone="muted">Nothing else affected</Text>}
      {map.quiet > 0 && <Text tone="muted">{`${amount(map.quiet)} without effect`}</Text>}
      {more > 0 && <Text tone="muted">{`+${amount(more)} not listed`}</Text>}
    </div></div>
    {left > 0 && open && <div className={styles.effects}><ListRows label="Not judged" rows={[...notJudged.slice(0, LEFT).map(item => ({ id: item.id, title: <RefIn connection={connection} id={item.id} home={release} />, meta: reasonOf(item) })), ...(left > LEFT ? [{ id: 'more', title: <Text tone="muted">{`+${amount(left - LEFT)}`}</Text> }] : [])]} /></div>}
    {map.nodes.size > 0 && (listed ? <EffectList connection={connection} home={release} effects={only ? effects.filter(({ kind }) => kind === only) : effects} unread={only ? [] : unread} /> : <div className={styles.affected}>
      <Layers label="What the change affects" lanes={lanes} strands={map.strands} lines={map.lines} selected={card} choice={selected} strong={strong} nameOf={at => spoken(map.nodes.get(at)!)}
        onSelect={next => { setView({ ...view, only: undefined, selected: next === selected ? undefined : next }); }}
        card={at => { const { ref, change, ...node } = map.nodes.get(at)!; return <LayerCard mark={<>{change && <Mark object={change} />}<ObjectMark connection={connection} of={ref} /></>} title={node.title} lines={node.lines} tone={node.tone} state={node.state} of={node.of} />; }} />
    </div>)}
    {!listed && about.length > 0 && <div className={styles.effects}><ListRows label="Why" rows={about} /></div>}
  </SectionCard>;
}

type Row = { readonly id: string; readonly name: string; readonly effect?: Effect | undefined; readonly why?: string | undefined; readonly by: string };
/** The worst effects first, as the answer has them. */
function EffectList({ connection, home, effects, unread }: Pick<Answer, 'effects' | 'unread'> & { readonly connection: ChangeFacts['connection']; readonly home: ReleaseName }) {
  const rows = useMemo((): readonly Row[] => [
    ...effects.map((effect): Row => ({ id: `${effect.kind}:${effect.object.id}`, name: titleOf(effect.object.ref), effect, by: effect.by.map(id => id.slice(id.lastIndexOf('/') + 1)).join(' ') })),
    ...unread.map(({ kind, namespace, why }): Row => ({ id: `unread:${kind}/${namespace}`, name: `${kind} in ${namespace}`, why: whyNot(why), by: '' })),
  ], [effects, unread]);
  const columns: readonly DataTableColumn<Row>[] = [
    { id: 'name', header: 'Object', fit: 'id', text: ({ name, effect }) => effect ? withPlace(effect.object.ref.name, effect.object.ref, home) : name, cell: ({ name, effect }) => effect ? <Ref connection={connection} of={effect.object.ref} home={home} /> : name },
    { id: 'effect', header: 'Effect', fit: 'flex', text: ({ effect }) => effect ? wordOf(effect) : 'Unknown', cell: ({ effect, why }) => !effect ? <Unknown word why={why} /> : isLost(effect.kind) ? <Word face={face('error', wordOf(effect))} /> : ['spare', 'unscaled', 'idle', 'old', 'waits'].includes(effect.kind) ? <Word face={face('attention', wordOf(effect))} /> : wordOf(effect) },
    { id: 'by', header: 'Because of', fit: 'flex', text: row => row.by, cell: ({ effect }) => effect && <Refs connection={connection} ids={effect.by} home={home} /> },
  ];
  return <DataTable label="Effects as a list" rows={rows} columns={columns} getRowKey={row => row.id} maxHeight={420} />;
}
