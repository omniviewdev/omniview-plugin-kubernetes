import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { startupClock, startupOf } from './startup';
import { labPod } from './testing';

// How a Pod started, as rows of one timeline on an axis that begins when the Pod was made: a bar for what each init container did, one for each container that runs (open, for it goes on), the moments the platform says it scheduled, initialized and readied the Pod, and,
// while the Pod is not ready, the moment itself, which the end of the axis is. Pure: the instant is given, never read.

const T0 = Date.UTC(2026, 11, 9, 3, 0, 0);
const iso = (seconds: number): string => new Date(T0 + seconds * 1_000).toISOString();
const condition = (type: string, at: number, status = 'True') => ({ type, status, lastTransitionTime: iso(at) });

const podOf = (spec: Record<string, unknown>, status: Record<string, unknown>, metadata: Record<string, unknown> = { creationTimestamp: iso(0) }) => toPodDetail({ metadata: { name: 'probe', namespace: 'cv1', ...metadata }, spec, status });
const NOW = (seconds: number): number => T0 + seconds * 1_000;

const READY = podOf(
  { initContainers: [{ name: 'setup' }], containers: [{ name: 'a' }], ephemeralContainers: [{ name: 'debug' }] },
  {
    phase: 'Running',
    conditions: [condition('PodScheduled', 2), condition('Initialized', 9), condition('Ready', 12)],
    initContainerStatuses: [{ name: 'setup', state: { terminated: { exitCode: 0, reason: 'Completed', startedAt: iso(3), finishedAt: iso(8) } } }],
    containerStatuses: [{ name: 'a', state: { running: { startedAt: iso(9) } } }],
    ephemeralContainerStatuses: [{ name: 'debug', state: { running: { startedAt: iso(40) } } }],
  },
);

describe('how a Pod that is ready started', () => {
  const model = startupOf(READY, NOW(600));

  it('has an axis from the moment the Pod was made to the moment it was ready, in seconds, and no line at the moment, for it is over', () => {
    expect(model).toMatchObject({ unit: 's', domain: [0, 12] });
    expect(model?.now).toBeUndefined();
    expect(startupClock(READY)).toBeUndefined();
  });

  it('is a row for the Pod and one for each init container and each container, in the order they start, and none for a debug container, which is made later', () => {
    expect(model?.rows.map((row) => row.id)).toEqual(['pod', 'init:setup', 'regular:a']);
  });

  it('says the Pod as a window from its making to its readiness that ends in the glyph of ready, with the moments the platform says it was scheduled, initialized and ready, and the time it took', () => {
    expect(model?.rows[0]).toMatchObject({
      label: 'Pod',
      value: '12 s',
      spans: [{ from: 0, to: 12, shape: 'bracket', tone: 'success', label: 'Starting' }],
      marks: [
        { at: 2, label: 'PodScheduled 2 s', icon: 'calendar-clock' },
        { at: 9, label: 'Initialized 9 s', icon: 'check' },
        { at: 12, label: 'Ready 12 s', icon: 'circle-check', tone: 'success' },
      ],
    });
  });

  it('draws an init container from its start to its end, with the time it took, and a container that runs from its start to the end of the axis, open', () => {
    const [, setup, container] = model?.rows ?? [];
    expect(setup).toMatchObject({ label: 'setup', value: '5 s', spans: [{ from: 3, to: 8, label: 'Completed, exit 0' }] });
    expect(setup?.spans?.[0]?.tone).toBeUndefined();
    expect(container).toMatchObject({ label: 'a', spans: [{ from: 9, to: 12, open: true, label: 'Running from 9 s' }] });
    expect(container?.value).toBeUndefined();
  });
});

describe('how the Pod of the lab started', () => {
  it('is the lab\'s own times: scheduled at 4 s, the init container for 3 s, the sidecar from 8 s, the containers from 9 s, ready at 11 s', () => {
    const model = startupOf(toPodDetail(labPod('showcase')), NOW(600));
    expect(model?.domain).toEqual([0, 11]);
    expect(model?.rows.map((row) => row.id)).toEqual(['pod', 'init:migrate', 'init:proxy', 'regular:api', 'regular:worker']);
    expect(model?.rows.map((row) => row.spans?.[0]?.from)).toEqual([0, 4, 8, 9, 9]);
  });
});

describe('an init container that fails', () => {
  it('is a bar in the tone of an error, which says the exit it ended with', () => {
    const pod = podOf(
      { initContainers: [{ name: 'setup' }], containers: [{ name: 'a' }] },
      {
        phase: 'Pending',
        conditions: [condition('PodScheduled', 1)],
        initContainerStatuses: [{ name: 'setup', state: { terminated: { exitCode: 1, reason: 'Error', startedAt: iso(2), finishedAt: iso(5) } } }],
        containerStatuses: [{ name: 'a', state: { waiting: { reason: 'PodInitializing' } } }],
      },
    );
    expect(startupOf(pod, NOW(30))?.rows[1]).toMatchObject({ spans: [{ from: 2, to: 5, tone: 'error', label: 'Error, exit 1' }], value: '3 s' });
  });
});

describe('a container that crash-loops', () => {
  // The shape of the lab's `crashloop` Pod: `boom` is in the back-off between two runs (`CrashLoopBackOff`), and the run that ended is its `lastState`. At 1,200 s the run that ended was the one from 600 s to 660 s.
  const looping = (lastState: Record<string, unknown> | undefined) =>
    podOf(
      { containers: [{ name: 'ok' }, { name: 'boom' }] },
      {
        phase: 'Running',
        conditions: [condition('PodScheduled', 2), condition('Initialized', 3), condition('Ready', 4, 'False')],
        containerStatuses: [
          { name: 'ok', state: { running: { startedAt: iso(5) } } },
          { name: 'boom', restartCount: 140, state: { waiting: { reason: 'CrashLoopBackOff' } }, ...(lastState === undefined ? {} : { lastState }) },
        ],
      },
    );
  const RAN = { terminated: { exitCode: 3, reason: 'Error', startedAt: iso(600), finishedAt: iso(660) } };

  it('draws the run that ended, in the tone of an error with its exit, and waits from where that run ended and not from the stage before it, which a crash loop left long ago', () => {
    const model = startupOf(looping(RAN), NOW(1_200));
    expect(model?.unit).toBe('min');
    expect(model?.rows[2]?.spans).toMatchObject([
      { from: 10, to: 11, tone: 'error', label: 'Error, exit 3' },
      { from: 11, to: 20, shape: 'hatch', label: 'Waiting, CrashLoopBackOff' },
    ]);
    expect(model?.rows[2]?.spans).toHaveLength(2);
  });

  it('says how long the run that ended took, as a container that ended says it', () => {
    expect(startupOf(looping(RAN), NOW(1_200))?.rows[2]?.value).toBe('1 min');
  });

  it('draws no run for one that never started (the zero time is no start, as a StartError leaves it), and still waits from where it ended', () => {
    const never = { terminated: { exitCode: 128, reason: 'StartError', startedAt: '0001-01-01T00:00:00Z', finishedAt: iso(660) } };
    const row = startupOf(looping(never), NOW(1_200))?.rows[2];
    expect(row?.spans).toMatchObject([{ from: 11, to: 20, shape: 'hatch', label: 'Waiting, CrashLoopBackOff' }]);
    expect(row?.spans).toHaveLength(1);
    expect(row?.value).toBeUndefined();
  });

  it('waits from the stage before it when nothing of it ended', () => {
    expect(startupOf(looping(undefined), NOW(1_200))?.rows[2]?.spans).toMatchObject([{ from: 3 / 60, to: 20, shape: 'hatch' }]);
  });

  it('has an axis that reaches the end of the run when the moment is before it, so that nothing is drawn past the end, and no stripes where nothing waits', () => {
    const model = startupOf(looping(RAN), NOW(630));
    expect(model?.domain).toEqual([0, 11]);
    expect(model?.rows[2]?.spans).toMatchObject([{ from: 10, to: 11 }]);
    expect(model?.rows[2]?.spans).toHaveLength(1);
  });

  it('is the same for an init container in its back-off: its run, then its wait, and the container behind it waits from the stage as it did', () => {
    const pod = podOf(
      { initContainers: [{ name: 'setup' }], containers: [{ name: 'c' }] },
      {
        phase: 'Pending',
        conditions: [condition('PodScheduled', 2)],
        initContainerStatuses: [{ name: 'setup', restartCount: 9, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: RAN }],
        containerStatuses: [{ name: 'c', state: { waiting: { reason: 'PodInitializing' } } }],
      },
    );
    const [, setup, container] = startupOf(pod, NOW(1_200))?.rows ?? [];
    expect(setup?.spans).toMatchObject([{ from: 10, to: 11, tone: 'error', label: 'Error, exit 3' }, { from: 11, to: 20, shape: 'hatch', label: 'Waiting, CrashLoopBackOff' }]);
    expect(container?.spans).toMatchObject([{ from: 2 / 60, to: 20, shape: 'hatch', label: 'Waiting, PodInitializing' }]);
  });
});

describe('a Pod that is not ready', () => {
  const LIVE = podOf(
    { containers: [{ name: 'a' }, { name: 'b' }] },
    {
      phase: 'Running',
      conditions: [condition('PodScheduled', 2), condition('Initialized', 3), condition('Ready', 4, 'False')],
      containerStatuses: [{ name: 'a', state: { running: { startedAt: iso(5) } } }, { name: 'b', state: { waiting: { reason: 'ContainerCreating' } } }],
    },
  );

  it('has an axis that ends at the moment, and a line at the moment, named for how long the Pod has been made', () => {
    const model = startupOf(LIVE, NOW(72));
    expect(model).toMatchObject({ unit: 's', domain: [0, 72], now: { at: 72, label: 'Now 1 min 12 s', tone: 'info' } });
    expect(startupClock(LIVE)).toBe(T0);
  });

  it('has an axis that reaches the last thing the Pod did when the moment is before it (the clocks of two machines differ), so that nothing is drawn past the end', () => {
    const model = startupOf(LIVE, NOW(3));
    expect(model?.domain).toEqual([0, 5]);
    expect(model?.rows[1]?.spans).toMatchObject([{ from: 5, to: 5, open: true }]);
    expect(model?.now).toMatchObject({ at: 5, label: 'Now 5 s' });
  });

  it('says the Pod as a window with no end that a glyph caps, with the moments that have been, and the time since it was made; a condition that is not true is no moment', () => {
    const [pod] = startupOf(LIVE, NOW(72))?.rows ?? [];
    expect(pod).toMatchObject({
      value: '1 min 12 s',
      spans: [{ from: 0, to: 72, shape: 'bracket', label: 'Not ready' }],
      marks: [{ at: 2, label: 'PodScheduled 2 s' }, { at: 3, label: 'Initialized 3 s' }],
    });
    expect(pod?.spans?.[0]?.tone).toBeUndefined();
  });

  it('has a container that runs open to the moment, and a container that waits as stripes from the stage before it, named for what it waits in', () => {
    const [, running, waiting] = startupOf(LIVE, NOW(72))?.rows ?? [];
    expect(running?.spans).toMatchObject([{ from: 5, to: 72, open: true }]);
    expect(waiting?.spans).toMatchObject([{ from: 3, to: 72, shape: 'hatch', label: 'Waiting, ContainerCreating' }]);
  });

  it('has the containers that wait wait from the stage before them: the end of the init container before it, else the moment the Pod was scheduled', () => {
    const pod = podOf(
      { initContainers: [{ name: 'first' }, { name: 'second' }], containers: [{ name: 'c' }] },
      {
        phase: 'Pending',
        conditions: [condition('PodScheduled', 2)],
        initContainerStatuses: [{ name: 'first', state: { terminated: { exitCode: 0, reason: 'Completed', startedAt: iso(3), finishedAt: iso(8) } } }, { name: 'second', state: { waiting: { reason: 'PodInitializing' } } }],
        containerStatuses: [{ name: 'c', state: { waiting: { reason: 'PodInitializing' } } }],
      },
    );
    const [, , second, container] = startupOf(pod, NOW(20))?.rows ?? [];
    expect(second?.spans).toMatchObject([{ from: 8, to: 20, shape: 'hatch' }]);
    expect(container?.spans).toMatchObject([{ from: 8, to: 20, shape: 'hatch' }]);
  });
});

describe('the axis of a Pod that has been made for a long time', () => {
  const LONG = podOf({ containers: [{ name: 'a' }] }, { phase: 'Running', conditions: [condition('PodScheduled', 2), condition('Ready', 4, 'False')], containerStatuses: [{ name: 'a', state: { running: { startedAt: iso(5) } } }] });

  it.each([
    [299, 's', 299],
    [300, 'min', 5],
    [3 * 3_600 - 1, 'min', (3 * 3_600 - 1) / 60],
    [3 * 3_600, 'h', 3],
  ] as const)('is, at %d s, in %s: the end of the axis is %d', (seconds, unit, end) => {
    const model = startupOf(LONG, NOW(seconds));
    expect(model?.unit).toBe(unit);
    expect(model?.domain[1]).toBeCloseTo(end, 6);
  });

  it('puts every row in the unit of the axis, and says the words of a moment in seconds, as every other count of the tab does', () => {
    const model = startupOf(LONG, NOW(600));
    expect(model?.rows[0]?.marks?.[0]).toMatchObject({ label: 'PodScheduled 2 s' });
    expect(model?.rows[0]?.marks?.[0]?.at).toBeCloseTo(2 / 60, 6);
    expect(model?.rows[1]?.spans?.[0]?.from).toBeCloseTo(5 / 60, 6);
    expect(model?.now).toMatchObject({ label: 'Now 10 min', at: 10 });
  });
});

describe('a Pod that is over', () => {
  const DONE = podOf(
    { containers: [{ name: 'job' }] },
    {
      phase: 'Succeeded',
      conditions: [condition('PodScheduled', 1), condition('Ready', 30, 'False')],
      containerStatuses: [{ name: 'job', state: { terminated: { exitCode: 0, reason: 'Completed', startedAt: iso(2), finishedAt: iso(30) } } }],
    },
  );

  it('ends its axis at the last thing it did, and has no line at the moment and no clock, for nothing is waited for', () => {
    const model = startupOf(DONE, NOW(3_600));
    expect(model).toMatchObject({ unit: 's', domain: [0, 30], rows: [{ spans: [{ label: 'Succeeded' }] }, { value: '28 s' }] });
    expect(model?.now).toBeUndefined();
    expect(startupClock(DONE)).toBeUndefined();
  });
});

describe('what the platform says that is no time', () => {
  it('is not a start: a container that never started has the zero time for its start, which is before the Pod was made', () => {
    const pod = podOf(
      { containers: [{ name: 'a' }] },
      {
        phase: 'Running',
        conditions: [condition('PodScheduled', 1)],
        containerStatuses: [{ name: 'a', state: { terminated: { exitCode: 128, reason: 'ContainerCannotRun', startedAt: '0001-01-01T00:00:00Z', finishedAt: iso(4) } } }],
      },
    );
    expect(startupOf(pod, NOW(20))?.rows[1]?.spans ?? []).toEqual([]);
  });

  it('is not a Pod to draw when it says no time that it was made', () => {
    expect(startupOf(podOf({ containers: [{ name: 'a' }] }, { phase: 'Running' }, {}), NOW(20))).toBeUndefined();
    expect(startupOf(podOf({ containers: [{ name: 'a' }] }, { phase: 'Running' }, { creationTimestamp: 'yesterday' }), NOW(20))).toBeUndefined();
    expect(startupClock(podOf({ containers: [{ name: 'a' }] }, { phase: 'Running' }, {}))).toBeUndefined();
  });
});
