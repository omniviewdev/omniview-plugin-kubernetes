import { callAction, jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';

import type { Reveal } from './env';

// What a press of Reveal asks of the host, and the key a revealed value is held under. The value of a Secret's key is in no read of the plugin: a list, a page, a Get and a live source send each key's name and size. The one way to it is the plugin's
// `kubernetes.secret-value.v1`, which answers one key of one Secret to the caller that asked. It is called through the runtime's `callAction`, which keeps nothing: not in the query client, not as a notification, not as an activity record, so the value
// is held by the part that asked (the kit's `SensitiveValue`) and by nothing else, for as long as that part shows it.

/** The action of the plugin's backend that reads the value of one key of a Secret. */
export const SECRET_VALUE_ACTION = 'kubernetes.secret-value.v1';
/** The same read, for a value that goes to the clipboard and is not shown: its question says so. */
export const SECRET_COPY_ACTION = 'kubernetes.secret-copy.v1';

/** What a reveal of a Secret's key asks for: the Secret as the host holds it, and the key. */
export type SecretReveal = Extract<Reveal, { readonly kind: 'secret' }>;

/** Reads the bytes of one key of a Secret, as base64 text, for as long as the signal lives: a read that is out when it ends is cancelled at its source and delivers nothing. */
export type ReadSecret = (target: SecretReveal, signal: AbortSignal) => Promise<string>;

/** A value that the call returns is the one asked for or it is none: a refusal that says what it got would carry the value, so it says only that it is not the value. */
const isAnswerTo = (answer: unknown, key: string): answer is { readonly value: string } =>
  typeof answer === 'object' && answer !== null && Reflect.get(answer, 'key') === key && Reflect.get(answer, 'encoding') === 'base64' && typeof Reflect.get(answer, 'value') === 'string';

/**
 * The reader of a page of the plugin `pluginID`. A press is a call: the plugin's action, with the incarnation of the Secret the page read (the action refuses a request without one: a Secret deleted and made again under its name is another Secret) and
 * the version of it that the page showed (the value is then handed out only for that version, so it never stands beside the size of another). A rejection is the host's own, as it came, so that the caller can tell a refusal (FORBIDDEN) from another failure; a
 * refusal to read the answer says nothing of what it held.
 */
export function secretReader(pluginID: string, action: typeof SECRET_VALUE_ACTION | typeof SECRET_COPY_ACTION = SECRET_VALUE_ACTION): ReadSecret {
  return async ({ route, reference, key, version }, signal) => {
    // The question names it, since every environment can have a Secret of this name.
    const namespace = reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '';
    const answer = valueToJSON(
      await callAction({
        pluginID,
        signal,
        request: { route, reference, action, input: jsonToValue(version === '' ? { key, namespace } : { key, namespace, resourceVersion: version }) },
      }),
    );
    if (!isAnswerTo(answer, key)) {
      throw new TypeError('The answer is not the value that was asked for.');
    }

    return answer.value;
  };
}

/**
 * What a value was read for, as the one key under which it is shown: every input of the read, so that a value read for one thing is never shown for another. For a Secret's key: the connection, the namespace, the name and the incarnation of the Secret
 * (all in its reference), the key, the version, and the container and the variable the row is of. For an inline value: the variable and the container, and `revision`, how many times its text has changed (`useRevision`, which compares the texts). The key
 * holds nothing of an inline value, not a part of it, a digest of it or its length: two values can have one digest, and a value that was read for one text must not stay shown for another. A Secret's key has no revision: all that it was read for is in its key.
 * The parts are told apart by their place and not by how they run together.
 */
export function revealKeyOf(reveal: Reveal, variable: string, container: string, revision: number): string {
  return JSON.stringify(
    reveal.kind === 'inline'
      ? ['inline', container, variable, revision]
      : ['secret', container, variable, reveal.route.connection, reveal.reference, reveal.key, reveal.version],
  );
}
