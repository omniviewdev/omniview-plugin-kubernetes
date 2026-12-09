import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { portsOf } from '../../ports';

import { NetworkSection } from './NetworkSection';
import { PortsSection } from './PortsSection';
import { action, containerOf, renderSection, specOf } from './testing';

// The ports of a container: a number, a protocol and a name each, with the probes that check it, another container that declares it, the port it is open on at the node, and a Forward the Pod's own command answers.

afterEach(cleanup);

const model = (container: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
  const { spec, container: one } = containerOf(container, rest);
  return portsOf(one, spec);
};

const items = () => within(screen.getByRole('list', { name: 'Ports' })).getAllByRole('listitem');

describe('the ports of a container', () => {
  it('are each a number, a protocol and a name, with the probes that check it', () => {
    renderSection(
      <PortsSection
        model={model({
          ports: [{ containerPort: 8080, name: 'http' }, { containerPort: 9090, name: 'metrics' }],
          livenessProbe: { httpGet: { port: 'http' } },
          readinessProbe: { tcpSocket: { port: 8080 } },
        })}
      />,
    );
    const [http, metrics] = items();
    for (const word of ['8080', 'TCP', 'http', 'Liveness', 'Readiness']) {
      expect(http).toHaveTextContent(word);
    }

    expect(http).not.toHaveTextContent('Startup');
    expect(metrics).toHaveTextContent('9090');
    expect(metrics).not.toHaveTextContent(/Liveness|Readiness|Startup/);
  });

  it('are in the order of the spec, and not there for a container that declares none', () => {
    renderSection(<PortsSection model={model({ ports: [{ containerPort: 9090 }, { containerPort: 80 }] })} />);
    expect(items().map((item) => item.getAttribute('data-port'))).toEqual(['9090', '80']);
    cleanup();
    const { container } = renderSection(<PortsSection model={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('mark a port that another container of the Pod declares, and a port that is open on the node', () => {
    const spec = specOf([{ ports: [{ containerPort: 8080 }, { containerPort: 53, protocol: 'UDP', hostPort: 5353 }] }, { ports: [{ containerPort: 8080 }] }]);
    const [first] = spec.containers ?? [];
    renderSection(<PortsSection model={portsOf(first!, spec)} />);
    const [clash, open] = items();
    expect(within(clash!).getByText('Duplicate')).toBeInTheDocument();
    expect(within(open!).getByText('Node 5353')).toBeInTheDocument();
  });

  it('have the Forward of the Pod, pressed for its port, and none where the Pod says none or the port is not TCP', () => {
    const press = action();
    const forward = vi.fn((port: number) => (port === 9090 ? undefined : press));
    renderSection(<PortsSection model={model({ ports: [{ containerPort: 8080 }, { containerPort: 9090 }, { containerPort: 53, protocol: 'UDP' }] })} forward={forward} />);
    const [one, two, three] = items();
    fireEvent.click(within(one!).getByRole('button', { name: 'Forward' }));
    expect(forward).toHaveBeenCalledWith(8080);
    expect(press.onSelect).toHaveBeenCalledTimes(1);
    expect(within(two!).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
    expect(within(three!).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
    expect(forward).not.toHaveBeenCalledWith(53);
  });

  it('say why Forward cannot be pressed, and do nothing when it is', () => {
    const press = action({ disabledReason: 'Waiting for the host to forward port 8080' });
    renderSection(<PortsSection model={model({ ports: [{ containerPort: 8080 }] })} forward={() => press} />);
    const button = screen.getByRole('button', { name: 'Forward' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Waiting for the host to forward port 8080');
    fireEvent.click(button);
    expect(press.onSelect).not.toHaveBeenCalled();
  });

  it('have no Forward in a template, which gives none', () => {
    renderSection(<PortsSection model={model({ ports: [{ containerPort: 8080 }] })} />);
    expect(screen.queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });
});

describe('the ports of a Pod', () => {
  it('are those of every container, each with its container, and the Forward of its container and its port', () => {
    const spec = specOf([{ ports: [{ containerPort: 8080 }] }, { ports: [{ containerPort: 9090 }] }]);
    const ports = (spec.containers ?? []).flatMap((container) => portsOf(container, spec).map((port) => ({ container: container.name, port })));
    const press = action();
    const forward = vi.fn(() => press);
    renderSection(<NetworkSection facts={[]} ports={ports} forward={forward} />);
    const [first, second] = items();
    expect(within(first!).getByText('c0')).toBeInTheDocument();
    expect(within(second!).getByText('c1')).toBeInTheDocument();
    fireEvent.click(within(second!).getByRole('button', { name: 'Forward' }));
    expect(forward).toHaveBeenCalledWith('c1', 9090);
    expect(press.onSelect).toHaveBeenCalledTimes(1);
  });

  it('has the container of a port as a chip with the glyph of a container, which no one reads as one more word of the port\'s own name', () => {
    const spec = specOf([{ ports: [{ containerPort: 8080, name: 'http' }] }]);
    const ports = (spec.containers ?? []).flatMap((container) => portsOf(container, spec).map((port) => ({ container: container.name, port })));
    renderSection(<NetworkSection facts={[]} ports={ports} />);
    const chip = within(items()[0] as HTMLElement).getByText('c0').closest('[data-ov-shape="static"]');
    expect(chip).not.toBeNull();
    expect(chip?.querySelector('[data-ov-glyph="box"]')).not.toBeNull();
    expect(within(items()[0] as HTMLElement).getByText('http').closest('[data-ov-shape="static"]')).toBeNull();
  });
});

// A port's row never wraps: it is the same cells in the same places on every row (the glyph, the number, the protocol, the name, what says more of it, and the end), so a row is as tall as another at any width, and a Forward is at the end whether the row has one or not.
// What says more of it is one row of chips of the kit's, which gives way to a `+N` when the cell is short, so the end keeps its place. Whether the row's height holds is the real surface's to say; the structure that holds it is here.
describe('the rows of ports', () => {
  const cells = (item: HTMLElement) => [...item.children].map((cell) => cell.getAttribute('data-cell'));

  it('are the same cells in the same order on every row, with or without a name, chips or a Forward', () => {
    const press = action();
    renderSection(
      <PortsSection
        model={model({
          ports: [{ containerPort: 8080, name: 'http' }, { containerPort: 9090 }, { containerPort: 53, protocol: 'UDP', hostPort: 5353 }],
          livenessProbe: { httpGet: { port: 'http' } },
        })}
        forward={(port) => (port === 8080 ? press : undefined)}
      />,
    );
    for (const item of items()) {
      expect(cells(item)).toEqual(['glyph', 'number', 'protocol', 'name', 'more', 'end']);
    }
  });

  it('keep a Forward in the end cell, and the chips in one row of their own that is not the end', () => {
    renderSection(<PortsSection model={model({ ports: [{ containerPort: 8080, name: 'http' }], livenessProbe: { httpGet: { port: 'http' } }, readinessProbe: { tcpSocket: { port: 8080 } } })} forward={() => action()} />);
    const [row] = items();
    const end = row!.querySelector('[data-cell="end"]');
    const more = row!.querySelector('[data-cell="more"]');
    expect(within(end as HTMLElement).getByRole('button', { name: 'Forward' })).toBeInTheDocument();
    expect(more?.querySelector('[data-ov-part="chip-row"]')).not.toBeNull();
    expect(within(more as HTMLElement).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });

  it('name the container of a port in the chips where the list is of more than one', () => {
    renderSection(<NetworkSection facts={[]} ports={[{ container: 'c0', port: model({ ports: [{ containerPort: 8080 }] })[0]! }]} />);
    const [row] = items();
    expect(row!.querySelector('[data-cell="more"]')).toHaveTextContent('c0');
  });
});
