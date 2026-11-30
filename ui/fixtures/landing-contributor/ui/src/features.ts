import type {
  CommandContextV1,
  OfferInput,
  OfferResult,
} from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told). The command says in the console that it ran
// and with which facts, so that a run (and the absence of one, after a Cancel) can be seen from outside. None of them is told which connection it is on.

const serves = (capabilities: readonly string[] | undefined): string =>
  capabilities === undefined
    ? 'what its cluster serves is not known'
    : `its cluster serves ${capabilities.join(', ') || 'none of the notable groups'}`;

export function describe(input: OfferInput<Offers['describe']>): OfferResult<Offers['describe']> {
  console.info('[k2b2-landing-fixture] describe ran', JSON.stringify(input));
  return {
    text: `A connection is ${input.state ?? 'in no state'}; version ${input.kubernetesVersion ?? 'not known'}; ${serves(input.clusterCapabilities)}`,
  };
}

// A command: it runs after the host asked its question, with the facts of the connection it was chosen in, and tells what came of it in a notice of this plugin.
export async function record(
  input: OfferInput<Offers['record']>,
  _context: CommandContextV1,
): OfferResult<Offers['record']> {
  console.info('[k2b2-landing-fixture] record ran', JSON.stringify(input));
  return { ok: true, message: `Recorded a connection (${input.state ?? 'no state'})` };
}

// What the card was given, as one line of JSON: the keys it has, and none it was not given.
export function card(input: OfferInput<Offers['card']>): OfferResult<Offers['card']> {
  return { label: 'Facts', value: JSON.stringify(input) };
}
