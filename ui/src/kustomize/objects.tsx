import { Button, CodeEditor, DataTable, DiffEditor, EmptyState, InspectorPanel, LoadingBody, Notice, Text, tip, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { Kind, Masked, type Subject } from '../helm';

import { useAnswer } from './ask';
import { objectKey, textIn, type KubeObject } from './facts';
import { useWayBack, visualOf } from './entries';
import styles from './kustomize.module.css';
import { verdictOf } from './says';
import { cutName, titleOf } from './words';

const columnsOf = (open: (key: string) => void, narrow: boolean, /** Some say that they are generated. */ chips: boolean): readonly DataTableColumn<KubeObject>[] => [
  { id: 'kind', header: 'Kind', fit: 'id', lead: 22, text: ({ kind }) => kind, cell: object => <Kind visual={visualOf(object)}>{object.kind}</Kind> },
  { id: 'name', header: 'Name', fit: 'id', required: true, trail: chips ? 72 : 0, text: ({ name }) => name, cell: item => { const { name, generated } = item; return <span className={styles.line}><span data-object={objectKey(item)} {...tip(name)}><Button size="row" variant="ghost" onClick={() => { open(objectKey(item)); }}>{narrow ? cutName(name) : name}</Button></span>{generated && <Text tone="muted">Generated</Text>}</span>; } },
  { id: 'namespace', header: 'Namespace', fit: 'id', text: ({ namespace }) => namespace ?? '', cell: ({ namespace }) => namespace ?? <Text tone="muted">–</Text> },
  { id: 'file', header: 'File', fit: 'flex', text: ({ file }) => file ?? '', cell: ({ file }) => file ?? <Text tone="muted">Unknown</Text> },
];
type Props = { readonly plugin: string; readonly folder: string; readonly path: string; readonly turn: number; readonly items: readonly KubeObject[] | undefined; readonly chosen: string | undefined; readonly choose: (key: string | undefined) => void };

type At = Pick<Props, 'plugin' | 'folder' | 'path' | 'turn'>;
/** The cluster that an object is read in, and the namespace for those that name none. */
export type InCluster = { readonly subject: Subject; readonly home?: string | undefined };
/** The YAML of one object as it is rendered. It is rendered again for this, because nobody keeps a rendered Secret. */
function useYaml({ plugin, folder, path, turn }: At, object: KubeObject | undefined, live?: InCluster) {
  const { apiVersion = '', kind = '', namespace, name = '', file, at } = object ?? {};
  return useAnswer(plugin, live ? 'kustomize.live.object' : 'kustomize.object', object && { folder, path, apiVersion, kind, name, ...(namespace ? { namespace } : {}), ...(file ? { file } : {}), ...(at ? { at } : {}), ...(live?.home ? { home: live.home } : {}) }, textIn, turn, { about: live?.subject.route.connection, subject: live?.subject });
}
const Told = ({ hidden, defaults, cut }: { readonly hidden: number; readonly defaults: number; readonly cut: boolean }) => (hidden > 0 || defaults > 0 || cut) && <span className={styles.line}>{hidden > 0 && <><Masked label="Hidden values" count={hidden} /><Text tone="muted">{`${hidden} hidden`}</Text></>}{defaults > 0 && <Text tone="muted">{`${defaults} ${defaults === 1 ? 'default' : 'defaults'} left out`}</Text>}{cut && <Text tone="muted">Cut</Text>}</span>;
const NotRead = ({ value, fault }: Pick<ReturnType<typeof useYaml>, 'value' | 'fault'>) => <Notice tone="warning" live="status" title={value?.problems[0] ? verdictOf(value.problems[0].code).word : fault ?? 'Not read'} />;

function Yaml({ object, close, ...at }: At & { readonly object: KubeObject; readonly close: () => void }) {
  const { value, fault, reading } = useYaml(at, object), { kind, namespace, name } = object;
  return <InspectorPanel title={name} visual={visualOf(object)} meta={[kind, namespace].filter(Boolean).join(' · ')} onClose={close}>
    <div className={styles.yaml}>
      {value && <Told {...value} />}
      {value?.text !== undefined ? <div className={styles.editor}><CodeEditor uri={`kustomize:/${at.folder}/${at.path}/${objectKey(object)}`} language="yaml" readOnly wrap value={value.text} accessibleLabel={`YAML of ${titleOf(object)}`} /></div>
        : reading ? <LoadingBody label="YAML" columns={1} /> : <NotRead value={value} fault={fault} />}
    </div>
  </InspectorPanel>;
}

/** One object of two results. A side is left out where the object is not in that one. */
export function YamlOfBoth({ from, to, before, after, differs, live, close, ...at }: Omit<At, 'path'> & { /** A value differs that no side tells, so the texts can be the same. */ readonly differs: boolean; /** The second one is what a cluster has. */ readonly live?: InCluster | undefined; readonly from: string; readonly to: string; readonly before?: KubeObject | undefined; readonly after?: KubeObject | undefined; readonly close: () => void }) {
  const old = useYaml({ ...at, path: from }, before), now = useYaml({ ...at, path: to }, after, live), sides = [...(before ? [old] : []), ...(after ? [now] : [])], failed = sides.find(side => !side.reading && side.value?.text === undefined);
  const object = (after ?? before)!, label = `YAML of ${titleOf(object)}`, uri = `kustomize:/${at.folder}/${from}/${live?.subject.route.connection ?? to}/${objectKey(object)}`, ready = sides.every(({ value }) => value?.text !== undefined);
  return <InspectorPanel title={object.name} visual={visualOf(object)} meta={[object.kind, object.namespace].filter(Boolean).join(' · ')} onClose={close}>
    <div className={styles.yaml}>
      <Told hidden={Math.max(...sides.map(({ value }) => value?.hidden ?? 0))} defaults={(after && now.value?.defaults) ?? 0} cut={sides.some(({ value }) => value?.cut)} />
      {differs && <Text tone="muted">Hidden value differs</Text>}
      {failed ? <NotRead value={failed.value} fault={failed.fault} /> : !ready ? <LoadingBody label="YAML" columns={1} />
        : <div className={styles.editor}>{before && after ? <DiffEditor uri={uri} language="yaml" layout="inline" accessibleLabel={label} original={now.value!.files ?? old.value!.text!} modified={now.value!.text!} /> : <CodeEditor uri={uri} language="yaml" readOnly wrap value={sides[0].value!.text!} accessibleLabel={label} />}</div>}
    </div>
  </InspectorPanel>;
}

export function ObjectList({ items, chosen, choose, ...asked }: Props) {
  const object = useMemo(() => items?.find(item => objectKey(item) === chosen), [items, chosen]), narrow = object !== undefined, chips = items?.some(({ generated }) => generated) === true, columns = useMemo(() => columnsOf(choose, narrow, chips), [choose, narrow, chips]), within = useWayBack(object);
  if (!items) return <LoadingBody label="Objects" columns={4} />;
  if (!items.length) return <EmptyState compact icon="box" title="No objects" />;
  return <div ref={within} className={styles.objects} data-open={object !== undefined || undefined}>
    <div className={styles.table}><DataTable label="Objects" rows={items} columns={columns} getRowKey={objectKey} rowsAreImmutable onRowActivate={item => { choose(objectKey(item)); }} /></div>
    {object && <aside className={styles.side} aria-label={titleOf(object)}><Yaml {...asked} object={object} close={() => { choose(undefined); }} /></aside>}
  </div>;
}
