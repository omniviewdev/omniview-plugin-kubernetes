import { Field, FormActions, Notice, Sheet, Stack, TextInput, type FieldMessage } from '@omniviewdev/kit';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { localPortOf, type LocalPortState } from './localPort';

// The dialog of a forward (MOCK k8s-forwards.js:280-295): the port of this computer, empty for a free one, "Start forward", and
// what is wrong with the port or what the host refused, said here. The port of the resource is the one the person pressed.

export type ForwardSheetProps = {
  readonly title: string;
  /** The container that declares the port, when the resource has several. */
  readonly meta?: string | undefined;
  /** What the computer says of a port. */
  readonly check: (port: number, signal: AbortSignal) => Promise<LocalPortState | undefined>;
  /** The host is starting the forward. */
  readonly running: boolean;
  /** What the host refused the last start with, and how often it has refused: the port is asked about again after each. */
  readonly refused: string | undefined;
  readonly refusals: number;
  /** Why no forward can start from this dialog now. */
  readonly blocked: string | undefined;
  /** The local port as typed. Its owner keeps it, as the host keeps a draft. */
  readonly local: string;
  readonly onLocal: (text: string) => void;
  /** Called in the press or the key that starts it: the host reads that user action. */
  readonly onStart: (localPort: number | undefined) => void;
  readonly onClose: () => void;
};

const NO_PORT = 'Use a port from 1 to 65535, or leave it empty.';

const WRONG: Readonly<Record<Exclude<LocalPortState, 'free'>, (port: number) => string>> = {
  taken: (port) => `Port ${String(port)} is already in use on this computer.`,
  denied: (port) => `Port ${String(port)} needs administrator rights here. Use 1024 or higher.`,
};

const digits = (text: string): boolean => /^\d*$/u.test(text);

export function ForwardSheet({ title, meta, local, onLocal, check, running, refused, refusals, blocked, onStart, onClose }: ForwardSheetProps) {
  const port = localPortOf(local);
  const [said, setSaid] = useState<{ readonly port: number; readonly state: LocalPortState | undefined }>();
  const ask = useEffectEvent(check);
  // Enter on a port the computer refused asks it again: what held it may have let it go, and then that press starts. A change of the field, or the dialog's end, gives the question up.
  const recheck = useRef<AbortController>(undefined);
  useEffect(() => () => {
    recheck.current?.abort();
  }, []);
  // The refusals the field has been changed after: what the host said of the port that was typed then is not said beside another.
  const [passed, setPassed] = useState(0);

  useEffect(() => {
    if (port === undefined || port === null) {
      return undefined;
    }

    const cancel = new AbortController();
    // A computer that could not be asked says nothing: not known is not "free", and the host is the judge of the start.
    void ask(port, cancel.signal).then((state) => {
      if (!cancel.signal.aborted) {
        setSaid({ port, state });
      }
    }, () => undefined);
    return () => {
      cancel.abort();
    };
  }, [port, refusals]);

  const state = said !== undefined && said.port === port ? said.state : undefined;
  const wrong = port === null ? NO_PORT : state === undefined || state === 'free' ? undefined : WRONG[state](said?.port ?? 0);
  const disabledReason = blocked ?? wrong;
  const start = () => {
    if (running) {
      return;
    }

    if (disabledReason === undefined) {
      onStart(port ?? undefined);
    } else if (blocked === undefined && port !== null && port !== undefined) {
      recheck.current?.abort();
      const cancel = new AbortController();
      recheck.current = cancel;
      setPassed(refusals);
      const answered = (state: LocalPortState | undefined) => {
        if (cancel.signal.aborted) return;
        setSaid({ port, state });
        // Still within the person's action: the computer answers at once. A port it could not be asked about is the host's to judge.
        if (state !== 'taken' && state !== 'denied') onStart(port);
      };
      void check(port, cancel.signal).then(answered, () => {
        answered(undefined);
      });
    }
  };

  const typed = (text: string) => {
    recheck.current?.abort();
    onLocal(text);
    setPassed(refusals);
  };

  const message: FieldMessage | undefined = wrong === undefined ? undefined : { kind: 'error', text: wrong };
  const failed = blocked ?? (wrong === undefined && passed !== refusals ? refused : undefined);
  const actions = (
    <FormActions
      cancel={{ label: 'Cancel', onSelect: onClose }}
      primary={{ label: 'Start forward', onSelect: start, busy: running, disabledReason: running ? 'Waiting for the host' : disabledReason }}
    />
  );

  return (
    <Sheet size="narrow" icon="network" title={title} {...(meta === undefined ? {} : { meta })} onClose={onClose} footer={actions}>
      <Stack gap={12}>
        <Field label="Local port" message={message} lane>
          {/* eslint-disable-next-line jsx-a11y-x/no-autofocus -- the first field of a dialog takes the focus, as the kit says of `autoFocus` */}
          <TextInput value={local} onValueChange={typed} onCommit={start} allows={digits} maxLength={5} placeholder="Automatic" mono width="short" autoFocus />
        </Field>
        {failed === undefined ? null : <Notice tone="error" live="alert">{failed}</Notice>}
      </Stack>
    </Sheet>
  );
}
