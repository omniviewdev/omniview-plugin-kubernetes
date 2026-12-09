import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { resourcesOf, scalesOf, budgetOf } from '../../resources';

import { BudgetSection } from './BudgetSection';
import { ResourcesSection } from './ResourcesSection';
import { containerOf, renderSection, specOf } from './testing';

// What a container asks for and is held to, as one bar for each resource, and what a Pod holds, as one tall bar for each: the bars are images named by their words, and the numbers are the model's.

afterEach(cleanup);

const BURSTABLE = { qos: 'Burstable', derived: false } as const;

const bars = (resources: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
  const { spec, container } = containerOf({ resources }, rest);
  return { spec, model: resourcesOf(container), scales: scalesOf(spec) };
};

describe('the resources of a container', () => {
  it('are one bar for each, named by the resource, its two amounts, and the words of the fill and the line', () => {
    const view = bars({ requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } });
    renderSection(<ResourcesSection {...view} qos={BURSTABLE} />);
    expect(screen.getByRole('img', { name: 'CPU, 100 mCPU / 500 mCPU: Request 100 mCPU; Limit 500 mCPU' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Memory, 64 MiB / 128 MiB: Request 64 MiB; Limit 128 MiB' })).toBeInTheDocument();
  });

  it('has an open end for what is held to no limit, and a hatched fill for a request the spec does not state', () => {
    const open = bars({ requests: { cpu: '100m' } });
    const { container } = renderSection(<ResourcesSection {...open} qos={BURSTABLE} />);
    expect(container.querySelectorAll('[data-ov-end="open"]')).toHaveLength(1);
    cleanup();
    const defaulted = bars({ limits: { memory: '64Mi' } });
    const view = renderSection(<ResourcesSection {...defaulted} qos={BURSTABLE} />);
    const bar = screen.getByRole('img', { name: /^Memory/ });
    expect(bar).toHaveAccessibleName(expect.stringContaining('Request from the limit 64 MiB'));
    expect(view.container.querySelector('[data-ov-hatch="true"]')).not.toBeNull();
  });

  it('are drawn on the scale the caller gives, so that a container with less is a shorter bar', () => {
    const small = bars({ requests: { cpu: '100m' }, limits: { cpu: '100m' } });
    const { container } = renderSection(<ResourcesSection model={small.model} scales={new Map([['cpu', 0.4]])} qos={BURSTABLE} />);
    const part = container.querySelector<HTMLElement>('[data-resource="cpu"] [data-ov-part="part"]');
    expect(part?.style.getPropertyValue('--_size')).toBe('25');
  });

  it('say that a change of a resource restarts the container, where the spec says so, and not otherwise', () => {
    const { spec, container: one } = containerOf({ resources: { requests: { memory: '64Mi', cpu: '1' } }, resizePolicy: [{ resourceName: 'memory', restartPolicy: 'RestartContainer' }] });
    const { container } = renderSection(<ResourcesSection model={resourcesOf(one)} scales={scalesOf(spec)} qos={BURSTABLE} />);
    expect(container.querySelector('[data-resource="memory"] [data-ov-glyph="rotate-cw"]')).not.toBeNull();
    expect(container.querySelector('[data-resource="cpu"] [data-ov-glyph="rotate-cw"]')).toBeNull();
  });

  it('say the class of the Pod, with the tip of a class that the status does not say', () => {
    const view = bars({ requests: { cpu: '1' } });
    renderSection(<ResourcesSection {...view} qos={BURSTABLE} />);
    expect(screen.getByText('Burstable').closest('[data-ov-tip]')).toBeNull();
    cleanup();
    renderSection(<ResourcesSection {...view} qos={{ qos: 'Burstable', derived: true }} />);
    expect(screen.getByText('Burstable').closest('[data-ov-tip]')).not.toBeNull();
  });

  it('are not there for a container that asks for nothing', () => {
    const { container } = renderSection(<ResourcesSection model={[]} scales={new Map()} qos={BURSTABLE} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('the budget of a Pod', () => {
  const spec = specOf(
    [
      { resources: { requests: { cpu: '250m' }, limits: { cpu: '1' } } },
      { resources: { requests: { cpu: '250m' }, limits: { cpu: '500m' } } },
    ],
    { initContainers: [{ name: 'setup', resources: { requests: { cpu: '1' }, limits: { cpu: '1' } } }], overhead: { cpu: '100m' } },
  );

  it('is one tall bar for each resource: the request of each container with its name, the overhead, the limits, and the peak of the start', () => {
    renderSection(<BudgetSection model={budgetOf(spec)} qos={BURSTABLE} />);
    const bar = screen.getByRole('img', { name: /^CPU, / });
    expect(bar).toHaveAccessibleName(expect.stringContaining('1.1 cores / 1.5 cores'));
    for (const part of ['c0 250 mCPU', 'c1 250 mCPU', 'Overhead 100 mCPU', 'Limits 1.5 cores', 'Init peak 1 core']) {
      expect(bar).toHaveAccessibleName(expect.stringContaining(part));
    }
  });

  it('has no peak of the start where the containers ask for more than any init container', () => {
    renderSection(<BudgetSection model={budgetOf(specOf([{ resources: { requests: { cpu: '1' } } }], { initContainers: [{ name: 'setup', resources: { requests: { cpu: '10m' } } }] }))} qos={BURSTABLE} />);
    expect(screen.getByRole('img', { name: /^CPU, / })).not.toHaveAccessibleName(expect.stringContaining('Init peak'));
  });

  it('says the Pod\'s own limit where the spec has one, and is not there for a Pod that asks for nothing', () => {
    renderSection(<BudgetSection model={budgetOf(specOf([{ resources: { requests: { memory: '64Mi' } } }], { resources: { limits: { memory: '256Mi' } } }))} qos={BURSTABLE} />);
    expect(screen.getByRole('img', { name: /^Memory, / })).toHaveAccessibleName(expect.stringContaining('Pod limit 256 MiB'));
    cleanup();
    const { container } = renderSection(<BudgetSection model={budgetOf(specOf([{}]))} qos={BURSTABLE} />);
    expect(container).toBeEmptyDOMElement();
  });
});
