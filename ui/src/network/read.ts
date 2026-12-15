import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';

// What the plugin's backend says of the objects a Service or a NetworkPolicy refers to by a selector, and how the page asks it. A selector is not a reference, so the history (which records references) cannot state it: the plugin's Go side lists the Pods the
// object's own selector finds, and the EndpointSlices of a Service, and answers counts and the first rows. The page reads the answer and derives nothing from any list of other objects (`../kinds/detail/overview.ts`); the answers are decoded here from
// what the wire says, each part kept only when it has the shape the backend gives it: an answer that does not is a failed read, never a partial truth.

/** The action of the backend that reads the Pods a Service selects and the readiness of its endpoints (`pkg/plugin/resource/editor_network.go`). */
export const SERVICE_NETWORK_ACTION = 'kubernetes.service-network.v1';

/** The action of the backend that reads the Pods a NetworkPolicy selects. */
export const POLICY_PODS_ACTION = 'kubernetes.network-policy-pods.v1';

/** A part the credential may not list (`forbidden`) or that could not be read (`failed`) has no count: the page says so in words and draws no zero. */
export type Unreadable = { readonly state: 'forbidden' | 'failed' };

export type PodRow = {
  readonly name: string;
  /** `Terminating` for a Pod that is being deleted, else its phase: the word the Pods table shows. */
  readonly phase: string;
  readonly ready: boolean;
  /** The containers that are ready out of those the Pod has, `1/2`. */
  readonly containers: string;
};

export type SelectedPods =
  | Unreadable
  | {
      readonly state: 'ok';
      readonly total: number;
      readonly ready: number;
      /** The backend read as many Pods as it bounds a list at, and there were more: the counts are of what it read. */
      readonly truncated: boolean;
      /** The first Pods in name order: the counts are of all of them. */
      readonly items: readonly PodRow[];
    };

export type EndpointCounts =
  | Unreadable
  | {
      readonly state: 'ok';
      readonly total: number;
      readonly ready: number;
      readonly notReady: number;
      readonly terminating: number;
      readonly slices: number;
      readonly truncated: boolean;
    };

/** What a Service's read answers. A Service with no selector selects nothing: it has no `pods`. */
export type ServiceNetwork = { readonly pods: SelectedPods | undefined; readonly endpoints: EndpointCounts };

export type PolicyPods = { readonly pods: SelectedPods };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The wire carries int64 as a number or as its decimal text, as the host's value reader gives them. */
const counted = (value: unknown): number | undefined => (whole(value) ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : undefined);

function unreadable(part: Readonly<Record<string, unknown>>): Unreadable | undefined {
  return part.state === 'forbidden' || part.state === 'failed' ? { state: part.state } : undefined;
}

function podRow(value: unknown): PodRow | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.phase !== 'string' || typeof value.ready !== 'boolean' || typeof value.containers !== 'string') {
    return undefined;
  }

  return { name: value.name, phase: value.phase, ready: value.ready, containers: value.containers };
}

export function decodePods(part: unknown): SelectedPods | undefined {
  if (!isRecord(part)) {
    return undefined;
  }

  const refused = unreadable(part);
  if (refused !== undefined) {
    return refused;
  }

  const total = counted(part.total);
  const ready = counted(part.ready);
  if (part.state !== 'ok' || total === undefined || ready === undefined || typeof part.truncated !== 'boolean' || !Array.isArray(part.items)) {
    return undefined;
  }

  const items = part.items.map(podRow);
  return items.every((item): item is PodRow => item !== undefined) ? { state: 'ok', total, ready, truncated: part.truncated, items } : undefined;
}

function decodeEndpoints(part: unknown): EndpointCounts | undefined {
  if (!isRecord(part)) {
    return undefined;
  }

  const refused = unreadable(part);
  if (refused !== undefined) {
    return refused;
  }

  const [total, ready, notReady, terminating, slices] = [part.total, part.ready, part.notReady, part.terminating, part.slices].map(counted);
  if (part.state !== 'ok' || total === undefined || ready === undefined || notReady === undefined || terminating === undefined || slices === undefined || typeof part.truncated !== 'boolean') {
    return undefined;
  }

  return { state: 'ok', total, ready, notReady, terminating, slices, truncated: part.truncated };
}

export function decodeServiceNetwork(answer: unknown): ServiceNetwork | undefined {
  if (!isRecord(answer)) {
    return undefined;
  }

  const endpoints = decodeEndpoints(answer.endpoints);
  const pods = answer.pods === undefined ? undefined : decodePods(answer.pods);
  return endpoints === undefined || (answer.pods !== undefined && pods === undefined) ? undefined : { pods, endpoints };
}

export function decodePolicyPods(answer: unknown): PolicyPods | undefined {
  const pods = isRecord(answer) ? decodePods(answer.pods) : undefined;
  return pods === undefined ? undefined : { pods };
}

/**
 * Asks the backend one of the two reads for the object a record holds. It takes no input: the selector is the one the cluster holds, never one the page sends. The call is the runtime's `callAction`, a quiet finite read (no activity record, nothing kept
 * in the query client); the answer is for this caller alone, and a rejection is the host's own, as it came.
 */
export async function askNetwork(pluginID: string, { route, record }: HostRecord, action: string, signal: AbortSignal): Promise<unknown> {
  return valueToJSON(await callAction({ pluginID, signal, request: { route, reference: record.reference, action, input: jsonToValue({}) } }));
}
