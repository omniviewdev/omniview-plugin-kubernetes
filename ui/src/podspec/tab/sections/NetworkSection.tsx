import { SectionCard } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import type { FactRow } from '../../facts';
import type { PortRow } from '../../ports';
import type { PaneAction } from '../actions';

import { Facts } from './Facts';
import { NETWORK_FACTS } from './networkFacts';
import { PortList } from './PortsSection';
import styles from './sections.module.css';

const NOWHERE: Resolve = () => undefined;

export type PodPort = { readonly container: string; readonly port: PortRow };

/** How the Pod is reached: its addresses, the settings of its network that are not the defaults, and the ports of all its containers, each with its container. `facts` are all the Pod's (`podFacts`); a template has no address. */
export function NetworkSection({ facts, ports, forward }: { readonly facts: readonly FactRow[]; readonly ports: readonly PodPort[]; readonly forward?: ((container: string, port: number) => PaneAction | undefined) | undefined }) {
  const own = facts.filter((fact) => NETWORK_FACTS.has(fact.id));
  if (own.length === 0 && ports.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Network" pad>
      <div className={styles.network}>
        {own.length === 0 ? null : <Facts facts={own} resolve={NOWHERE} />}
        {ports.length === 0 ? null : <PortList ports={ports.map(({ container, port }) => ({ port, container, forward: port.forwardable ? forward?.(container, port.number) : undefined }))} />}
      </div>
    </SectionCard>
  );
}
