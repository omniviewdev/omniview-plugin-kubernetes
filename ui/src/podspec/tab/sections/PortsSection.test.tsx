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
