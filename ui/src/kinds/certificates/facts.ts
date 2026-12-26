import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useState } from 'react';

import type { KindSections, KindSectionsInput } from '../definition';
import { member, text } from '../object';

// Whom a certificate request is for. The plugin reads it from the request itself (`pkg/plugin/resource/editor_certificate_request.go`): the page says it, and a decision is given it, so that the host's question lists it.

const FACTS = 'kubernetes.certificate-request-facts.v1';
const ROWS = [
  ['subject', 'Subject (CN)'],
  ['groups', 'Groups (O)'],
  ['names', 'Alternative names'],
  ['usages', 'Usages'],
  ['duration', 'Duration'],
] as const;

export type Facts = Readonly<Record<(typeof ROWS)[number][0] | 'requestor', string> & { warning?: string }>;

/** A request does not change what it asks for, so each is read once while the window is open. */
const reads = new Map<string, Promise<Facts>>();

export function factsOf(plugin: string, { route, addressKey, record: { reference } }: HostRecord): Promise<Facts> {
  const key = JSON.stringify([plugin, route.connection, addressKey, reference.incarnation]);
  let read = reads.get(key);
  if (read === undefined) {
    read = callAction({ pluginID: plugin, request: { route, reference, action: FACTS, input: jsonToValue({}) } }).then((value) => {
      const said = valueToJSON(value);
      const of = (name: string) => text(member(said, name)) ?? '';
      const warning = text(member(said, 'warning'));
      return { subject: of('subject'), groups: of('groups'), names: of('names'), usages: of('usages'), duration: of('duration'), requestor: of('requestor'), ...(warning === undefined ? {} : { warning }) };
    });
    reads.set(key, read);
    read.catch(() => {
      reads.delete(key);
    });
  }

  return read;
}

/** The facts on the request's page, in rows that stand while they are read. */
export function useRequestFacts({ pluginID, shown }: KindSectionsInput): KindSections {
  const [read, setRead] = useState<{ readonly of: string; readonly facts: Facts | undefined }>();
  useEffect(() => {
    if (shown !== undefined) {
      const of = shown.addressKey;
      factsOf(pluginID, shown).then((facts) => {
        setRead({ of, facts });
      }, () => {
        setRead({ of, facts: undefined });
      });
    }
  }, [pluginID, shown]);
  if (shown === undefined) {
    return { sections: [] };
  }

  const answered = read?.of === shown.addressKey ? read : undefined;
  const missing = answered === undefined ? 'Reading…' : 'Not read';
  const warning = answered?.facts?.warning;
  const section: DetailSection = {
    id: 'asks',
    kind: 'kv',
    title: 'Certificate asked for',
    priority: 10,
    rows: ROWS.map(([id, label]) => {
      const value = answered?.facts?.[id] ?? missing;
      // One mark, on whom it is for: an identity that rules the cluster or is part of it.
      return { id, label, cell: id === 'subject' && warning !== undefined ? { kind: 'status', label: `${value} · ${warning}`, role: 'attention' } : { kind: 'text', text: value } };
    }),
  };
  return { sections: [section] };
}
