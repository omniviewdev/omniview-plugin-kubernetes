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
  it('has the resources and the ports in one run, and the lifecycle in a row of its own', () => {
    renderTab(podSubject('showcase'));
    choose(/: api, /);
    expect(runOf('Resources')).not.toBeNull();
    expect(runOf('Resources')).toBe(runOf('Ports'));
    expect(runOf('Lifecycle')).toBeNull();
  });
});

describe('the rows of the Pod entry and of the template', () => {
  it('has the network and the configuration of a Pod in one run', () => {
    renderTab(podOf({ containers: [{ name: 'a', image: 'x', ports: [{ containerPort: 80 }], envFrom: [{ configMapRef: { name: 'app-config' } }] }] }));
    choose(/^Pod/);
    expect(runOf('Network')).not.toBeNull();
    expect(runOf('Network')).toBe(runOf('Configuration'));
  });

  it('has the network and the configuration of a template in one run, apart from the resources', () => {
    renderTab(templateSubject());
    choose(/^Template/);
    expect(runOf('Network')).not.toBeNull();
    expect(runOf('Network')).toBe(runOf('Configuration'));
    expect(runOf('Network')).not.toBe(runOf('Resources'));
  });
});
