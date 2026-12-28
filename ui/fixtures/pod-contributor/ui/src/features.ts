import type {
  CommandContextV1,
  OfferInput,
  OfferResult,
} from '@omniviewdev/runtime/ui/extensions/v2';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

/** The namespace of a Pod, as the host says its scope. */
const namespaceOf = (scope: readonly string[] | undefined) =>
  scope?.find((part) => part.startsWith('namespace='))?.slice('namespace='.length);

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told).

export function describe(input: OfferInput<Offers['describe']>): OfferResult<Offers['describe']> {
  const where = input.node === undefined ? 'no node yet' : `node ${input.node}`;
  return {
    text: `${namespaceOf(input.scope) ?? '?'}/${input.name ?? '?'} is ${input.phase ?? 'in no phase yet'}, on ${where}`,
  };
}

// A command: it runs after the host asked its question, with the facts of the row or page it was chosen in, and tells what came of it in a notice of this plugin. It says in the console that it ran and for which Pod, so that a run
// (and the absence of one, after a Cancel) can be seen from outside.
export async function record(
  input: OfferInput<Offers['record']>,
  _context: CommandContextV1,
): OfferResult<Offers['record']> {
  console.info('[k2a-pod-fixture] record ran', JSON.stringify(input));
  const containers = input.containers ?? [];
  return {
    ok: true,
    message: `Recorded ${namespaceOf(input.scope) ?? '?'}/${input.name ?? '?'} with ${String(containers.length)} container${containers.length === 1 ? '' : 's'}: ${containers.join(', ')}`,
  };
}

export function card(input: OfferInput<Offers['card']>): OfferResult<Offers['card']> {
  return { label: 'Fixture', value: `${input.name ?? '?'} is ${input.status ?? input.phase ?? '?'}` };
}

// What the card was given, as one line of JSON: the keys it has, and none it was not given (a fact that is not known is a key that is not there).
export function everything(input: OfferInput<Offers['everything']>): OfferResult<Offers['everything']> {
  return { label: 'Facts', value: JSON.stringify(input) };
}
