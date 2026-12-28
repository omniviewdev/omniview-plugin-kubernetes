import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toPodDetail } from '../../../pod/data/object';
import { labPod } from '../../testing';

import { StartupSection } from './StartupSection';
import { pass, podOf, renderSection } from './testing';

// How the Pod started, as one timeline on an axis that begins when the Pod was made: a Pod that is ready is drawn once, one that is not has a line at the moment, which is the end of its axis, and a clock of the section's own moves it.

const T0 = Date.UTC(2026, 11, 9, 3, 0, 0);
const iso = (seconds: number): string => new Date(T0 + seconds * 1_000).toISOString();
const condition = (type: string, at: number, status = 'True') => ({ type, status, lastTransitionTime: iso(at) });

beforeEach(() => {
  vi.useFakeTimers({ now: T0 + 72_000 });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const startup = () => within(screen.getByRole('group', { name: 'Startup' }));
const nameOf = (element: Element) => element.getAttribute('aria-label') ?? '';

const LIVE = podOf(
  { containers: [{ name: 'a' }, { name: 'b' }] },
  { phase: 'Running', conditions: [condition('PodScheduled', 2), condition('Initialized', 3), condition('Ready', 4, 'False')], containerStatuses: [{ name: 'a', state: { running: { startedAt: iso(5) } } }, { name: 'b', state: { waiting: { reason: 'ContainerCreating' } } }] },
  { creationTimestamp: iso(0) },
);

describe('the startup of a Pod that is ready', () => {
  const draw = () => renderSection(<StartupSection pod={toPodDetail(labPod('showcase'))} />);

  it('is a row for the Pod and one for each container that starts with it, each an image named by what it draws', () => {
    draw();
    expect(startup().getAllByRole('img').map(nameOf)).toEqual([
      'Pod: Starting; PodScheduled 4 s; Initialized 9 s; Ready 11 s; 11 s',
      'migrate: Completed, exit 0; 3 s',
      'proxy: Running from 8 s',
      'api: Running from 9 s',
      'worker: Running from 9 s',
    ]);
  });

  it('has the axis in seconds, said once after the last tick, and no line at the moment and no clock: nothing is waited for', () => {
    const { container } = draw();
    const ticks = [...container.querySelectorAll('[data-ov-part="tick"]')].map((tick) => tick.textContent ?? '');
    expect(ticks.slice(0, -1).every((tick) => /^\d+$/.test(tick))).toBe(true);
    expect(ticks.at(-1)).toMatch(/^\d+ s$/);
    expect(screen.queryByRole('img', { name: /^Now/ })).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the startup of a Pod that is not ready', () => {
  const position = () => (startup().getByRole('img', { name: /^Now/ }) as HTMLElement).style.getPropertyValue('--_at');

  it('is a line at the moment, at the end of the axis, named for how long the Pod has been made, and it moves with the clock', () => {
    renderSection(<StartupSection pod={LIVE} />);
    expect(startup().getByRole('img', { name: 'Now 1 min 12 s' })).toBeInTheDocument();
    expect(position()).toBe('100');

    pass(1);
    expect(startup().getByRole('img', { name: 'Now 1 min 13 s' })).toBeInTheDocument();
    expect(position()).toBe('100');
    expect(startup().getByRole('img', { name: /^Pod: Not ready/ })).toHaveAccessibleName(expect.stringContaining('1 min 13 s'));
  });

  it('has a container that waits as stripes and one that runs as a bar, and no moment for the readiness that has not been', () => {
    renderSection(<StartupSection pod={LIVE} />);
    const [pod, running, waiting] = startup().getAllByRole('img');
    expect(nameOf(pod as Element)).toBe('Pod: Not ready; PodScheduled 2 s; Initialized 3 s; 1 min 12 s');
    expect(nameOf(running as Element)).toBe('a: Running from 5 s');
    expect(nameOf(waiting as Element)).toBe('b: Waiting, ContainerCreating');
  });

  it('keeps one timer, and no timer once the section is gone', () => {
    const view = renderSection(<StartupSection pod={LIVE} />);
    expect(vi.getTimerCount()).toBe(1);
    pass(3);
    expect(vi.getTimerCount()).toBe(1);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a Pod that says no time it was made', () => {
  it('has no section, and no clock', () => {
    const { container } = renderSection(<StartupSection pod={podOf({ containers: [{ name: 'a' }] }, { phase: 'Running' })} />);
    expect(container).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
  });
});
