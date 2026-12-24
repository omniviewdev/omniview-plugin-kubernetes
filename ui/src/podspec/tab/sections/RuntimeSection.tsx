import { SectionCard } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import type { FactRow } from '../../facts';

import { Facts } from './Facts';

const NOWHERE: Resolve = () => undefined;

/** How a container runs, where it is not as every container does: the user the runtime started it as and the settings that are not the defaults. Nothing when everything is. */
export function RuntimeSection({ model }: { readonly model: readonly FactRow[] }) {
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Runtime" level={3} pad>
      <Facts facts={model} resolve={NOWHERE} labelWidth={96} />
    </SectionCard>
  );
}
