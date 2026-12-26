import { Button, IconButton, KeyValue, Link, Stack, Status, Text, type LinkTarget } from '@omniviewdev/kit';
import { ErrorTypes, parseAppError, useBinding, type HostRecord, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { EnvValue } from '../../podspec/env';
import { secretReader, type ReadSecret, type SecretReveal } from '../../podspec/reveal';
import { CoveredValue } from '../../podspec/tab/sections/CoveredValue';
import { copyText } from '../../landing/clipboard';
import { bytesOfBase64, textOf } from '../data/bytes';
import { secretData, type Entry } from '../data/entries';
import { typeOf } from '../definition';

// The keys of one Secret on the page of another object, by the same way as on its own page: its record holds the name and the size of each key, and a press reads one value (`podspec/reveal.ts`).
// The Secret is read once and not followed, so a page with some of them opens no watch. A value is handed out only for the version that was read: where the Secret is another one by now, the press fails and it is read again.

const SECRETS = typeOf({ group: '', version: 'v1', resource: 'secrets' });
/** The rest is on the page of the Secret. */
const SHOWN = 6;

export type SecretKeysProps = {
  readonly plugin: string;
  readonly connection: string;
  readonly namespace: string;
  readonly name: string;
  /** The page of the Secret. */
  readonly to?: LinkTarget | undefined;
  /** Whose the Secret is, when it is not of who asks. Then none of its keys is told. */
  readonly stranger?: ((body: unknown) => string | undefined) | undefined;
  /** The connection does not answer now: the names stay, and no value can be read. */
  readonly away?: boolean | undefined;
};

/** Puts a text that is still read on the clipboard. The clipboard takes the press and not the moment when the text is there, so it is given the promise where it can hold one. */
async function copyLater(text: Promise<string>): Promise<boolean> {
  if (typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((value) => new Blob([value], { type: 'text/plain' })) })]);
      return true;
    } catch {
      // Either there is no text, which the next line says, or this clipboard takes no promise.
    }
  }

  return copyText(await text);
}

/** Copies one value without showing it. It says that it did or that it did not, as after a no to the host's question, and never why: the cause could carry the value. */
function CopyValue({ target, read, denied }: { readonly target: SecretReveal; readonly read: ReadSecret; readonly denied: boolean }) {
  const [said, say] = useState<'Copied' | 'Not copied'>();
  const [busy, setBusy] = useState(false);
  const call = useRef<AbortController>(undefined);
  useEffect(() => () => { call.current?.abort(); }, []);
  const press = () => {
    if (busy) {
      return;
    }

    const controller = new AbortController();
    call.current = controller;
    setBusy(true);
    const text = read(target, controller.signal).then((base64) => {
      const bytes = bytesOfBase64(base64);
      // As the shown value is copied: bytes that are no text as their base64.
      return bytes === undefined ? base64 : textOf(bytes) ?? base64;
    });
    void copyLater(text).then((done) => (done ? 'Copied' : 'Not copied'), () => 'Not copied' as const).then((outcome) => {
      if (!controller.signal.aborted) {
        setBusy(false);
        say(outcome);
      }
    });
  };

  return <IconButton icon={said === 'Copied' ? 'check' : 'copy'} size="row" label={said === undefined ? `Copy ${target.key}` : `${target.key}: ${said}`} disabledReason={denied ? 'No access' : undefined} onClick={press} />;
}

function Key({ entry, record, version, read, refused, refuse }: {
  readonly entry: Entry; readonly record: HostRecord; readonly version: string; readonly read: ReadSecret | undefined; readonly refused: ReadonlySet<string>; readonly refuse: (secret: string) => void;
}) {
  const target = useMemo((): SecretReveal => ({ kind: 'secret', route: record.route, reference: record.record.reference, key: entry.key, version }), [record, entry.key, version]);
  const value = useMemo((): Extract<EnvValue, { readonly kind: 'masked' }> => ({ kind: 'masked', size: entry.size, ...(read === undefined ? {} : { reveal: target }) }), [entry.size, read, target]);
  return <Stack direction="row" align="center" justify="between" gap={4}>
    <CoveredValue name={entry.key} value={value} container="data" readSecret={read} overridden={false} refused={refused} onRefused={refuse} />
    {read !== undefined && <CopyValue key={`${version} ${entry.key}`} target={target} read={read} denied={refused.has(record.record.reference.address.id)} />}
  </Stack>;
}

const NONE: ReadonlySet<string> = new Set();

export function SecretKeys({ plugin, connection, namespace, name, to, stranger, away = false }: SecretKeysProps) {
  const binding = useMemo((): ResourcesBinding => ({
    source: 'resources', plugin, connection, type: SECRETS, updates: 'none',
    scope: [{ dimension: 'namespace', match: 'oneOf', values: [namespace] }, { dimension: 'name', match: 'oneOf', values: [name] }],
  }), [plugin, connection, namespace, name]);
  const { data, state, refresh } = useBinding(binding);
  const [refused, setRefused] = useState(NONE);
  const refuse = useCallback((secret: string) => { setRefused((now) => new Set([...now, secret])); }, []);
  const again = useCallback(() => { void Promise.resolve(refresh()).catch(() => undefined); }, [refresh]);
  const ask = useMemo(() => secretReader(plugin), [plugin]);
  const read = useCallback<ReadSecret>(async (target, signal) => {
    try {
      return await ask(target, signal);
    } catch (error) {
      const { type, code } = parseAppError(error);
      if (type !== ErrorTypes.CANCELLED && code === 'FORBIDDEN') {
        refuse(target.reference.address.id);
      } else if (!signal.aborted) {
        again();
      }

      throw error;
    }
  }, [ask, refuse, again]);
  // What the host took back is not drawn any more.
  const withdrawn = state.phase === 'denied' || state.phase === 'not-found' || state.phase === 'replaced';
  const record = withdrawn ? undefined : data?.find(({ record: { reference: { address } } }) => address.id === name && address.scope.some((entry) => entry.dimension === 'namespace' && entry.value === namespace));
  const held = record && secretData(record);
  if (record === undefined || held === undefined) {
    if (state.phase === 'denied') return <Status role="attention">No access</Status>;
    if (state.phase === 'idle' || state.phase === 'loading') return <Text tone="muted">Loading…</Text>;
    if (state.phase === 'ready' || state.phase === 'not-found') return <Text tone="muted">Not found</Text>;
    return <Stack direction="row" align="center" gap={8}><Status role="error">Not read</Status><Button size="row" icon="refresh" onClick={again}>Retry</Button></Stack>;
  }

  const other = stranger?.(record.record.body);
  if (other !== undefined) return <Text tone="muted">{`Secret ${name} ${other}`}</Text>;
  if (held.entries.length === 0) return <Text tone="muted">No keys</Text>;
  const more = held.entries.length - SHOWN;
  return <Stack gap={4}>
    <KeyValue rows={held.entries.slice(0, SHOWN).map((entry) => ({ id: entry.key, label: entry.key, value: <Key entry={entry} record={record} version={held.version ?? ''} read={away ? undefined : read} refused={refused} refuse={refuse} /> }))} />
    {more > 0 && (to === undefined ? <Text tone="muted">{`${String(more)} more`}</Text> : <Link to={to}>{`${String(more)} more`}</Link>)}
  </Stack>;
}
