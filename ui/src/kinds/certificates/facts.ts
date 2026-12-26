import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useState } from 'react';

import type { KindSections, KindSectionsInput } from '../definition';
import { member, text } from '../object';

// Whom a certificate request is for. The plugin reads it from the request itself (`pkg/plugin/resource/editor_certificate_request.go`): the page says it, and a decision is given it, so that the host's question lists it.

const FACTS = 'kubernetes.certificate-request-facts.v1';
const ROWS = [
  ['cn', 'Subject (CN)'],
  ['groups', 'Groups (O)'],
  ['names', 'Alternative names'],
  ['usages', 'Usages'],
  ['duration', 'Duration'],
] as const;
/** The parameters that hold the warnings, a few words each (`warningParams`). */
const WARNINGS = ['Warning', 'Warning 2', 'Warning 3', 'Warning 4', 'Warning 5', 'Warning 6'] as const;
/** As many alternative names stand in their row until the rest are asked for. */
const NAMES = 3;

/** What the plugin read, by the names a decision is given it under, with `unreadable` where the request is none. */
export type Facts = Readonly<Record<string, string>>;

/** A request does not change what it asks for, so each is read once while the window is open. */
const reads = new Map<string, Promise<Facts>>();

export function factsOf(plugin: string, { route, addressKey, record: { reference } }: HostRecord): Promise<Facts> {
  const key = JSON.stringify([plugin, route.connection, addressKey, reference.incarnation]);
  let read = reads.get(key);
  if (read === undefined) {
    read = callAction({ pluginID: plugin, request: { route, reference, action: FACTS, input: jsonToValue({}) } }).then((value) => {
      const said = valueToJSON(value);
      const names = [...ROWS.map(([name]) => name), ...WARNINGS, 'requestor', 'unreadable', 'nameList'];
      return Object.fromEntries(names.flatMap((name) => {
        const words = text(member(said, name));
        return words === undefined ? [] : [[name, words]];
      }));
    });
    reads.set(key, read);
    read.catch(() => {
      reads.delete(key);
    });
  }

  return read;
}

const row = (id: string, label: string, words: string): Extract<DetailSection, { readonly kind: 'kv' }>['rows'][number] => ({ id, label, cell: { kind: 'text', text: words } });

/** The facts on the request's page, in rows that stand while they are read. */
export function useRequestFacts({ pluginID, shown }: KindSectionsInput): KindSections {
  const [read, setRead] = useState<{ readonly of: string; readonly facts: Facts | undefined }>();
  const [opened, setOpened] = useState<string>();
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
  const facts = answered?.facts;
  // Each warning has a row to itself, first, and none shares one with words that the requester chose: those can push it out of a row or turn it about.
  const warnings = facts === undefined ? [missing] : WARNINGS.flatMap((name) => facts[name] ?? []);
  const names = facts?.nameList?.split('\n') ?? [];
  const long = names.length > NAMES;
  const all = long && opened === shown.addressKey;
  const section: DetailSection = {
    id: 'asks',
    kind: 'kv',
    title: 'Certificate asked for',
    priority: 10,
    ...(long ? { action: { label: all ? 'Show fewer names' : `${names.length - NAMES} more names`, onSelect: () => { setOpened(all ? undefined : shown.addressKey); } } } : {}),
    rows: [
      // No warning is no claim that there is nothing to fear (a group of the cluster's own may rule it): the empty mark, and nothing moves.
      ...(warnings.length === 0 ? [{ id: WARNINGS[0], label: 'Warning', cell: { kind: 'none' as const, reason: 'No built-in powerful identity; role bindings are not checked' } }] : warnings.map((words, at) => row(WARNINGS[at], 'Warning', words))),
      // A long list shows its first names. Asked for, each stands on a row of its own after everything else: a card holds only so many rows, and what does not fit must be names.
      ...ROWS.filter(([id]) => !(all && id === 'names')).map(([id, label]) => row(id, label, id === 'names' && long ? names.slice(0, NAMES).join(', ') : facts?.[id] ?? missing)),
      ...(all ? names.map((name, at) => row(`names-${at}`, 'Alternative names', name)) : []),
    ],
  };
  return { sections: [section] };
}
