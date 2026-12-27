import { useDraft } from '@omniviewdev/runtime/ui/v2';
import { Field, FormActions, Notice, Select, Sheet, Stack, Text, TextInput, type FieldMessage } from '@omniviewdev/kit';
import { useEffect, useEffectEvent, useState } from 'react';

// The form of a debug container: an image, with the default the old UI had, and the running container to inspect. It says that the container stays in the Pod, and, before the start, what the person may not do.

/** Whether the cluster lets the person add a debug container to the Pod, and open a shell in it. */
export type DebugAccess = { readonly add: boolean; readonly shell: boolean };

export const DEFAULT_DEBUG_IMAGE = 'busybox:1.37.0';

/** What the debug container may do: `restricted` (user 1000, no capability), or `root` (user 0 with SYS_PTRACE and NET_RAW, not privileged). */
export type DebugMode = 'restricted' | 'root';

const MODES: ReadonlyArray<{ readonly value: DebugMode; readonly label: string }> = [
  { value: 'restricted', label: 'Restricted' },
  { value: 'root', label: 'Root' },
];

/** All that root in the Pod gives, said where it is chosen; the host's question says the same (`pkg/plugin/resource/resourcers/pod_debug.go`). */
const ROOT_GIVES = 'Root in this Pod: full control of the target’s files, processes and secrets, and of every container that shares its processes; can capture traffic.';

export type DebugSheetProps = {
  /** The Pod's: two of one name in two namespaces are two things. */
  readonly namespace: string;
  readonly pod: string;
  /** The container the press was about: the first choice. */
  readonly target: string;
  /** The containers that run now. */
  readonly targets: readonly string[];
  readonly access: (signal: AbortSignal) => Promise<DebugAccess | undefined>;
  /** Why this Pod takes no root container: it shares something of the node's. */
  readonly noRoot: string | undefined;
  /** Why nothing can start from this form now. */
  readonly blocked: string | undefined;
  /** Called in the press or the key that starts it: the host reads that user action. */
  readonly onStart: (image: string, target: string, mode: DebugMode) => void;
  readonly onClose: () => void;
};

function refusalOf(access: DebugAccess | undefined): string | undefined {
  if (access?.add === false) {
    return 'You may not add a debug container to this Pod: it needs update on pods/ephemeralcontainers.';
  }

  return access?.shell === false ? 'You may not open a shell in this Pod: it needs create on pods/exec.' : undefined;
}

/** What a person changed from what the sheet opens with, as the host keeps it. */
type Held = { readonly image?: string; readonly target?: string };
const NOTHING: Held = {};
const heldIn = (kept: unknown): Held | undefined => {
  if (typeof kept !== 'object' || kept === null) return undefined;
  const image = 'image' in kept && typeof kept.image === 'string' ? { image: kept.image } : {};
  return 'target' in kept && typeof kept.target === 'string' ? { ...image, target: kept.target } : image;
};

export function DebugSheet({ namespace, pod, target, targets, access, noRoot, blocked, onStart, onClose }: DebugSheetProps) {
  // One draft for the container that the sheet was opened for: the image, and another container that was chosen to look into. The access is chosen anew each time.
  const [held, hold, forget] = useDraft<Held>('Debug', NOTHING, { of: target === '' ? `${namespace}/${pod}` : `${target} in ${namespace}/${pod}`, parse: heldIn });
  const image = held.image ?? DEFAULT_DEBUG_IMAGE, chosen = held.target ?? target;
  const setImage = (next: string) => { hold(({ image: _, ...rest }) => (next === DEFAULT_DEBUG_IMAGE ? rest : { ...rest, image: next })); };
  const setChosen = (next: string) => { hold(({ target: _, ...rest }) => (next === target ? rest : { ...rest, target: next })); };
  const [chosenMode, setMode] = useState<DebugMode>('restricted');
  const mode: DebugMode = noRoot === undefined ? chosenMode : 'restricted';
  const [may, setMay] = useState<DebugAccess>();
  const ask = useEffectEvent(access);

  useEffect(() => {
    const cancel = new AbortController();
    // A cluster that could not be asked says nothing: not known is not "may not", and the cluster is the judge of the addition.
    void ask(cancel.signal).then((answer) => {
      if (!cancel.signal.aborted) setMay(answer);
    }, () => undefined);
    return () => {
      cancel.abort();
    };
  }, []);

  // The backend parses the reference; the form says what it can see: an empty one, one with spaces and one too long.
  const wrong = /^\S{1,512}$/u.test(image) ? undefined : 'Type an image name, with no spaces.';
  const refused = blocked ?? refusalOf(may) ?? (targets.includes(chosen) ? undefined : `${chosen} is not running.`);
  const disabledReason = refused ?? wrong;
  const start = () => {
    if (disabledReason === undefined) {
      forget();
      onStart(image, chosen, mode);
    }
  };
  const close = () => {
    forget();
    onClose();
  };

  const message: FieldMessage | undefined = wrong === undefined ? undefined : { kind: 'error', text: wrong };
  const actions = (
    <FormActions
      cancel={{ label: 'Cancel', onSelect: close }}
      primary={{ label: 'Start debugging', onSelect: start, disabledReason }}
    />
  );

  return (
    <Sheet size="narrow" icon="square-terminal" title={`Debug ${pod}`} onClose={close} footer={actions}>
      <Stack gap={12}>
        <Field label="Image" message={message} lane>
          {/* No start on Enter: the run adds what cannot be removed, so only its button sends it. */}
          {/* eslint-disable-next-line jsx-a11y-x/no-autofocus -- the first field of a dialog takes the focus, as the kit says of `autoFocus` */}
          <TextInput value={image} onValueChange={setImage} mono autoFocus />
        </Field>
        <Field label="Target container" info="The new container runs beside it, shares the Pod’s network and sees its processes.">
          <Select value={chosen} onValueChange={setChosen} options={targets.map((name) => ({ value: name, label: name }))} width="fill" />
        </Field>
        <Field label="Access">
          <Select value={mode} onValueChange={(value) => { setMode(value === 'root' ? 'root' : 'restricted'); }} options={noRoot === undefined ? MODES : MODES.map((option) => ({ ...option, disabled: option.value === 'root' }))} width="fill" />
        </Field>
        {noRoot === undefined ? null : <Text tone="muted">{noRoot}</Text>}
        {mode === 'root' ? <Notice tone="warning">{ROOT_GIVES}</Notice> : null}
        <Text tone="muted">The debug container stays in the Pod until the Pod ends.</Text>
        {refused === undefined ? null : <Notice tone="error" live="alert">{refused}</Notice>}
      </Stack>
    </Sheet>
  );
}
