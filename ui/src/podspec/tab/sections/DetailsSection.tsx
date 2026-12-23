import { SectionCard } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import type { FactRow } from '../../facts';

import { Facts } from './Facts';
import { NETWORK_FACTS } from './networkFacts';

/** What the Pod says of itself that is not of its network: the account it runs as and the settings of its lifetime that are not the defaults. `facts` are all the Pod's (`podFacts`); the network's are the Network section's. */
export function DetailsSection({ facts, resolve }: { readonly facts: readonly FactRow[]; readonly resolve: Resolve }) {
  const own = facts.filter((fact) => !NETWORK_FACTS.has(fact.id));
  if (own.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Details" pad>
      <Facts facts={own} resolve={resolve} />
    </SectionCard>
  );
}
