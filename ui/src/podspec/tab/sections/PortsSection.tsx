import { Button, Chip, ChipRow, Icon, MiddleEllipsis, SectionCard, type ChipRowItem } from '@omniviewdev/kit';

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

/** What the chips of a port say, each with its words for the `+N` that lists the ones the cell has no room for: the container, the probes, a duplicate, the port on the node. A chip is 14 px of edge, and 30 with its glyph. */
function moreOf({ port, container }: PortItem): readonly ChipRowItem[] {
  const hostTip = port.hostPort === undefined ? '' : `Open on the node at ${port.hostIP === undefined || port.hostIP === '' ? '' : `${port.hostIP}:`}${String(port.hostPort)}`;
  return [
    ...(container === undefined
      ? []
      : [{ key: 'container', label: container, chrome: 30, node: <Chip size="small" tone="muted" icon="box">{container}</Chip> }]),
    ...port.probes.map((probe): ChipRowItem => ({ key: probe, label: PROBE_WORDS[probe], chrome: 30, node: <Chip size="small" icon="activity">{PROBE_WORDS[probe]}</Chip> })),
    ...(port.duplicate
      ? [{ key: 'duplicate', label: 'Duplicate', chrome: 30, node: <Chip size="small" tone="error" icon="triangle-alert" tip="Declared by another container">Duplicate</Chip> }]
      : []),
    ...(port.hostPort === undefined
      ? []
      : [{ key: 'node', label: `Node ${String(port.hostPort)}`, chrome: 30, node: <Chip size="small" tone="warning" icon="server" tip={hostTip}>{`Node ${String(port.hostPort)}`}</Chip> }]),
  ];
}

/**
 * A list of ports: each its number, its protocol and its name, with what says more of it: the probes that check it, another container that declares it, the port it is open on at the node, and a Forward. A row never wraps, so every row is as tall as another at any width:
 * the rows are one grid, each of the same six cells (`data-cell`) in the same columns, whether it has a name, chips or a Forward. The name is cut at the end where the column is short, the chips are one row of the kit's that gives way to a `+N`, and the end cell keeps the width of a
 * Forward in every row of the list, where one has it.
 */
export function PortList({ ports }: { readonly ports: readonly PortItem[] }) {
  const end = ports.some(({ forward }) => forward !== undefined);
  return (
    <ul className={styles.ports} aria-label="Ports" data-end={end ? 'forward' : 'none'}>
      {ports.map((item) => {
        const { port, container, forward } = item;
        const more = moreOf(item);
        return (
          <li key={`${container ?? ''}:${port.key}`} className={styles.port} data-port={port.number}>
            <span className={styles.portGlyph} data-cell="glyph">
              <Icon name="network" size={16} />
            </span>
            <span className={styles.portNumber} data-cell="number">
              {port.number}
            </span>
            <span className={styles.portProtocol} data-cell="protocol">
              <Chip size="small">{port.protocol}</Chip>
            </span>
            <span className={styles.portName} data-cell="name">
              {port.name === undefined ? null : <MiddleEllipsis>{port.name}</MiddleEllipsis>}
            </span>
            <span className={styles.portMore} data-cell="more">
              {more.length === 0 ? null : <ChipRow items={more} />}
            </span>
            <span className={styles.portEnd} data-cell="end">
              {forward === undefined ? null : <Forward action={forward} />}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** What a container declares of its ports, where the Pod's own command can forward one. `forward` presses for a port of this container; none in a template, which runs nothing. */
export function PortsSection({ model, forward }: { readonly model: readonly PortRow[]; readonly forward?: ((port: number) => PaneAction | undefined) | undefined }) {
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Ports" level={3} count={model.length} pad>
      <PortList ports={model.map((port) => ({ port, forward: port.forwardable ? forward?.(port.number) : undefined }))} />
    </SectionCard>
  );
}
