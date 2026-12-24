import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';

import { isObject } from '../kinds/object';

// The port of this computer that a forward listens on: what the person typed of it, and what the plugin's backend says of it
// (`kubernetes.local-port.v1`, `pkg/plugin/resource/editor_local_port.go`). The host starts a forward on the port it is given
// or refuses it, and its refusal names no cause, so the cause is asked here.

export const LOCAL_PORT_ACTION = 'kubernetes.local-port.v1';

/** Whether this computer can listen on a port now: `denied` is a privileged port the system refuses to this user. */
export type LocalPortState = 'free' | 'taken' | 'denied';

/** What the text of the field asks for: `undefined` for the empty field, which leaves the choice to the host, and `null` for text that is no port. */
export function localPortOf(text: string): number | null | undefined {
  if (text === '') {
    return undefined;
  }

  const port = /^\d{1,5}$/u.test(text) ? Number(text) : 0;
  return port >= 1 && port <= 65_535 ? port : null;
}

/** Asks the backend of the connection the forward runs in: a quiet read, of which nothing is kept. `undefined`: it said nothing that can be read. */
export async function localPortState(pluginID: string, { route, record }: HostRecord, port: number, signal: AbortSignal): Promise<LocalPortState | undefined> {
  const answer = valueToJSON(await callAction({ pluginID, signal, request: { route, reference: record.reference, action: LOCAL_PORT_ACTION, input: jsonToValue({ port }) } }));
  const state = isObject(answer) ? answer.state : undefined;
  return state === 'free' || state === 'taken' || state === 'denied' ? state : undefined;
}
