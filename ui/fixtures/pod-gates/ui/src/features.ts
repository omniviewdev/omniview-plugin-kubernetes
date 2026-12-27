import type { OfferInput, OfferResult } from '@omniviewdev/runtime/ui/extensions/v2';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told).

export function calm(input: OfferInput<Offers['calm']>): OfferResult<Offers['calm']> {
  return { text: `${input.name ?? 'The Pod'} has restarted ${String(input.restarts ?? 0)} times` };
}

export function argo(input: OfferInput<Offers['argo']>): OfferResult<Offers['argo']> {
  return { text: `${input.name ?? 'The Pod'} belongs to an Argo application` };
}
