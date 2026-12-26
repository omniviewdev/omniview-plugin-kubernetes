import { CodeEditor, DataTable, EmptyState, InspectorPanel, LoadingBody, Notice, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { Masked } from '../helm';

import { useAnswer } from './ask';
import { objectKey, textIn, type KubeObject } from './facts';
import styles from './kustomize.module.css';
import { verdictOf } from './says';
import { titleOf } from './words';

const columns: readonly DataTableColumn<KubeObject>[] = [
  { id: 'kind', header: 'Kind', fit: 'id', text: ({ kind }) => kind, cell: ({ kind }) => kind },
  { id: 'name', header: 'Name', fit: 'id', required: true, text: ({ name, generated }) => generated ? `${name} Generated` : name, cell: ({ name, generated }) => <span className={styles.line}><Text>{name}</Text>{generated && <Text tone="muted">Generated</Text>}</span> },
  { id: 'namespace', header: 'Namespace', fit: 'id', text: ({ namespace }) => namespace ?? '', cell: ({ namespace }) => namespace ?? <Text tone="muted">–</Text> },
  { id: 'file', header: 'File', fit: 'flex', text: ({ file }) => file ?? '', cell: ({ file }) => file ?? <Text tone="muted">Unknown</Text> },
];
type Props = { readonly plugin: string; readonly folder: string; readonly path: string; readonly turn: number; readonly items: readonly KubeObject[] | undefined; readonly chosen: string | undefined; readonly choose: (key: string | undefined) => void };

/** The YAML of one object as it is rendered. It is rendered again for this, because nobody keeps a rendered Secret. */
function Yaml({ plugin, folder, path, turn, object, close }: Pick<Props, 'plugin' | 'folder' | 'path' | 'turn'> & { readonly object: KubeObject; readonly close: () => void }) {
  const { apiVersion, kind, namespace, name, file } = object;
  const { value, fault, reading } = useAnswer(plugin, 'kustomize.object', { folder, path, apiVersion, kind, name, ...(namespace ? { namespace } : {}), ...(file ? { file } : {}) }, textIn, turn), problem = value?.problems[0];
  return <InspectorPanel title={name} icon="file-code" meta={[kind, namespace].filter(Boolean).join(' · ')} onClose={close}>
    <div className={styles.yaml}>
      {value !== undefined && (value.hidden > 0 || value.cut) && <span className={styles.line}>{value.hidden > 0 && <><Masked label="Hidden values" count={value.hidden} /><Text tone="muted">{`${value.hidden} hidden`}</Text></>}{value.cut && <Text tone="muted">Cut</Text>}</span>}
      {value?.text !== undefined ? <div className={styles.editor}><CodeEditor uri={`kustomize:/${folder}/${path}/${objectKey(object)}`} language="yaml" readOnly wrap value={value.text} accessibleLabel={`YAML of ${titleOf(object)}`} /></div>
        : reading ? <LoadingBody label="YAML" columns={1} /> : <Notice tone="warning" live="status" title={problem ? verdictOf(problem.code).word : fault ?? 'Not read'} />}
    </div>
  </InspectorPanel>;
}

export function ObjectList({ items, chosen, choose, ...asked }: Props) {
  const object = useMemo(() => items?.find(item => objectKey(item) === chosen), [items, chosen]);
  if (!items) return <LoadingBody label="Objects" columns={4} />;
  if (!items.length) return <EmptyState compact icon="box" title="No objects" />;
  return <div className={styles.objects} data-open={object !== undefined || undefined}>
    <div className={styles.table}><DataTable label="Objects" rows={items} columns={columns} getRowKey={objectKey} rowsAreImmutable onRowActivate={item => { choose(objectKey(item)); }} /></div>
    {object && <aside className={styles.side} aria-label={titleOf(object)}><Yaml {...asked} object={object} close={() => { choose(undefined); }} /></aside>}
  </div>;
}
