import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { lifecycleOf } from '../../probes';

import { LifecycleSection } from './LifecycleSection';
import { containerOf, pass, renderSection } from './testing';

// How a container starts, runs and stops, as a timeline for each that has rows: each is a group named for it whose rows are images named by everything they draw.

afterEach(cleanup);

const model = (container: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
  const { spec, container: one } = containerOf(container, rest);
  return lifecycleOf(one, spec);
};

const nameOf = (element: Element) => element.getAttribute('aria-label') ?? '';

describe('the lifecycle of a container', () => {
  const FULL = {
    startupProbe: { httpGet: { port: 8080, path: '/started' }, failureThreshold: 30, periodSeconds: 2 },
    livenessProbe: { httpGet: { port: 8080, path: '/healthz' } },
    readinessProbe: { tcpSocket: { port: 8080 } },
    lifecycle: { postStart: { exec: { command: ['warmup.sh'] } }, preStop: { sleep: { seconds: 5 } } },
  };

  it('is a timeline for how it starts, one for how it runs and one for how it stops, each with its rows', () => {
    renderSection(<LifecycleSection model={model(FULL)} />);
    const rowsOf = (name: string) => within(screen.getByRole('group', { name })).getAllByRole('img').map(nameOf);
    expect(screen.getAllByRole('group').map(nameOf)).toEqual(['Start', 'Run', 'Stop']);
    expect(rowsOf('Start')).toEqual([expect.stringMatching(/^postStart, exec warmup\.sh/), expect.stringMatching(/^Startup, GET :8080 \/started/)]);
    expect(rowsOf('Run')).toEqual([expect.stringMatching(/^Liveness, GET :8080 \/healthz/), expect.stringMatching(/^Readiness, TCP :8080/)]);
    expect(rowsOf('Stop')).toEqual([expect.stringMatching(/^preStop, sleep 5 s/), expect.stringMatching(/^Grace: Grace period 30 s; Stop signal; SIGKILL/)]);
  });

  it('says what a probe does when it fails, and how long that takes', () => {
    renderSection(<LifecycleSection model={model(FULL)} />);
    const startup = within(screen.getByRole('group', { name: 'Start' })).getAllByRole('img')[1];
    expect(startup).toHaveAccessibleName(expect.stringContaining('Fails after 30 checks, 1 min'));
    expect(startup).toHaveAccessibleName(expect.stringContaining('Container killed'));
  });

  it('is only the timelines the container has rows for', () => {
    renderSection(<LifecycleSection model={model({ readinessProbe: { httpGet: { port: 80 } } })} />);
    expect(screen.getAllByRole('group').map(nameOf)).toEqual(['Run']);
  });

  it('is not there for a container with no probe, no hook and the default grace', () => {
    const { container } = renderSection(<LifecycleSection model={model({})} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('has the axis of each timeline in seconds, said once after the last tick', () => {
    renderSection(<LifecycleSection model={model({ readinessProbe: { httpGet: { port: 80 } } })} />);
    const ticks = [...screen.getByRole('group', { name: 'Run' }).querySelectorAll('[data-ov-part="tick"]')].map((tick) => tick.textContent ?? '');
    expect(ticks.slice(0, -1).every((tick) => /^\d+$/.test(tick))).toBe(true);
    expect(ticks.at(-1)).toMatch(/^\d+ s$/);
  });

  it('names each timeline with a word of its own where its axis begins, which the kit draws in the timeline, so that three axes are not read as one chart', () => {
    const { container } = renderSection(<LifecycleSection model={model(FULL)} />);
    const captions = [...container.querySelectorAll('[data-ov-part="caption"]')];
    expect(captions.map((caption) => caption.textContent)).toEqual(['Start', 'Run', 'Stop']);
    // Each caption is in its own timeline, and is not read: the timeline is named already.
    expect(captions.map((caption) => caption.closest('[role="group"]'))).toEqual(screen.getAllByRole('group'));
    expect(captions.every((caption) => caption.getAttribute('aria-hidden') === 'true')).toBe(true);
    // And it is drawn once: the section adds no word of its own beside it.
    expect(screen.getAllByText(/^(Start|Run|Stop)$/)).toHaveLength(3);
  });
});

describe('the moment on the timeline of a container that has not started', () => {
  const BEGAN = Date.UTC(2026, 11, 9, 3, 0, 0);
  // A startup probe of 60 s in all (30 checks, two seconds apart): the axis of Start is 0 to 60.
  const STARTING = { startupProbe: { httpGet: { port: 8080 }, periodSeconds: 2, failureThreshold: 30 }, livenessProbe: { httpGet: { port: 8080 } } };

  beforeEach(() => {
    vi.useFakeTimers({ now: BEGAN + 12_000 });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    // A document that was said to be hidden is the real one again.
    Reflect.deleteProperty(document, 'visibilityState');
  });

  const start = () => within(screen.getByRole('group', { name: 'Start' }));
  const position = () => (start().getByRole('img', { name: /^Now/ }) as HTMLElement).style.getPropertyValue('--_at');

  const hide = (hidden: boolean) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };

  it('is a line at the seconds since the run began, on Start alone, and it moves each second', () => {
    renderSection(<LifecycleSection model={model(STARTING)} waitingSince={BEGAN} />);
    expect(start().getByRole('img', { name: 'Now 12 s' })).toBeInTheDocument();
    expect(position()).toBe('20');
    expect(within(screen.getByRole('group', { name: 'Run' })).queryByRole('img', { name: /^Now/ })).not.toBeInTheDocument();

    pass(1);
    expect(start().getByRole('img', { name: 'Now 13 s' })).toBeInTheDocument();
    expect(position()).toBe('21.667');

    pass(48);
    expect(start().getByRole('img', { name: 'Now 1 min 1 s' })).toBeInTheDocument();
    expect(position()).toBe('100');
  });

  it('is not there once the container has started, and nothing waits for a clock', () => {
    renderSection(<LifecycleSection model={model(STARTING)} />);
    expect(screen.queryByRole('img', { name: /^Now/ })).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has no clock for a container that has no timeline of Start to draw it on', () => {
    renderSection(<LifecycleSection model={model({ livenessProbe: { httpGet: { port: 8080 } } })} waitingSince={BEGAN} />);
    expect(screen.queryByRole('img', { name: /^Now/ })).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps one timer, and no timer once the section is gone', () => {
    const view = renderSection(<LifecycleSection model={model(STARTING)} waitingSince={BEGAN} />);
    expect(vi.getTimerCount()).toBe(1);
    pass(5);
    expect(vi.getTimerCount()).toBe(1);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits while the window is hidden, and counts from the time it is when the window is shown again', () => {
    renderSection(<LifecycleSection model={model(STARTING)} waitingSince={BEGAN} />);
    hide(true);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(vi.getTimerCount()).toBe(0);

    hide(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(start().getByRole('img', { name: 'Now 1 min 12 s' })).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);
  });
});
