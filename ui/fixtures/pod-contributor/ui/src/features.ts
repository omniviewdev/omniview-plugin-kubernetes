import type {
  CommandContextV1,
  OfferInput,
  OfferResult,
} from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told).

export function describe(input: OfferInput<Offers['describe']>): OfferResult<Offers['describe']> {
  const where = input.node === undefined ? 'no node yet' : `node ${input.node}`;
  return {
    text: `${input.namespace ?? '?'}/${input.name ?? '?'} is ${input.phase ?? 'in no phase yet'}, on ${where}`,
  };
}

export function calm(input: OfferInput<Offers['calm']>): OfferResult<Offers['calm']> {
  return { text: `${input.name ?? 'The Pod'} has restarted ${String(input.restarts ?? 0)} times` };
}

export function argo(input: OfferInput<Offers['argo']>): OfferResult<Offers['argo']> {
  return { text: `Argo application ${input.appInstance ?? '(not named)'}` };
}

// A command: it runs after the host asked its question, with the facts of the row or page it was chosen in, and tells what came of it in a notice of this plugin.
export async function record(
  input: OfferInput<Offers['record']>,
  _context: CommandContextV1,
): OfferResult<Offers['record']> {
  const containers = input.containers ?? [];
  return {
    ok: true,
    message: `Recorded ${input.namespace ?? '?'}/${input.name ?? '?'} with ${String(containers.length)} container${containers.length === 1 ? '' : 's'}: ${containers.join(', ')}`,
  };
}

export function card(input: OfferInput<Offers['card']>): OfferResult<Offers['card']> {
  return { label: 'Fixture', value: `${input.name ?? '?'} is ${input.status ?? input.phase ?? '?'}` };
}
