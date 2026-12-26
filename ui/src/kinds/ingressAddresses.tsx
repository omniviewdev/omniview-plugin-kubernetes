import { useEffect, useRef } from 'react';

import { member } from './object';
import { useKindObject } from './detail/useKindObject';
import { ingressDefinition } from './ingresses/definition';
import { ingressRoutes } from './ingresses/detail';
import { lostWords, usePatience, type TaskProps } from './taskProps';

const definition = { kind: ingressDefinition.kind, type: ingressDefinition.type, detail: ingressDefinition.detail! };

/** The rules of an Ingress that lead from one host to one port of a Service. */
export type IngressEntry = { readonly host: string; readonly service: string; readonly port: string };

/** Reads the paths of one Ingress at a press, and hands them to who asked. A path can hold the secret of a webhook, so it is in no answer that a page follows, and no message here names one. */
export function IngressPaths({ plugin, connection, namespace, name, entry, found, done }: TaskProps & { readonly entry: IngressEntry; readonly found: (paths: readonly string[]) => void }) {
  const { state, failure, currentRecord, readableRecord } = useKindObject(definition, { pluginID: plugin, connectionID: connection, namespace, name });
  const record = currentRecord ?? readableRecord, over = useRef(false), lost = record === undefined ? lostWords(definition.kind, name, state, failure !== undefined) : undefined;
  useEffect(() => {
    if (over.current || (record === undefined && lost === undefined)) return;
    over.current = true;
    const paths = record === undefined ? [] : ingressRoutes(member(record.record.body, 'spec'))
      .flatMap(({ host, path, backend }) => host === entry.host && backend.kind === 'service' && backend.name === entry.service && (backend.port ?? '') === entry.port ? [path] : []);
    if (paths.length) found(paths);
    done(lost ?? (paths.length ? undefined : `${definition.kind} ${name} has changed`));
  }, [record, lost, entry, name, found, done]);
  usePatience(over, definition.kind, name, done);
  return null;
}
