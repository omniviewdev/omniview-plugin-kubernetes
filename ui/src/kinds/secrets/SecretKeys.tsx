import { Button, IconButton, KeyValue, Link, Stack, Status, Text, type LinkTarget } from '@omniviewdev/kit';
import { ErrorTypes, parseAppError, useBinding, type HostRecord, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { EnvValue } from '../../podspec/env';
import { SECRET_COPY_ACTION, secretReader, type ReadSecret, type SecretReveal } from '../../podspec/reveal';
import { CoveredValue, isRefusal } from '../../podspec/tab/sections/CoveredValue';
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
  /** What the page has of its own object. With another one the Secret is read again, and a value that is shown is covered. */
  readonly revision?: string | undefined;
};

/** The clipboard did not take the value. */
class NoClipboard extends Error {
  constructor(readonly why: 'clipboard changed' | 'clipboard refused') { super(why); }
}

/** Puts a text that is still read on the clipboard. The clipboard takes the press and not the moment when the text is there, so it is given the promise. It refuses that one when somebody copied something else meanwhile, and what they copied stays: there is no second write. Only a clipboard that knows no promise gets the text itself. A Secret goes no other way: it stands in no field of the page, not for a moment. */
async function copyLater(text: Promise<string>): Promise<void> {
  let came = false;
  const holds = typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function';
  try {
    await (holds
      ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((value) => { came = true; return new Blob([value], { type: 'text/plain' }); }) })])
      : text.then((value) => navigator.clipboard.writeText(value)));
  } catch (error) {
    // A refusal before the text was there is of the press, for example without the focus.
    const afterwards = came;
    // Without a text its own reason is told.
    await text;
    // The press allowed the write. Then it is refused when something else was copied meanwhile.
    throw new NoClipboard(afterwards && error instanceof DOMException && error.name === 'NotAllowedError' ? 'clipboard changed' : 'clipboard refused');
  }
}

/** Why there was no copy, in words of this page alone: what a failure says of itself could carry the value. */
function whyNot(error: unknown): string {
  if (error instanceof NoClipboard) return error.why;
  const { type, code, status, retryAfterSeconds } = parseAppError(error);
  if (retryAfterSeconds !== undefined) return `paused ${String(retryAfterSeconds)} s`;
  if (type === ErrorTypes.ACTION_DECLINED) return 'declined';
  if (code === 'CONFLICT') return 'Secret changed';
  if (code === 'NOT_FOUND') return 'Secret is gone';
  if (status === 401) return 'needs sign-in';
  if (isRefusal(error)) return 'no access';
  return code === 'CONFIRMATION_UNAVAILABLE' ? 'could not ask' : 'no answer';
}

/** How long `Copied` stands there, and how long a shown value stays shown. */
const COPIED_MS = 2_000;
const SHOWN_MS = 60_000;

/** Copies one value without showing it. That it did not stays there until the next press, with the reason. */
function CopyValue({ target, read, denied }: { readonly target: SecretReveal; readonly read: ReadSecret; readonly denied: boolean }) {
  const [said, say] = useState<{ readonly copied: true } | { readonly copied: false; readonly why: string }>();
  const [busy, setBusy] = useState(false);
  const call = useRef<AbortController>(undefined);
  // The press ends with its page, also when that is only hidden: a hidden page keeps its state, and a press that nobody ends would hold every other one.
  useEffect(() => () => {
    call.current?.abort();
    call.current = undefined;
    setBusy(false);
    say(undefined);
  }, []);
  const copied = said?.copied === true;
  useEffect(() => {
    if (!copied) {
      return undefined;
    }

    const timer = setTimeout(() => { say(undefined); }, COPIED_MS);
    return () => { clearTimeout(timer); };
  }, [copied]);
  const press = () => {
    if (call.current !== undefined) {
      return;
    }

    const controller = new AbortController();
    call.current = controller;
    setBusy(true);
    say(undefined);
    const text = read(target, controller.signal).then((base64) => {
      const bytes = bytesOfBase64(base64);
      // As the shown value is copied: bytes that are no text as their base64.
      return bytes === undefined ? base64 : textOf(bytes) ?? base64;
    });
    void copyLater(text).then(() => ({ copied: true }) as const, (error: unknown) => ({ copied: false, why: whyNot(error) }) as const).then((outcome) => {
      if (!controller.signal.aborted) {
        call.current = undefined;
        setBusy(false);
        say(outcome);
      }
    });
  };

  return <Stack direction="row" align="center" gap={4}>
    <span role="status">{said === undefined ? null : said.copied ? <Text tone="muted">Copied</Text> : <Status role="attention">{`Not copied: ${said.why}`}</Status>}</span>
    <IconButton icon={copied ? 'check' : 'copy'} size="row" label={`Copy ${target.key}`} busy={busy} disabledReason={denied ? 'No access' : undefined} onClick={press} />
  </Stack>;
}

/** Covers a value a minute after it came to be shown, and when the window goes to the background. The number is a part of what the value is shown under. */
function useCover(): { readonly turn: number; readonly onShownChange: (shown: boolean) => void } {
  const [turn, setTurn] = useState(0);
  const [shown, onShownChange] = useState(false);
  useEffect(() => {
    if (!shown) {
      return undefined;
    }

    const cover = () => { setTurn((last) => last + 1); };
    const hidden = () => { if (document.hidden) cover(); };
    const timer = setTimeout(cover, document.hidden ? 0 : SHOWN_MS);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [shown]);
  return { turn, onShownChange };
}

function Key({ entry, record, version, revision, read, copy, refused, refuse }: {
  readonly entry: Entry; readonly record: HostRecord; readonly version: string; readonly revision: string; readonly read: ReadSecret | undefined; readonly copy: ReadSecret | undefined; readonly refused: ReadonlySet<string>; readonly refuse: (secret: string) => void;
}) {
  const target = useMemo((): SecretReveal => ({ kind: 'secret', route: record.route, reference: record.record.reference, key: entry.key, version }), [record, entry.key, version]);
  const value = useMemo((): Extract<EnvValue, { readonly kind: 'masked' }> => ({ kind: 'masked', size: entry.size, ...(read === undefined ? {} : { reveal: target }) }), [entry.size, read, target]);
  const { turn, onShownChange } = useCover();
  return <Stack direction="row" align="center" justify="between" gap={8}>
    <CoveredValue name={entry.key} value={value} container={`data ${revision} ${String(turn)}`} readSecret={read} overridden={false} refused={refused} onRefused={refuse} onShownChange={onShownChange} />
    {copy !== undefined && <CopyValue target={target} read={copy} denied={refused.has(record.record.reference.address.id)} />}
  </Stack>;
}

/** What a person logs in with comes first, and then the names in their order. */
const LOGIN = /user|login|pass|pwd|token|key|url|uri|dsn/i;
const byUse = (left: Entry, right: Entry) => Number(LOGIN.test(right.key)) - Number(LOGIN.test(left.key));

const NONE: ReadonlySet<string> = new Set();

export function SecretKeys({ plugin, connection, namespace, name, to, stranger, away = false, revision = '' }: SecretKeysProps) {
  const binding = useMemo((): ResourcesBinding => ({
    source: 'resources', plugin, connection, type: SECRETS, updates: 'none',
    scope: [{ dimension: 'namespace', match: 'oneOf', values: [namespace] }, { dimension: 'name', match: 'oneOf', values: [name] }],
  }), [plugin, connection, namespace, name]);
  const { data, state, refresh } = useBinding(binding);
  const [refused, setRefused] = useState(NONE);
  const refuse = useCallback((secret: string) => { setRefused((now) => new Set([...now, secret])); }, []);
  const again = useCallback(() => { void Promise.resolve(refresh()).catch(() => undefined); }, [refresh]);
  const reading = useCallback((ask: ReadSecret): ReadSecret => async (target, signal) => {
    try {
      return await ask(target, signal);
    } catch (error) {
      const { code } = parseAppError(error);
      if (isRefusal(error)) {
        refuse(target.reference.address.id);
      } else if (code === 'CONFLICT' || code === 'NOT_FOUND') {
        again();
      }

      throw error;
    }
  }, [refuse, again]);
  const reveal = useMemo(() => reading(secretReader(plugin)), [reading, plugin]), copy = useMemo(() => reading(secretReader(plugin, SECRET_COPY_ACTION)), [reading, plugin]);
  const last = useRef(revision);
  useEffect(() => {
    if (last.current !== revision) {
      last.current = revision;
      again();
    }
  }, [revision, again]);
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
    <KeyValue rows={[...held.entries].sort(byUse).slice(0, SHOWN).map((entry) => ({ id: entry.key, label: entry.key, value: <Key entry={entry} record={record} version={held.version ?? ''} revision={revision} read={away ? undefined : reveal} copy={away ? undefined : copy} refused={refused} refuse={refuse} /> }))} />
    {more > 0 && (to === undefined ? <Text tone="muted">{`${String(more)} more`}</Text> : <Link to={to}>{`${String(more)} more`}</Link>)}
  </Stack>;
}
