import { SensitiveValue } from '@omniviewdev/kit';
import { ErrorTypes, parseAppError } from '@omniviewdev/runtime/ui/v2';

import type { EnvValue, Reveal } from '../../env';
import { revealKeyOf, type ReadSecret } from '../../reveal';
import { useRevision } from '../useRevision';

/** What a read for a press resolves to, or is ended by: the part hands it a signal that lives for as long as the value is shown. */
type Ask = (signal: AbortSignal) => Promise<string>;

/** Whether the cluster itself said that the person may not read this Secret. The host can also refuse before it sends a call, for a reason that is over a moment later. */
export function isRefusal(error: unknown): boolean {
  const { type, code, status, notDispatched } = parseAppError(error);
  return notDispatched !== true && type !== ErrorTypes.CANCELLED && status !== 401 && (status === 403 || code === 'FORBIDDEN');
}

/**
 * An inline value is already in the Pod record. Revealing a Secret key calls the host action. Only a dispatched read denied by the cluster locks the Secret's keys.
 * If the host refuses before dispatch (for example, when consent is declined), the key stays covered and a new press can ask again.
 */
function askFor(reveal: Reveal | undefined, readSecret: ReadSecret | undefined, refuse: (secret: string) => void): Ask | undefined {
  if (reveal === undefined) {
    return undefined;
  }

  if (reveal.kind === 'inline') {
    return () => Promise.resolve(reveal.text);
  }

  if (readSecret === undefined) {
    return undefined;
  }

  return async (signal) => {
    try {
      return await readSecret(reveal, signal);
    } catch (error) {
      if (isRefusal(error)) {
        refuse(reveal.reference.address.id);
      }

      throw error;
    }
  };
}

export type CoveredValueProps = {
  /** The variable: it names Reveal, Hide and Copy, and the field that holds the value once it is shown. */
  readonly name: string;
  readonly value: Extract<EnvValue, { readonly kind: 'masked' }>;
  /** The container the row is of: a part of what the value was read for. */
  readonly container: string;
  /** What reads a Secret's key; absent where nothing can: the row is then the mask and the size. */
  readonly readSecret: ReadSecret | undefined;
  /** A definition that a later one overrides: it is not what the container runs with, so it has nothing to reveal. */
  readonly overridden: boolean;
  /** The Secrets the cluster refused to read for the person, by name: Reveal on any of their keys says so and does nothing. */
  readonly refused: ReadonlySet<string>;
  readonly onRefused: (secret: string) => void;
  /** Told when the value comes to be shown or is covered again. */
  readonly onShownChange?: ((shown: boolean) => void) | undefined;
};

/**
 * The value of a variable that stays covered until a person asks for it: a Secret's key (the mask and its size) or an inline value whose name says it is a credential (the mask alone). It is the kit's `SensitiveValue`: Reveal asks once for a press, the
 * value lives in the part and nowhere else, and it is covered again on Hide and whenever anything it was read for changes, which is every input of the read (`revealKeyOf`; for an inline value its text is compared, by `useRevision`, since the key can hold
 * no part of it). A Secret the cluster does not let the person read says so as the reason of a Reveal that does nothing, and not as a failure.
 */
export function CoveredValue({ name, value, container, readSecret, overridden, refused, onRefused, onShownChange }: CoveredValueProps) {
  const reveal = overridden ? undefined : value.reveal;
  const revision = useRevision(reveal?.kind === 'inline' ? reveal.text : undefined);
  const secret = reveal?.kind === 'secret' ? reveal.reference.address.id : undefined;
  const denied = secret !== undefined && refused.has(secret);
  const key = reveal === undefined ? JSON.stringify(['covered', container, name]) : revealKeyOf(reveal, name, container, revision);
  return (
    <SensitiveValue
      label={name}
      size={value.size}
      reveal={askFor(reveal, readSecret, onRefused)}
      encoding={reveal?.kind === 'secret' ? 'base64' : 'text'}
      unavailable={denied ? `No access to Secret ${secret}` : undefined}
      resetKey={denied ? `${key}:refused` : key}
      onShownChange={onShownChange}
      mono
      data-ov-prose="data"
      data-shadowed={overridden ? '' : undefined}
    />
  );
}
