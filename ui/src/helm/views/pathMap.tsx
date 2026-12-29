import { Badge, Button, DataTable, FieldPath, IdentityCell, InspectorPanel, ListRows, ResourceGlyph, Stack, Text, tip, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import type { Edge, ObjectRef, ReleaseFacts } from './facts';
import { LayerCard } from './layerCard';
import { Layers, reachOf, type Lane } from './layers';
import { ObjectMark } from './objectMark';
import { glyphOf } from './objects';
import { Word } from './parts';
import { laneNames, pathOf, type PathLane, type PathMap, type PathNode, type Pip } from './path';
import { Kind } from './refs';
import styles from './layers.module.css';
import views from './views.module.css';

// ---- Cards ----

const spoken = ({ ref, title, of, count, lines }: PathNode) => [ref.kind, title, of && `of ${of}`, count && `${count} ready`, ...lines].filter(Boolean).join(', ');
/** So many Pods stand on a card. The count beside them is whole. */
const PIPS = 12;
const Pips = ({ pods, count, selected, onSelect }: { readonly pods: readonly Pip[]; readonly count: string | undefined; readonly selected: string | undefined; readonly onSelect: (id: string) => void }) => <div className={styles.pips}>
  {pods.slice(0, PIPS).map(({ id, name, state }) => <button key={id} type="button" tabIndex={-1} className={styles.pip} data-role={state.role} data-on={id === selected || undefined} aria-label={`Pod ${name}, ${state.label}`} aria-pressed={id === selected} {...tip(`${name} · ${state.label}`)} onClick={() => { onSelect(id); }} />)}
  {count && <span className={styles.count}>{count}</span>}
</div>;
const Card = ({ node: { ref, pods, count, ...node }, facts: { connection }, selected, onSelect }: { readonly node: PathNode; readonly facts: ReleaseFacts; readonly selected: string | undefined; readonly onSelect: (id: string) => void }) =>
  <LayerCard mark={<ObjectMark connection={connection} of={ref} />} title={node.title} lines={node.lines} tone={node.tone} state={node.state} of={node.of}>
    {(pods || count) && <Pips pods={pods ?? []} count={count} selected={selected} onSelect={onSelect} />}
  </LayerCard>;

type PathViewProps = { readonly facts: ReleaseFacts; readonly map: PathMap; readonly on: string | undefined; /** The card that the inspector is about, or that has the Pod on it. */ readonly card: string | undefined; readonly pod: string | undefined; readonly select: (id: string | undefined) => void; readonly open: (id: string) => void };
export function PathGraph({ facts, map, on, card, pod, select, open }: PathViewProps) {
  const lanes = useMemo(() => (Object.entries(laneNames) as [PathLane, string][]).flatMap(([id, label]): Lane | [] => map.strands.some(({ cells }) => cells[id]?.length) ? { id, label } : []), [map]);
  const line = map.lines.some(({ id, edge }) => edge && id === on) ? on : undefined;
  // What the page looks at by itself fades nothing.
  const strong = useMemo(() => on !== undefined && card !== undefined && !line ? reachOf(map.lines, card) : undefined, [map, on, card, line]);
  return <Layers label={`Path of ${facts.release.name}`} lanes={lanes} strands={map.strands} lines={map.lines} selected={line ? undefined : card} choice={on} line={line} strong={strong} onSelect={select} onOpen={open} onLine={select}
    lineName={id => { const item = map.lines.find(({ id: own }) => own === id); return item?.edge && `${map.nodes.get(item.from)!.title} to ${map.nodes.get(item.to)!.title}, ${item.edge.fault ?? item.edge.field}`; }}
    nameOf={id => spoken(map.nodes.get(id)!)} card={id => <Card node={map.nodes.get(id)!} facts={facts} selected={pod} onSelect={select} />} />;
}

// ---- The same as a list ----

type Row = { readonly node: PathNode; readonly to: string };
export function PathList({ facts, edges, select, open }: { readonly facts: ReleaseFacts; readonly edges: readonly Edge[] } & Pick<PathViewProps, 'select' | 'open'>) {
  const { connection } = facts;
  const rows = useMemo(() => {
    const { nodes, strands, lines } = pathOf(facts, edges, { whole: true }), next = new Map<string, string[]>();
    for (const { from, to } of lines) next.set(from, [...next.get(from) ?? [], nodes.get(to)!.title]);
    return strands.flatMap(({ cells }) => Object.values(cells).flat()).map((id): Row => ({ node: nodes.get(id)!, to: (next.get(id) ?? []).join(', ') }));
  }, [facts, edges]);
  const stateOf = ({ lines, count, state, ref }: PathNode) => [count && `${count} ready`, ...lines.filter(line => line !== state?.label && line !== ref.kind)].filter(Boolean).join(' · ');
  const columns = useMemo((): readonly DataTableColumn<Row>[] => [
    { id: 'name', header: 'Name', fit: 'id', text: ({ node }) => node.title, cell: ({ node }) => <IdentityCell name={node.title} /> },
    { id: 'kind', header: 'Kind', fit: 'fixed', width: 112, cell: ({ node }) => <Kind visual={glyphOf(connection, node.ref)}>{node.ref.kind}</Kind> },
    { id: 'state', header: 'State', fit: 'flex', text: ({ node }) => [node.state?.label, stateOf(node)].filter(Boolean).join(' · '), cell: ({ node }) => node.state ? <Word face={{ ...node.state, label: [node.state.label, stateOf(node)].filter(Boolean).join(' · ') }} /> : <Text tone="muted">{stateOf(node)}</Text> },
    { id: 'to', header: 'Leads to', fit: 'flex', text: row => row.to, cell: row => row.to },
  ], [connection]);
  return <DataTable label={`Path of ${facts.release.name}`} rows={rows} columns={columns} getRowKey={({ node }) => node.id} onRowActivate={({ node }) => { open(node.id); }} onRowFocus={row => { if (row) select(row.node.id); }} />;
}

// ---- What stands beside it ----

const SHOWN = 6;
/** What leads to an object, and where it leads, with the field that says so. A Pod has those of its workload. */
export function Connections({ facts, edges, id, select }: { readonly facts: ReleaseFacts; readonly edges: readonly Edge[]; readonly id: string | undefined; readonly select: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const refs = useMemo(() => new Map<string, ObjectRef>([...facts.members, ...facts.neighbours].map(item => [item.id, item.ref])), [facts]);
  const near = edges.flatMap(edge => { const other = edge.from === id ? edge.to : edge.to === id ? edge.from : undefined, ref = other === undefined ? undefined : refs.get(other); return other !== undefined && ref ? [{ edge, other, ref }] : []; }).sort((a, b) => Number(!!b.edge.fault) - Number(!!a.edge.fault));
  if (!near.length) return null;
  return <Stack gap={4}>
    <Text variant="title">Connections</Text>
    <ListRows label="Connections" rows={(all ? near : near.slice(0, SHOWN)).map(({ edge, other, ref }) => ({ id: `${edge.from}>${edge.to}`, title: ref.name, detail: edge.fault ? <span className={views.facts}>{edge.fault}<FieldPath path={edge.field} /></span> : <FieldPath path={edge.field} />, meta: edge.named ? 'Named' : undefined, tip: `${ref.kind} ${ref.name} · ${edge.field}`,
      icon: edge.fault ? <Badge status="error" label={edge.fault} focusable={false} /> : <ResourceGlyph {...glyphOf(facts.connection, ref)} decorative />, onActivate: () => { select(other); } }))} />
    {near.length > SHOWN && !all && <Stack direction="row"><Button size="row" variant="ghost" onClick={() => { setAll(true); }}>{`${near.length - SHOWN} more`}</Button></Stack>}
  </Stack>;
}

/** One card that stands for several. */
export const FoldInspector = ({ node: { title, ref, lines, fold = [] }, connection, select }: { readonly node: PathNode; readonly connection: ReleaseFacts['connection']; readonly select: (id: string) => void }) =>
  <InspectorPanel title={title} visual={glyphOf(connection, ref)} meta={lines.join(' · ') || undefined}>
    <ListRows label={title} rows={fold.map(({ id, ref: { name }, state }) => ({ id, icon: <ResourceGlyph {...glyphOf(connection, ref)} decorative />, title: name, meta: state.role === 'info' ? undefined : state.label, onActivate: () => { select(id); } }))} />
  </InspectorPanel>;
