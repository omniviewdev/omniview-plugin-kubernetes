import { Badge, Button, Chip, DataTable, EmptyState, IconButton, LoadingBody, Notice, Select, Status, Text, TextInput, tip, type DataTableColumn } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { age, Unknown, useNow, type Subject } from '../helm';

import { useAnswer } from './ask';
import { FieldSide, fieldWidth, Front, ObjectName, short, Sign, useWayBack } from './entries';
import { isMore, liveIn, objectKey, type FieldChange, type Live, type LiveObject } from './facts';
import styles from './kustomize.module.css';
import { YamlOfBoth, type InCluster } from './objects';
import { Problems } from './problems';
import { liveSaid, verdictOf } from './says';
import { titleOf } from './words';

// What a kustomization renders beside what a cluster has. It reads and changes nothing. What only the cluster has is not said: nobody knows whether it came from this folder.

type Row = { readonly key: string; readonly object: LiveObject; readonly stands: 'missing' | 'differs' | 'more' | 'unknown'; readonly first: boolean; readonly field?: FieldChange | undefined; readonly renamed?: boolean; readonly more?: number };
const More = ({ count }: { readonly count?: number }) => <Badge icon="layers" tone="neutral" label="More in the cluster" count={count} focusable={false} />;
const standsOf = ({ state }: LiveObject): Row['stands'] => state === 'absent' || state === 'newName' ? 'missing' : state === 'differs' || state === 'more' ? state : 'unknown';
/** Those that nobody could compare come last. */
export function rowsOf({ objects }: Live): readonly Row[] {
  const order = ['missing', 'differs', 'more', 'unknown'];
  return [...objects].sort((a, b) => order.indexOf(standsOf(a)) - order.indexOf(standsOf(b))).flatMap((object): readonly Row[] => {
    const stands = standsOf(object), of = { object, stands }, key = objectKey(object);
    const lines = stands === 'differs' || stands === 'more' ? [...(object.renamed ? [{ renamed: true }] : []), ...object.fields.map(field => ({ field })), ...(object.more ? [{ more: object.more }] : [])] : [];
    return (lines.length ? lines : [{}]).map((line, at) => ({ ...of, ...line, key: `${key} ${at}`, first: at === 0 }));
  });
}
const textOf = ({ object, field }: Row) => [titleOf(object), object.namespace, object.owner, field?.path].filter(Boolean).join(' ');
const lastOf = ({ by, change }: FieldChange) => by && change !== 'kept' ? `Last by ${by}` : undefined;
function InFiles({ of: { stands, field } }: { readonly of: Row }) { return stands === 'differs' || stands === 'more' ? field ? isMore(field) ? <Text tone="muted">–</Text> : liveSaid(field) ? <Text>Here</Text> : <FieldSide field={field} side="from" /> : null : <Text>Here</Text>; }
function Live({ of: { stands, field, object: { state } } }: { readonly of: Row }) {
  if (stands === 'differs' || stands === 'more') return field ? liveSaid(field) ? <span className={styles.line}><Text>{liveSaid(field)}</Text>{field.unsure && <Unknown why="Nobody can say whether an apply removes it" />}{lastOf(field) && <Text tone="muted">{lastOf(field)}</Text>}</span> : <FieldSide field={field} side="to" /> : null;
  const { word } = verdictOf(state);
  return stands === 'missing' ? <Text>{verdictOf('absent').word}</Text> : <span className={styles.line}><Unknown word />{word !== 'Unknown' && <Text tone="muted">{word}</Text>}</span>;
}
const columnsOf = (files: string, cluster: string, open: (key: string) => void, narrow: boolean): readonly DataTableColumn<Row>[] => [
  { id: 'object', header: 'Object', fit: 'flex', required: true, text: textOf, cell: ({ key, first, stands, object }) => first && <span className={styles.line}>{stands === 'unknown' ? <Unknown /> : stands === 'more' ? <More /> : <Sign of={stands === 'missing' ? 'added' : 'changed'} label={stands === 'missing' ? 'Not in the cluster' : undefined} />}<ObjectName object={object} open={() => { open(key); }} narrow={narrow} />{object.owner && <Text tone="muted">{object.owner}</Text>}</span> },
  { id: 'field', header: 'Field', fit: 'flex', text: ({ field }) => [{ text: short(field?.path ?? ''), font: 'mono' }], cell: ({ field, renamed, more, object }) => field ? <code className={styles.path} {...tip(field.path)}><Front>{short(field.path)}</Front></code> : renamed || object.state === 'newName' ? <Chip size="small" tone="muted">New name</Chip> : more ? <Text tone="muted">{`+${more} fields`}</Text> : null },
  { id: 'files', header: files, fit: 'id', text: ({ field }) => field && !liveSaid(field) ? fieldWidth(field, 'from') : 'Here', cell: row => <InFiles of={row} /> },
  { id: 'cluster', header: cluster, fit: 'id', text: ({ field, stands, object: { state } }) => field ? liveSaid(field) ? [{ text: [liveSaid(field), lastOf(field)].filter(Boolean).join('  '), extra: 40 }] : fieldWidth(field, 'to') : stands === 'unknown' ? [{ text: `Unknown ${verdictOf(state).word}`, extra: 40 }] : 'Not there', cell: row => <Live of={row} /> },
];

type TableProps = { readonly plugin: string; readonly folder: string; readonly path: string; readonly turn: number; readonly live: Live; readonly title: string; readonly cluster: string; readonly at: InCluster | undefined };
function Table({ plugin, folder, path, turn, live, title, cluster, at }: TableProps) {
  const [chosen, choose] = useState<string>(), rows = useMemo(() => rowsOf(live), [live]), open = rows.find(({ key }) => key === chosen), narrow = open !== undefined, columns = useMemo(() => columnsOf(title, cluster, choose, narrow), [title, cluster, narrow]), within = useWayBack(open?.object);
  if (!rows.length) return live.more ? null : live.matches ? <EmptyState icon="check" title="Matches the files" /> : <EmptyState icon="box" title="No objects" />;
  return <div ref={within} className={styles.objects} data-open={open !== undefined || undefined}>
    <div className={styles.table}><DataTable label="Differences" rows={rows} columns={columns} getRowKey={({ key }) => key} rowsAreImmutable onRowActivate={({ key }) => { choose(key); }} /></div>
    {open && <aside className={styles.side} aria-label={textOf(open)}><YamlOfBoth plugin={plugin} folder={folder} turn={turn} from={path} to={path} before={open.object} after={at && (open.stands === 'differs' || open.stands === 'more') ? open.object : undefined} live={at} differs={open.object.fields.some(field => field.hidden && !liveSaid(field))} close={() => { choose(undefined); }} /></aside>}
  </div>;
}

/** Asks for the namespace of the objects that name none. The page never takes the one of a context. */
function Home({ live: { homeless, namespaces }, choose }: { readonly live: Live; readonly choose: (home: string) => void }) {
  const [typed, type] = useState('');
  return <div className={styles.line}><Text>{`Namespace for ${homeless.toLocaleString('en-US')} objects`}</Text>
    {namespaces.length ? <Select label="Namespace" value="" onValueChange={choose} options={[{ value: '', label: 'Choose…', disabled: true }, ...namespaces.map(name => ({ value: name, label: name }))]} />
      : <><TextInput label="Namespace" value={typed} onValueChange={type} /><Button size="compact" disabledReason={typed.trim() ? undefined : 'Type a namespace'} onClick={() => { choose(typed.trim()); }}>Compare</Button></>}</div>;
}

type Props = { readonly plugin: string; readonly folder: string; readonly path: string; readonly title: string; readonly connection: ConnectionV1; readonly connect: ConnectionsHostV1['connect']; readonly home: string | undefined; readonly setHome: (home: string | undefined) => void; readonly turn: number; readonly refresh: () => void };
/** Whom a question about a cluster goes to. A page may ask no connection without a type, and every cluster has namespaces. */
function useCluster(plugin: string, connection: string, enabled: boolean): { readonly subject?: Subject | undefined; readonly failed: boolean } {
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection }, type: 'k8s:/namespaces', enabled });
  const subject = useMemo(() => { if (!data) return; const { route, provider, authority, type, scope } = data.target; return { route, typeTarget: { provider, authority, type, scope } }; }, [data]);
  return { subject, failed: !data && !!error };
}

/** It reads by itself while the connection is connected, and never connects one. What it read stays while the page is open, with its age, but not once the login or the right to it is gone. */
export function LiveComparison({ plugin, folder, path, title, connection, connect, home, setHome, turn, refresh }: Props) {
  const { key, name, state, word, role, busy } = connection, isOpen = state === 'connected', may = state !== 'unauthorized' && state !== 'forbidden';
  const [stopped, stop] = useState<string>(), [refused, refuse] = useState<string>(), of = `${turn} ${home ?? ''} ${isOpen}`, held = stopped === of;
  const { subject, failed } = useCluster(plugin, key, isOpen);
  const { value, last, fault: refusal, reading } = useAnswer(plugin, 'kustomize.live', may ? { folder, path, ...(home ? { home } : {}) } : undefined, liveIn, `${turn} ${isOpen}`, { paused: !isOpen || held || !subject, about: key, subject });
  const { live, problems = [] } = (isOpen ? value : value ?? last) ?? {}, now = useNow(live?.at), fault = failed ? 'Cluster not readable' : refusal, found = live && !live.homeless ? live : undefined;
  const missing = found?.objects.filter(object => standsOf(object) === 'missing').length ?? 0, differs = found?.objects.filter(object => standsOf(object) === 'differs').length ?? 0, more = found?.objects.filter(object => standsOf(object) === 'more').length ?? 0, unknown = (found?.objects.length ?? 0) - missing - differs - more;
  const press = () => { refuse(undefined); void connect(key).then(answer => { if (!answer.ok && !answer.cancelled) refuse(answer.reason); }); };
  return <>
    <div className={styles.object}>
      {home && <><Text tone="muted">Namespace</Text><Chip size="small" tone="muted">{home}</Chip><IconButton icon="pencil" size="row" label="Other namespace" onClick={() => { setHome(undefined); }} /></>}
      {found && <>{missing > 0 && <Sign of="added" label="Not in the cluster" count={missing} />}{differs > 0 && <Sign of="changed" count={differs} />}{more > 0 && <More count={more} />}<Text tone="muted">{`${found.matches.toLocaleString('en-US')} match`}</Text>{more > 0 && !missing && !differs && !unknown && !found.more && <Text>Has all of the files</Text>}
        {unknown > 0 && <Unknown word why={`${unknown} objects`} />}{found.more > 0 && <Text tone="muted">{`First ${(found.objects.length + found.matches).toLocaleString('en-US')}`}</Text>}</>}
      {!isOpen && <><Status role={role}>{busy === 'connecting' ? 'Connecting' : word}</Status><Button size="compact" disabledReason={busy ? word : undefined} onClick={press}>Connect</Button></>}
      {live && (!isOpen || Date.parse(now) - Date.parse(live.at) >= 60_000) && <Text tone="muted">{`Read ${age(live.at, now)} ago`}</Text>}
      {refused && <Status role="error">{refused}</Status>}
      {reading && isOpen && live && <Status role="progress">Reading</Status>}{reading && isOpen && <Button size="compact" icon="square" onClick={() => { stop(of); }}>Stop</Button>}{held && live && <Text tone="muted">Stopped</Text>}
    </div>
    {problems.length > 0 && <><div className={styles.line}><Unknown word why="The kustomization has no result" /></div><div className={styles.problems}><Problems problems={problems} own="" label="" retry={refresh} show={() => undefined} /></div></>}
    {fault && isOpen ? <Notice tone="warning" live="status" title={fault} actions={<Button size="compact" icon="refresh" onClick={refresh}>Retry</Button>} /> : problems.length ? null
      : live?.homeless ? <Home live={live} choose={setHome} /> : found ? <Table plugin={plugin} folder={folder} path={path} turn={turn} live={found} title={title} cluster={name} at={subject && { subject, home }} />
      : held ? <EmptyState icon="square" title="Stopped" action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} /> : isOpen ? <LoadingBody label="Differences" columns={4} /> : <EmptyState icon="git-compare" title="Not read" />}
  </>;
}
