import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answerObjects, choose, layOutTables, podOf, podSubject, renderTab, section, templateSubject } from './testing';

// What shares a row of the panel is said by the grid, in runs: the sections that stand next to one another are in one run, and a run is as many columns as the panel holds. The pairs the pages want (the resources and the ports of a container; the network and the
// configuration of a Pod or a template) are in one run, so that a panel with the room does not stack them in one column with the right side empty.
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

beforeEach(() => {
  answerObjects();
});

afterEach(cleanup);

const runOf = (title: string): Element | null => section(title).closest('[data-ov-part="run"]');

describe('the rows of the container pane', () => {
  it('has the resources and how it runs in one cell that shares a run with the ports, and the lifecycle in a row of its own', () => {
    renderTab(podSubject('showcase'));
    choose(/: api, /);
    const run = runOf('Ports');
    expect(run?.children).toHaveLength(2);
    // One over the other in the first cell: the bars keep the width their values need.
    expect(run?.firstElementChild?.contains(section('Resources'))).toBe(true);
    expect(run?.firstElementChild?.contains(section('Runtime'))).toBe(true);
    expect(run?.firstElementChild?.querySelector('[data-ov-part="run"]')).toBeNull();
    expect(runOf('Lifecycle')).toBeNull();
  });

  it('has the ports alone in their run where the container says nothing of its resources and of how it runs: no empty cell stands beside them', () => {
    renderTab(podOf({ containers: [{ name: 'a', image: 'x', ports: [{ containerPort: 80 }] }] }));
    expect(runOf('Ports')?.children).toHaveLength(1);
  });
});

describe('the rows of the Pod entry and of the template', () => {
  it('has the network of a Pod in a row of its own, and the configuration in the first run', () => {
    renderTab(podOf({ containers: [{ name: 'a', image: 'x', ports: [{ containerPort: 80 }], envFrom: [{ configMapRef: { name: 'app-config' } }] }] }));
    choose(/^Pod/);
    expect(section('Network')).not.toBeNull();
    expect(runOf('Network')).toBeNull();
    expect(runOf('Configuration')).not.toBeNull();
  });

  it('has the same rows for a template, with the configuration beside the resources', () => {
    renderTab(templateSubject());
    choose(/^Template/);
    expect(runOf('Network')).toBeNull();
    expect(runOf('Configuration')).not.toBeNull();
    expect(runOf('Configuration')).toBe(runOf('Resources'));
;
  });
});
