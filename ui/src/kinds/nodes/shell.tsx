import type { ConnectionSettingsV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as host from '@omniviewdev/runtime/ui/v2';
import { callAction, extensionRootOf, jsonToValue, parseAppError, valueToJSON, type ActionOutcome, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import type { KindSessionInput, KindSessions } from '../definition';
import { isObject } from '../object';

import { nodeDetail } from './detail';

// A Node shell starts a privileged Pod, so the host asks the person: it is an action with a confirmation (`node-shell-start`), and the page draws no question of its own. The terminal opens first, in the person's press
// (the host opens one only from a user action), and the plugin's backend holds it until the yes (`pkg/plugin/exec/node_handler.go`). What did not start is told to the terminal and to the page.

export const NODE_SHELL_START_ACTION = 'node-shell-start';
export const NODE_SHELL_CANCEL_ACTION = 'kubernetes.node-shell-cancel.v1';
export const NODE_SHELL_WAITING_ACTION = 'kubernetes.node-shell-waiting.v1';

const NO_TERMINAL = 'Could not open shell';
const NO_RIGHT = 'Could not open shell: a Node shell needs the right to get nodes, and you do not have it.';
const NOT_READ = 'No Node shell was started: the image and namespace of this connection could not be read.';
const UNKNOWN = 'The Node shell may not have started. If the terminal names no Pod, none was created.';
const STOPPED = 'The request was stopped. If the terminal names no Pod, none was created.';

/** What the header says of a start the host did not run. A person's own No says it all (`denied` with no code, as a question that expired): the next press asks again, and the terminal says that nothing was started. */
function notRun(outcome: Extract<ActionOutcome, { status: 'denied' | 'cancelled' }>): string | undefined {
  if (outcome.status === 'cancelled') return STOPPED;
  if (outcome.code === 'PAUSED') return `No Node shell was started: Omniview did not ask, after your last answers. Try again in ${String(outcome.retryAfterSeconds)} seconds.`;
  return outcome.code === 'FORBIDDEN' ? 'No Node shell was started: Omniview does not allow it here.' : undefined;
}
const GONE = 'No Node shell was started: its terminal was closed, or the terminal says why.';
/** The backend's refusal of a start whose reason the terminal has said (`node_shell_start.go`): the page adds nothing to it. */
const TOLD = 'No Node shell was started. The terminal says why.';
const ALREADY = 'Omniview is already asking about this Node’s shell. Answer that question first.';
/** The person could not be asked (a server-mode window has nothing to ask with). The terminal says the same sentence (`nodewait.NotAsked`). An older host says only `UNAVAILABLE`, which is also a source that is away: it is told as a start that may not have been. */
const UNASKED = 'Not started: Omniview could not ask for a confirmation.';

/** Why no shell opens on the Node the record holds, or nothing when one can. */
export function nodeShellReason(terminal: unknown, settings: ConnectionSettingsV1 | undefined, record: HostRecord | undefined): string | undefined {
  // The question names the image the Pod runs, which only the host's settings accessor says.
  if (terminal === undefined || settings === undefined || typeof host.runAction !== 'function') {
    return 'Not in this version';
  }

  if (record === undefined || extensionRootOf(record) === undefined) {
    return 'Not connected';
  }

  const os = nodeDetail(record).metadata.labels['kubernetes.io/os'];
  return os === undefined || os === 'linux' ? undefined : 'Linux nodes only';
}

/** The image and namespace this connection's Pod will have (`pkg/plugin/exec/node_settings.go`), read for each question. */
async function podOf(settings: ConnectionSettingsV1, connection: string): Promise<{ readonly image: string; readonly namespace: string } | undefined> {
  const answer = await settings.read(connection).catch(() => undefined);
  const valueOf = (id: string): string | undefined => {
    const setting = answer?.ok ? answer.settings.find((candidate) => candidate.id === id) : undefined;
    return setting === undefined ? undefined : String(setting.value ?? setting.inherited);
  };
  const image = valueOf('node_shell_image');
  const namespace = valueOf('node_shell_namespace');
  return image === undefined || namespace === undefined ? undefined : { image, namespace };
}

/** The question this window has up for a Node: the terminal it was asked for, and the way to take it back. */
type Asking = { readonly terminal: string; readonly question: AbortController; opened: boolean };
const asking = new Map<string, Asking>();

/** Whether the terminal of a question is still there. One that cannot be asked is taken to be: not known is not no. */
async function stillWaits(plugin: string, { route, record }: HostRecord, terminal: string): Promise<boolean> {
  try {
    const answer = valueToJSON(await callAction({ pluginID: plugin, request: { route, reference: record.reference, action: NODE_SHELL_WAITING_ACTION, input: jsonToValue({ terminal }) } }));
    return !(isObject(answer) && answer.waiting === false);
  } catch {
    return true;
  }
}

export type NodeShellStart = {
  readonly plugin: string;
  readonly terminal: NonNullable<PanelHostV1['terminal']>;
  readonly settings: ConnectionSettingsV1;
  /** The verified, current record of the Node. */
  readonly record: HostRecord;
  readonly page: string;
  readonly name: string;
};

/** Why the host opened no terminal, as far as the cluster says: it does not say it, and it reads the Node before it opens one. Not known is not "you may not". */
async function noTerminal(plugin: string, { route, record }: HostRecord): Promise<string> {
  try {
    await callAction({ pluginID: plugin, request: { route, reference: record.reference, action: 'get-conditions', input: jsonToValue({}) } });
    return NO_TERMINAL;
  } catch (error) {
    return parseAppError(error).code === 'FORBIDDEN' ? NO_RIGHT : NO_TERMINAL;
  }
}

/** One press on "Node shell". Answers what the person is told when no shell was started, and nothing when one was. */
export async function startNodeShell({ plugin, terminal, settings, record, page, name }: NodeShellStart): Promise<string | undefined> {
  const { route } = record;
  const { reference } = record.record;
  const at = `${route.connection}\n${record.addressKey}`;
  const before = asking.get(at);
  if (before !== undefined) {
    // A second press: the question stands while its terminal does. That of a closed terminal is taken back, and asked anew.
    if (!before.opened || await stillWaits(plugin, record, before.terminal) || asking.get(at) !== before) {
      return ALREADY;
    }

    before.question.abort();
  }

  const mine: Asking = { terminal: crypto.randomUUID().slice(0, 8), question: new AbortController(), opened: false };
  const { signal } = mine.question;
  asking.set(at, mine);
  try {
    const params = { terminal: mine.terminal };
    try {
      // Nothing is awaited before it on a first press: the press is what lets the host open a terminal.
      await terminal.open({ record, route: { page, params: { name, ...params } }, params });
    } catch {
      return await noTerminal(plugin, record);
    }

    mine.opened = true;
    const pod = await podOf(settings, route.connection);
    let words: string | undefined = NOT_READ;
    let reason: { readonly reason?: 'unasked' } = {};
    if (pod !== undefined) {
      const outcome = await host.runAction({ pluginID: plugin, signal, request: { route, reference, action: NODE_SHELL_START_ACTION, input: jsonToValue({ ...params, ...pod }) } });
      // A question that a later press took back: that press says what comes.
      if (outcome.status === 'ok' || signal.aborted) {
        return undefined;
      }

      if (outcome.status !== 'error') {
        words = notRun(outcome);
      } else if (outcome.code === 'CONFIRMATION_UNAVAILABLE') {
        words = UNASKED;
        reason = { reason: 'unasked' };
      } else {
        words = outcome.code !== 'CONFLICT' ? UNKNOWN : outcome.message === TOLD ? undefined : GONE;
      }
    }

    // The terminal waits for a start that is not coming: the backend that holds it is told. It may know already, and a call that fails leaves the terminal to end by itself.
    void callAction({ pluginID: plugin, request: { route, reference, action: NODE_SHELL_CANCEL_ACTION, input: jsonToValue({ ...params, ...reason }) } }).catch(() => undefined);
    return words;
  } finally {
    if (asking.get(at) === mine) asking.delete(at);
  }
}

export function useNodeShell({ plugin, name, panel, settings, route: { page }, record }: KindSessionInput): KindSessions {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const terminal = panel?.terminal;
  const reason = nodeShellReason(terminal, settings, record);
  const [said, setSaid] = useState<{ readonly incarnation: string | undefined; readonly words: string }>();
  // The start is made in the press and never in an effect: the effects of a page run again when the page is shown again.
  const open = () => {
    if (reason !== undefined || terminal === undefined || settings === undefined || record === undefined) return;

    const { incarnation } = record.record.reference;
    setSaid(undefined);
    void startNodeShell({ plugin, terminal, settings, record, page, name }).then((words) => {
      // A start that came of the question takes back the word that it was open.
      setSaid((shown) => (words !== undefined ? { incarnation, words } : shown?.words === ALREADY ? undefined : shown));
    });
  };
  return {
    commands: { secondary: [{ id: 'node-shell', label: 'Node shell', disabledReason: reason, onSelect: open }] },
    operation: said === undefined || (record !== undefined && record.record.reference.incarnation !== said.incarnation)
      ? undefined
      : { state: 'failed', title: 'Node shell', text: said.words, onDismiss: () => { setSaid(undefined); } },
  };
}
