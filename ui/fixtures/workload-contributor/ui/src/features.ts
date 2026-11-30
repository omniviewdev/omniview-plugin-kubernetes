import type {
  CommandContextV1,
  OfferInput,
  OfferResult,
} from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// What the executable offers do: each is an exported function named by its offer's local ID, given only the facts it asked for and nothing of the owner (a missing fact is absent, so each says what it was not told).

export function describe(input: OfferInput<Offers['describe']>): OfferResult<Offers['describe']> {
  const serves = input.clusterCapabilities === undefined ? 'what its cluster serves is not known' : `its cluster serves ${input.clusterCapabilities.join(', ') || 'none of the notable groups'}`;
  return { text: `${input.kind ?? 'Object'} of ${String(input.replicas ?? '?')} replicas, created ${input.createdAt ?? 'at a time not known'}; ${serves}` };
}

export function about(input: OfferInput<Offers['about']>): OfferResult<Offers['about']> {
  const serves = input.clusterCapabilities === undefined ? 'what its cluster serves is not known' : `its cluster serves ${input.clusterCapabilities.join(', ') || 'none of the notable groups'}`;
  return { text: `Service created ${input.createdAt ?? 'at a time not known'}; ${serves}` };
}

// A command: it runs after the host asked its question, with the facts of the row or page it was chosen in, and tells what came of it in a notice of this plugin. It says in the console that it ran and with which facts, so that a run
// (and the absence of one, after a Cancel) can be seen from outside.
export async function record(
  input: OfferInput<Offers['record']>,
  _context: CommandContextV1,
): OfferResult<Offers['record']> {
  console.info('[k2b1-workload-fixture] record ran', JSON.stringify(input));
  return { ok: true, message: `Recorded a ${input.kind ?? 'object'} of ${String(input.replicas ?? '?')} replicas` };
}
