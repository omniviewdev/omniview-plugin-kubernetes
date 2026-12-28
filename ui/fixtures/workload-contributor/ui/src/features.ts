import type {
  CommandContextV1,
  OfferInput,
  OfferResult,
} from '@omniviewdev/runtime/ui/extensions/v2';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told). The Service's item
// and the command say in the console that they ran and with which facts (the name among them), so that a run (and the absence of one, after a Cancel) can be seen from outside.

/** A count the object may not have said: 0 is a count, and a fact that is not there is not known. */
const counted = (value: number | undefined): string => (value === undefined ? 'not known' : String(value));

/** The namespace of an object, as the host says its scope. */
const namespaceOf = (scope: readonly string[] | undefined) =>
  scope?.find((part) => part.startsWith('namespace='))?.slice('namespace='.length);

export function describe(input: OfferInput<Offers['describe']>): OfferResult<Offers['describe']> {
  return {
    text: `${namespaceOf(input.scope) ?? '?'}/${input.name ?? '?'}: ${counted(input.desiredReplicas)} replicas, ${counted(input.readyReplicas)} ready`,
  };
}

// The Service's item tells what it was given, whole.
export function about(input: OfferInput<Offers['about']>): OfferResult<Offers['about']> {
  console.info('[k2b1-workload-fixture] about ran', JSON.stringify(input));
  return { text: `It received ${JSON.stringify(input)}` };
}

// A command: it runs after the host asked its question, with the facts of the row or page it was chosen in, and tells what came of it in a notice of this plugin.
export async function record(
  input: OfferInput<Offers['record']>,
  _context: CommandContextV1,
): OfferResult<Offers['record']> {
  console.info('[k2b1-workload-fixture] record ran', JSON.stringify(input));
  return {
    ok: true,
    message: `Recorded ${namespaceOf(input.scope) ?? '?'}/${input.name ?? '?'} of ${counted(input.desiredReplicas)} replicas`,
  };
}
