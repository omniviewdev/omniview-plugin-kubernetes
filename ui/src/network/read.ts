import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';

// What the plugin's backend says of the EndpointSlices of a Service, and how the page asks it. The conditions of an endpoint (ready, not ready, terminating) are inside a slice and no resource of the graph's, so no relationship states them: the plugin's Go side lists
// the slices that name the Service and answers the counts. The Pods a Service or a NetworkPolicy selects are the graph's to say (`./selectedPods.ts`). The answer is decoded here from what the wire says, each part kept only when it has the shape the backend gives it: an
// answer that does not is a failed read, never a partial truth.

/** The action of the backend that reads the endpoints of a Service (`pkg/plugin/resource/editor_service_endpoints.go`). */
export const SERVICE_ENDPOINTS_ACTION = 'kubernetes.service-endpoints.v1';

/** A part the credential may not list (`forbidden`) or that could not be read (`failed`) has no count: the page says so in words and draws no zero. */
export type Unreadable = { readonly state: 'forbidden' | 'failed' };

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

/** What a Service's read answers. */
export type ServiceEndpoints = { readonly endpoints: EndpointCounts };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The wire carries int64 as a number or as its decimal text, as the host's value reader gives them. */
const counted = (value: unknown): number | undefined => (whole(value) ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : undefined);

function unreadable(part: Readonly<Record<string, unknown>>): Unreadable | undefined {
  return part.state === 'forbidden' || part.state === 'failed' ? { state: part.state } : undefined;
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

export function decodeServiceEndpoints(answer: unknown): ServiceEndpoints | undefined {
  if (!isRecord(answer)) {
    return undefined;
  }

  const endpoints = decodeEndpoints(answer.endpoints);
  return endpoints === undefined ? undefined : { endpoints };
}

/**
 * Asks the backend for the endpoints of the Service a record holds. It takes no input: the Service is the one the cluster holds, never one the page sends. The call is the runtime's `callAction`, a quiet finite read (no activity record, nothing kept in the query
 * client); the answer is for this caller alone, and a rejection is the host's own, as it came.
 */
export async function askNetwork(pluginID: string, { route, record }: HostRecord, action: string, signal: AbortSignal): Promise<unknown> {
  return valueToJSON(await callAction({ pluginID, signal, request: { route, reference: record.reference, action, input: jsonToValue({}) } }));
}
