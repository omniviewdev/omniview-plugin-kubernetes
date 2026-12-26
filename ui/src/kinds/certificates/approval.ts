import { callAction, jsonToValue, runAction, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { KindSessionInput, KindSessions } from '../definition';
import { member, text } from '../object';
import { saysUnknown } from '../saveOutcome';

import { factsOf } from './facts';
import { requestState } from './status';

// Approving and denying a certificate request (`pkg/plugin/resource/editor_certificate_approval.go`). The host asks the person, in its own window. A request that is decided offers neither, and nor does one the cluster says
// the person may not decide; while that is not known they are offered, and the server decides.

export const APPROVE = { id: 'approve', label: 'Approve', icon: 'check' } as const;
export const DENY = { id: 'deny', label: 'Deny', icon: 'close' } as const;
const ACTIONS = { approve: 'kubernetes.certificate-request-approve.v1', deny: 'kubernetes.certificate-request-deny.v1' } as const;
const ACCESS = 'kubernetes.certificate-request-access.v1';
/** How long the cluster's answer about the person's rights is taken as it was. */
const ASKED_FOR = 60_000;

const answers = new Map<string, { readonly allowed: boolean; readonly at: number }>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The rights are over a signer, not over one request: the requests of a signer share the answer. */
function signerKey(plugin: string, { route, record: { body, reference } }: HostRecord): string {
  const spec = member(body, 'spec');
  const issuer = member(spec, 'issuerRef');
  return JSON.stringify([plugin, route.connection, reference.address.type, reference.address.scope, member(spec, 'signerName'), member(issuer, 'group'), member(issuer, 'kind'), member(issuer, 'name')]);
}

/** Whether the person may decide the request, as far as is known: the cluster is asked where the answer is old or missing. */
export function mayDecide(plugin: string, record: HostRecord): boolean {
  const key = signerKey(plugin, record);
  const held = answers.get(key);
  if (held === undefined || Date.now() - held.at >= ASKED_FOR) {
    const allowed = held?.allowed ?? true;
    answers.set(key, { allowed, at: Date.now() });
    const { route, record: { reference } } = record;
    void callAction({ pluginID: plugin, request: { route, reference, action: ACCESS, input: jsonToValue({}) } }).then((value) => {
      answers.set(key, { allowed: member(valueToJSON(value), 'approve') !== false, at: Date.now() });
      for (const listener of listeners) {
        listener();
      }
    }).catch(() => undefined);
  }

  return answers.get(key)!.allowed;
}

const ALREADY = 'Omniview is already asking about this request. Answer that question first.';
const NOT_READ = 'Not asked: what the request asks for could not be read';
/** The errors the host has no notice for: the source did not answer, so no question came. Every other it says itself. */
const UNANSWERED: ReadonlySet<string> = new Set(['TIMEOUT', 'UNAVAILABLE', 'CONNECTION_ERROR']);
/** The requests that a question of this window is up for, each with its answer to come. */
const asking = new Map<string, Promise<void>>();

/** What a press tells the person. With `until` it holds only until then. */
interface Said { readonly state: 'failed' | 'unknown'; readonly words: string; readonly until?: Promise<void> | undefined }

/**
 * Runs the decision on the request as the person saw it, one question at a time: the host asks first, and lists whom the certificate is for, as it is given here. Answers what the person is told where the host's notices tell nothing; a No
 * is nothing gone wrong.
 */
export async function decide(plugin: string, record: HostRecord, verb: 'approve' | 'deny'): Promise<Said | undefined> {
  const { route, record: { reference, body } } = record;
  const at = `${route.connection}\n${record.addressKey}`;
  const open = asking.get(at);
  if (open !== undefined) {
    return { state: 'failed', words: ALREADY, until: open };
  }

  let answered = () => undefined as void;
  asking.set(at, new Promise((resolve) => {
    answered = resolve;
  }));
  try {
    const facts = await factsOf(plugin, record).catch(() => undefined);
    if (facts === undefined) {
      return { state: 'failed', words: NOT_READ };
    }

    // What a decision is given are the parameters of its question: not what only the page reads.
    const { unreadable, nameList: _, ...said } = facts;
    if (verb === 'approve' && unreadable !== undefined) {
      return { state: 'failed', words: 'Not approved: the request cannot be read' };
    }

    const resourceVersion = text(member(member(body, 'metadata'), 'resourceVersion')) ?? '';
    const input = jsonToValue({ resourceVersion, ...said });
    const outcome = await runAction({ pluginID: plugin, request: { route, reference, action: ACTIONS[verb], input } });
    // Right after the person's own No the host asks nobody and answers from that: without a word the press would seem lost. The words go when the time is over.
    if (outcome.status === 'denied' && outcome.code === 'PAUSED' && outcome.retryAfterSeconds !== undefined) {
      const seconds = outcome.retryAfterSeconds;
      return {
        state: 'failed',
        words: `You said no. You can ask again in ${seconds} s.`,
        until: new Promise((resolve) => {
          setTimeout(resolve, seconds * 1000);
        }),
      };
    }

    if (outcome.status !== 'error' || !UNANSWERED.has(outcome.code)) {
      return undefined;
    }

    // Without an answer the decision may have been made.
    const words = saysUnknown(outcome.message) ? `May have been ${verb === 'approve' ? 'approved' : 'denied'}` : `No answer: ${outcome.message.replace(/\.$/, '')}`;
    return { state: 'unknown', words };
  } finally {
    asking.delete(at);
    answered();
  }
}

/** The commands of a certificate request's page. */
export function useCertificateDecision({ plugin, record }: KindSessionInput): KindSessions {
  const pending = record !== undefined && requestState(record.record.body) === 'Pending' ? record : undefined;
  const allowed = useSyncExternalStore(subscribe, () => pending === undefined || (answers.get(signerKey(plugin, pending))?.allowed ?? true));
  useEffect(() => {
    if (pending !== undefined) {
      mayDecide(plugin, pending);
    }
  }, [plugin, pending]);
  const [said, setSaid] = useState<{ readonly of: string | undefined; readonly title: string } & Said>();
  const press = ({ id, label }: typeof APPROVE | typeof DENY) => ({
    id,
    label,
    onSelect: () => {
      setSaid(undefined);
      // An answer to the question takes back the word that it was open.
      void decide(plugin, pending!, id).then((answer) => {
        const next = answer && { of: pending!.record.reference.incarnation, title: label, ...answer };
        setSaid(next);
        void answer?.until?.then(() => {
          setSaid((current) => (current === next ? undefined : current));
        });
      });
    },
  });
  return {
    ...(pending === undefined || !allowed ? {} : { commands: { secondary: [press(APPROVE), press(DENY)] } }),
    operation: said === undefined || (record !== undefined && record.record.reference.incarnation !== said.of) || (said.state === 'unknown' && pending === undefined) ? undefined : { state: said.state, title: said.title, text: said.words, onDismiss: () => { setSaid(undefined); } },
  };
}
