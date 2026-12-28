import { useEffect, useRef } from 'react';

import { forwardBody } from '../forward/body';
import { servicePorts } from '../forward/ports';
import { whyNoForward } from '../forward/service';
import { useForward } from '../forward/useForward';

import { useKindObject } from './detail/useKindObject';
import { serviceDefinition } from './services/definition';
import { lostWords, usePatience, type TaskProps } from './taskProps';

const definition = { kind: serviceDefinition.kind, type: serviceDefinition.type, detail: serviceDefinition.detail! };

/** The dialog that forwards one port of a Service, on a page that is not the one of the Service. It is the dialog of that page, and it reads the Service for as long as it is open. */
export function ServiceForward({ plugin, connection, panel, namespace, name, port, stranger, done }: TaskProps & { readonly port: number }) {
  const { state, failure, currentRecord } = useKindObject(definition, { pluginID: plugin, connectionID: connection, namespace, name });
  const declared = currentRecord ? servicePorts(currentRecord).filter(item => item.port === port) : [];
  const { entries, operation, dialog } = useForward({ plugin, panel, record: currentRecord, name, resourceKey: definition.type, declared, resourceData: forwardBody });
  const asked = useRef(false), shown = useRef(false), entry = entries.at(0);
  const other = currentRecord && stranger?.(currentRecord.record.body);
  const lost = currentRecord === undefined ? lostWords(definition.kind, name, state, failure !== undefined) : other !== undefined ? `${definition.kind} ${name} ${other}` : whyNoForward(definition.kind, panel, currentRecord, declared);
  const idle = dialog === undefined && operation === undefined, failed = operation?.state === 'failed' ? operation.text : undefined;
  // After each commit: the dialog opens once, and the press is over when nothing of it is left. A person can close the dialog while the host still works, and is told what came of it.
  useEffect(() => {
    if (!idle) shown.current = true;
    if (!asked.current) {
      if (lost !== undefined) { asked.current = true; done(lost); }
      else if (entry?.onSelect) { asked.current = true; entry.onSelect(); }
    } else if (failed !== undefined) done(failed);
    else if (shown.current && idle) done();
  });
  usePatience(asked, definition.kind, name, done);
  return dialog ?? null;
}
