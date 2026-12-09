import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { lifecycleOf } from '../../probes';

import { LifecycleSection } from './LifecycleSection';
import { containerOf, renderSection } from './testing';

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

  it('names each timeline with a word of its own where it begins, so that three axes are not read as one chart', () => {
    const { container } = renderSection(<LifecycleSection model={model(FULL)} />);
    expect(screen.getAllByText(/^(Start|Run|Stop)$/).map((word) => word.textContent)).toEqual(['Start', 'Run', 'Stop']);
    for (const phase of ['start', 'run', 'stop']) {
      const group = container.querySelector(`[data-phase="${phase}"]`);
      expect(group?.querySelector('[role="group"]')).not.toBeNull();
      expect(group?.querySelectorAll('[data-phase-name]')).toHaveLength(1);
    }
  });
});
