import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { resourcesOf, scalesOf, budgetOf } from '../../resources';

import { BudgetSection } from './BudgetSection';
import { ResourcesSection } from './ResourcesSection';
import styles from './sections.module.css';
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

describe('the parts of the budget of a Pod', () => {
  const three = specOf([
    { resources: { requests: { cpu: '250m', memory: '64Mi' } } },
    { resources: { requests: { cpu: '250m', memory: '128Mi' } } },
    { resources: { requests: { memory: '64Mi' } } },
  ]);
  const hues = (root: Element, name: string) => [...root.querySelectorAll(`[data-ov-part="part"][data-ov-tip^="${name} "]`)].map((part) => part.getAttribute('data-ov-tone'));

  it('are each of a hue of their own, the same in every bar of the Pod: a part too narrow for its name is still told from its neighbours', () => {
    const { container } = renderSection(<BudgetSection model={budgetOf(three)} qos={BURSTABLE} />);
    const [first, second, third] = ['c0', 'c1', 'c2'].map((name) => hues(container, name));
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(third).toHaveLength(1);
    expect(new Set(first).size).toBe(1);
    expect(new Set(second).size).toBe(1);
    expect(new Set([first[0], second[0], third[0]]).size).toBe(3);
  });

  it('are of the hues of data, and never of one that says a state: not red, not amber, and not gray, which is the track\'s', () => {
    const many = specOf(Array.from({ length: 9 }, () => ({ resources: { requests: { cpu: '10m' } } })));
    const { container } = renderSection(<BudgetSection model={budgetOf(many)} qos={BURSTABLE} />);
    const tones = [...container.querySelectorAll('[data-ov-part="part"]')].map((part) => part.getAttribute('data-ov-tone'));
    expect(tones).toHaveLength(9);
    for (const tone of tones) {
      expect(['blue', 'purple', 'cyan', 'green']).toContain(tone);
    }
  });

  it('have an open end for a bar the Pod is held to no limit for, and a closed one where it is: a bar that reads as full is not one that has no limit', () => {
    const { container } = renderSection(<BudgetSection model={budgetOf(specOf([{ resources: { requests: { cpu: '250m', memory: '64Mi' }, limits: { memory: '128Mi' } } }]))} qos={BURSTABLE} />);
    const end = (label: string) => container.querySelector(`[role="img"][aria-label^="${label}, "]`)?.getAttribute('data-ov-end');
    expect(end('CPU')).toBe('open');
    expect(end('Memory')).toBe('closed');
  });

  it('have a closed end where the Pod states its own limit, which is a bound', () => {
    const { container } = renderSection(<BudgetSection model={budgetOf(specOf([{ resources: { requests: { memory: '64Mi' } } }], { resources: { limits: { memory: '256Mi' } } }))} qos={BURSTABLE} />);
    expect(container.querySelector('[role="img"][aria-label^="Memory, "]')).toHaveAttribute('data-ov-end', 'closed');
  });
});

describe('the bars of the resources of a container', () => {
  it('are all of one track length, whatever they say and whichever container they are of: one column for the value, and a place for the mark of a restart in every row', () => {
    for (const resources of [{ requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } }, { requests: { cpu: '1' } }]) {
      const view = bars(resources);
      const { container } = renderSection(<ResourcesSection {...view} qos={BURSTABLE} />);
      const rows = [...container.querySelectorAll('[data-resource]')];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.children).toHaveLength(3);
        expect(row.querySelector('[data-ov-part="value"]')).toHaveAttribute('data-ov-width', '18');
      }

      cleanup();
    }
  });

  it('say that a change of a resource restarts the container as an image that has a name, which a screen reader reads where the glyph is not', () => {
    const { spec, container: one } = containerOf({ resources: { requests: { memory: '64Mi', cpu: '1' } }, resizePolicy: [{ resourceName: 'memory', restartPolicy: 'RestartContainer' }] });
    renderSection(<ResourcesSection model={resourcesOf(one)} scales={scalesOf(spec)} qos={BURSTABLE} />);
    expect(screen.getAllByRole('img', { name: 'Restarts the container' })).toHaveLength(1);
  });
});

/** The rules of the plugin's stylesheet for these sections: each a selector, written for the elements of this page (the class names of a CSS module are hashed), and what it declares. */
const rulesOf = (): ReadonlyArray<{ readonly selector: string; readonly declarations: string }> => {
  const css = readFileSync(path.join(import.meta.dirname, 'sections.module.css'), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector = '', declarations = '']) => ({
    selector: selector.trim().replaceAll(/\.([A-Za-z][\w-]*)/gu, (_whole, name: string) => `.${styles[name] ?? name}`),
    declarations,
  }));
};

describe('the word of a part of the budget that is drawn as stripes', () => {
  // A request that the spec does not state is the limit, and is drawn as stripes of the hue of its container; the name of the container is printed inside the part, and the stripes run through it. The kit's meter has no part for what is behind the word, so the
  // plugin's stylesheet (the one layer a plugin may style in) puts the word on a plate of the track's colour, by the attributes the kit gives its parts. This holds the stylesheet to the kit's markup: a part that is renamed there is a plate that no longer lands.
  const spec = specOf([{ resources: { limits: { cpu: '1' } } }, { resources: { requests: { cpu: '250m' }, limits: { cpu: '1' } } }]);
  const plates = () => rulesOf().filter(({ declarations }) => /background(?:-color)?:\s*var\(--ov-progress-track\)/u.test(declarations));

  it('stands on a plate of the colour of the track, and the word of a part that is not stripes does not', () => {
    const { container } = renderSection(<BudgetSection model={budgetOf(spec)} qos={BURSTABLE} />);
    const striped = container.querySelector('[data-ov-part="part"][data-ov-hatch="true"] [data-ov-part="text"]');
    const plain = container.querySelector('[data-ov-part="part"]:not([data-ov-hatch]) [data-ov-part="text"]');
    expect(striped).toHaveTextContent('c0');
    expect(plain).toHaveTextContent('c1');
    expect(plates().some(({ selector }) => striped?.matches(selector) === true)).toBe(true);
    expect(plates().some(({ selector }) => plain?.matches(selector) === true)).toBe(false);
  });

  it('keeps a margin round it, so that the stripes show beside the plate', () => {
    const { container } = renderSection(<BudgetSection model={budgetOf(spec)} qos={BURSTABLE} />);
    const striped = container.querySelector('[data-ov-part="part"][data-ov-hatch="true"] [data-ov-part="text"]');
    const [plate] = plates().filter(({ selector }) => striped?.matches(selector) === true);
    expect(plate?.declarations).toMatch(/margin-inline:/u);
  });
});
