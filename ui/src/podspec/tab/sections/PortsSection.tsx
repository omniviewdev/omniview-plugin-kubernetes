import { Button, Chip, Icon, SectionCard } from '@omniviewdev/kit';

import type { PortProbe, PortRow } from '../../ports';
import type { PaneAction } from '../actions';

import styles from './sections.module.css';

const PROBE_WORDS: Readonly<Record<PortProbe, string>> = { startup: 'Startup', liveness: 'Liveness', readiness: 'Readiness' };

export type PortItem = {
  readonly port: PortRow;
  /** The container the port is of, where the list is of more than one. */
  readonly container?: string | undefined;
  /** What the Forward button presses; none for a port that cannot be forwarded and for a template. */
  readonly forward?: PaneAction | undefined;
};

/** The Forward of a port: pressed, it does what the Pod's command does, and it says in its description why it cannot be pressed now. */
function Forward({ action }: { readonly action: PaneAction }) {
  return (
    <Button variant="ghost" size="row" icon="arrow-right" {...(action.disabledReason === undefined ? {} : { disabledReason: action.disabledReason })} onClick={action.onSelect}>
      Forward
    </Button>
  );
}

/** A list of ports: each its number, its protocol and its name, with what says more of it: the probes that check it, another container that declares it, the port it is open on at the node, and a Forward. */
export function PortList({ ports }: { readonly ports: readonly PortItem[] }) {
  return (
    <ul className={styles.ports} aria-label="Ports">
      {ports.map(({ port, container, forward }) => (
        <li key={`${container ?? ''}:${port.key}`} className={styles.port} data-port={port.number}>
          <Icon name="network" size={16} />
          <span className={styles.portNumber}>{port.number}</span>
          <Chip size="small">{port.protocol}</Chip>
          {port.name === undefined ? null : <span className={styles.portName}>{port.name}</span>}
          {container === undefined ? null : (
            <span className={styles.portContainer}>
              <Chip size="small" tone="muted" icon="box">
                {container}
              </Chip>
            </span>
          )}
          {port.probes.map((probe) => (
            <Chip key={probe} size="small" icon="activity">
              {PROBE_WORDS[probe]}
            </Chip>
          ))}
          {port.duplicate ? (
            <Chip size="small" tone="error" icon="triangle-alert" tip="Declared by another container">
              Duplicate
            </Chip>
          ) : null}
          {port.hostPort === undefined ? null : (
            <Chip size="small" tone="warning" icon="server" tip={`Open on the node at ${port.hostIP === undefined || port.hostIP === '' ? '' : `${port.hostIP}:`}${String(port.hostPort)}`}>
              {`Node ${String(port.hostPort)}`}
            </Chip>
          )}
          {forward === undefined ? null : (
            <span className={styles.portEnd}>
              <Forward action={forward} />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What a container declares of its ports, where the Pod's own command can forward one. `forward` presses for a port of this container; none in a template, which runs nothing. */
export function PortsSection({ model, forward }: { readonly model: readonly PortRow[]; readonly forward?: ((port: number) => PaneAction | undefined) | undefined }) {
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Ports" level={3} meta={String(model.length)} pad>
      <PortList ports={model.map((port) => ({ port, forward: port.forwardable ? forward?.(port.number) : undefined }))} />
    </SectionCard>
  );
}
