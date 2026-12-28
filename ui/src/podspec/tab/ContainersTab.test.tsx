import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useReferencedObjects } from '../useReferencedObjects';

import { answerObjects, choose, layOutTables, noProse, podOf, podSubject, renderTab, sectionTitles, templateOf, templateSubject } from './testing';

// The tab as a person meets it: a list of the Pod and its containers beside the one panel that the list switches. What is under test is what is drawn for each entry and for each kind of subject (a Pod, and the template of a workload, which has
// no state and no actions), where the tab opens, what it keeps of the choice, and that no sentence stands on any entry of it. What each section says is the section's own test.
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

beforeEach(() => {
  answerObjects();
});

afterEach(cleanup);

const tabs = () => screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'));
const selected = () => screen.getByRole('tab', { selected: true }).getAttribute('aria-label');

describe('the list of a Pod', () => {
  it('is the Pod, the init containers as steps, the containers and the debug containers, each with the state it is in', () => {
    renderTab(podSubject('showcase'));
    expect(screen.getByRole('tablist', { name: 'Container list' })).toHaveAttribute('aria-orientation', 'vertical');
    expect(tabs()).toEqual([
      'Pod, Running',
      'Init containers: Step 1: migrate, Completed',
      'Init containers: Step 2: proxy, Running, Sidecar',
      'Containers: api, Running',
      'Containers: worker, Running',
      'Debug containers: debugger, → api, Running',
    ]);
  });

  it('opens on the first container when none is failing', () => {
    renderTab(podSubject('showcase'));
    expect(selected()).toBe('Containers: api, Running');
  });

  it.each([
    ['crashloop', 'Containers: boom, Error'],
    ['oomkilled', 'Containers: hog, CrashLoopBackOff'],
    ['imagepull', 'Containers: app, ImagePullBackOff'],
  ] as const)('opens on the container that is failing in the Pod %s', (name, tab) => {
    renderTab(podSubject(name));
    expect(selected()).toBe(tab);
  });

  it('draws a Pod that waits to start with the clock and a Pod that is being made with the loader', () => {
    renderTab(podOf({ containers: [{ name: 'a' }] }, { phase: 'Pending' }));
    expect(screen.getByRole('tab', { name: 'Pod, Pending' }).querySelector('[data-ov-glyph="clock"]')).not.toBeNull();
    cleanup();
    renderTab(podOf({ containers: [{ name: 'a' }] }, { phase: 'Pending', containerStatuses: [{ name: 'a', state: { waiting: { reason: 'ContainerCreating' } } }] }));
    expect(screen.getByRole('tab', { name: 'Pod, ContainerCreating' }).querySelector('[data-ov-glyph="loader-circle"]')).not.toBeNull();
  });
});

describe('the list of a template', () => {
  it('is the template, the init containers, the containers, and no state anywhere: a template runs nothing', () => {
    renderTab(templateSubject());
    expect(tabs()).toEqual([
      'Template',
      'Init containers: Step 1: migrate',
      'Init containers: Step 2: proxy, Sidecar',
      'Containers: api',
      'Containers: worker',
    ]);
    expect(selected()).toBe('Containers: api');
  });

  it('is the template alone for a template with no container, and the panel says nothing', () => {
    renderTab(templateOf({}));
    expect(tabs()).toEqual(['Template']);
    expect(sectionTitles()).toEqual([]);
  });
});

describe('the panel', () => {
  it('is the one panel of the list, named by the entry that is chosen, and shows the container that is chosen', () => {
    renderTab(podSubject('showcase'));
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { selected: true }).id);
    expect(screen.getByRole('heading', { level: 2, name: 'api' })).toBeInTheDocument();
    choose(/worker/);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { name: /worker/ }).id);
    expect(screen.getByRole('heading', { level: 2, name: 'worker' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: 'api' })).not.toBeInTheDocument();
  });

  it('shows what is said of the Pod as a whole for the Pod\'s own entry, and of the template for a template\'s', () => {
    renderTab(podSubject('showcase'));
    choose(/^Pod/);
    expect(sectionTitles()).toContain('Placement');
    expect(screen.queryByRole('heading', { level: 2, name: 'api' })).not.toBeInTheDocument();
    cleanup();
    renderTab(templateSubject());
    choose(/^Template/);
    expect(sectionTitles()).toEqual(expect.arrayContaining(['Placement', 'Labels', 'Annotations']));
  });
});

describe('the choice', () => {
  it('stays when the object is read again: a record that was updated is a new subject for the same page, and the entry that was chosen is still the one shown', () => {
    const view = renderTab(podSubject('showcase'));
    choose(/worker/);
    view.update({ subject: podSubject('showcase') });
    expect(selected()).toBe('Containers: worker, Running');
  });

  it('stays when the tab is left and comes back: the content of a tab the page does not show is not mounted, and the choice is the plugin\'s', () => {
    const first = renderTab(podSubject('showcase'));
    choose(/migrate/);
    first.unmount();
    renderTab(podSubject('showcase'), { page: first.props.page });
    expect(selected()).toBe('Init containers: Step 1: migrate, Completed');
  });

  it('is another for another object: the entry one Pod was on is not the entry another opens on', () => {
    renderTab(podSubject('showcase'));
    choose(/worker/);
    cleanup();
    renderTab(podSubject('showcase'));
    expect(selected()).toBe('Containers: api, Running');
  });

  it('gives way to the entry the tab opens on when the container that was chosen is gone', () => {
    const view = renderTab(podOf({ containers: [{ name: 'app' }, { name: 'gone' }] }, { phase: 'Running' }));
    choose(/gone/);
    view.update({ subject: podOf({ containers: [{ name: 'app' }] }, { phase: 'Running' }) });
    expect(selected()).toMatch(/^Containers: app/);
  });
});

describe('the entry the tab opens on', () => {
  // A container that crash-loops is `running` between two crashes; the entry the tab opened on is the person's place, and a change of state is not a reason to take it away.
  const RUNNING = { ready: true, state: { running: { startedAt: '2026-12-08T10:00:00Z' } } };
  const FAILING = { ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } } };
  const pair = (boom: Record<string, unknown>) =>
    podOf({ containers: [{ name: 'ok', env: [{ name: 'A', value: '1' }] }, { name: 'boom', env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] }] }, { phase: 'Running', containerStatuses: [{ name: 'ok', ...RUNNING }, { name: 'boom', ...boom }] });

  it('is kept when the container that is failing runs between two crashes: the pane does not go back to the first container, and what was typed in it is still there', () => {
    const view = renderTab(pair(FAILING));
    expect(selected()).toBe('Containers: boom, CrashLoopBackOff');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'B' } });
    view.update({ subject: pair(RUNNING) });
    expect(selected()).toBe('Containers: boom, Running');
    expect(screen.getByRole('searchbox')).toHaveValue('B');
    view.update({ subject: pair(FAILING) });
    expect(selected()).toBe('Containers: boom, CrashLoopBackOff');
  });

  it('is kept when a container starts to fail while the first one is read: the pane is not taken from the person', () => {
    const view = renderTab(pair(RUNNING));
    expect(selected()).toBe('Containers: ok, Running');
    view.update({ subject: pair(FAILING) });
    expect(selected()).toBe('Containers: ok, Running');
  });

  it('is another entry for another page, which opens on its own first failing container', () => {
    renderTab(pair(FAILING));
    cleanup();
    renderTab(pair(RUNNING));
    expect(selected()).toBe('Containers: ok, Running');
  });
});

describe('the objects the containers name', () => {
  it('are read in the Pod\'s namespace, in the connection of the page, by the names the containers of the template give', () => {
    renderTab(templateSubject());
    const [options] = vi.mocked(useReferencedObjects).mock.calls.at(-1) ?? [];
    expect(options).toMatchObject({ pluginID: 'kubernetes', connectionID: 'kind-a', namespace: 'cv1' });
    expect(options?.names.configMaps).toEqual(expect.arrayContaining(['app-config', 'flags']));
    expect(options?.names.secrets).toContain('app-db');
  });
});

describe('no sentence', () => {
  it.each([
    ['a Pod', () => podSubject('showcase')],
    ['a Pod that fails', () => podSubject('crashloop')],
    ['a Pod that waits', () => podSubject('config-missing')],
    ['the template of a workload', () => templateSubject()],
  ] as const)('stands on any entry of the list of %s, whatever it is in', (_what, subject) => {
    const { container } = renderTab(subject());
    for (const tab of screen.getAllByRole('tab')) {
      choose(tab.getAttribute('aria-label') ?? '');
      noProse(container);
    }
  });
});
