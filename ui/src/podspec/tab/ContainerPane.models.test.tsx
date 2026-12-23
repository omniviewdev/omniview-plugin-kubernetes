import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { envModel } from '../env';
import type * as envSource from '../env';
import { mountsOf } from '../mounts';
import type * as mountsSource from '../mounts';
import { portsOf } from '../ports';
import type * as portsSource from '../ports';
import { lifecycleOf } from '../probes';
import type * as probesSource from '../probes';

import { answerObjects, choose, layOutTables, pass, podOf, podSubject, renderTab } from './testing';

// The models of a container's panel are made for a subject, not for a render: a key typed in the search of the environment, a tick of a clock or a read of the objects again draws the panel again, and the spec is not read again for that. The calls are
// counted on the real tree, which the host's compiler builds (the tests of a component do not compile themselves, and the sources they draw do).
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));
vi.mock('../env', async (original) => {
  const actual = await original<typeof envSource>();
  return { ...actual, envModel: vi.fn(actual.envModel) };
});
vi.mock('../mounts', async (original) => {
  const actual = await original<typeof mountsSource>();
  return { ...actual, mountsOf: vi.fn(actual.mountsOf) };
});
vi.mock('../ports', async (original) => {
  const actual = await original<typeof portsSource>();
  return { ...actual, portsOf: vi.fn(actual.portsOf) };
});
vi.mock('../probes', async (original) => {
  const actual = await original<typeof probesSource>();
  return { ...actual, lifecycleOf: vi.fn(actual.lifecycleOf) };
});

layOutTables();

beforeEach(() => {
  answerObjects();
  for (const model of [envModel, mountsOf, portsOf, lifecycleOf]) {
    vi.mocked(model).mockClear();
  }
});

afterEach(cleanup);

const made = () => [envModel, mountsOf, portsOf, lifecycleOf].map((model) => vi.mocked(model).mock.calls.length);

describe('the models of the panel of a container', () => {
  it('are made once for a subject, whatever is typed in the panel after: a key in the search of the environment is not a reason to read the spec again', () => {
    renderTab(podSubject('showcase'));
    expect(made()).toEqual([1, 1, 1, 1]);
    for (const value of ['a', 'ab', 'abc']) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    }

    expect(made()).toEqual([1, 1, 1, 1]);
  });

  it('are made again when the Pod is read again, which is another subject', () => {
    const view = renderTab(podSubject('showcase'));
    view.update({ subject: podSubject('showcase') });
    expect(made()).toEqual([2, 2, 2, 2]);
  });

  it('are made for the container that is read: another container is another panel', () => {
    renderTab(podSubject('showcase'));
    choose(/worker/);
    expect(made()).toEqual([2, 2, 2, 2]);
  });
});

describe('the clock of a container that has not started', () => {
  const BEGAN = Date.UTC(2026, 11, 9, 3, 0, 0);

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('draws the moment again each second and makes no model again: the clock is the lifecycle\'s, and not the panel\'s', () => {
    vi.useFakeTimers({ now: BEGAN + 12_000 });
    const starting = podOf(
      { containers: [{ name: 'c', startupProbe: { httpGet: { port: 8080 }, periodSeconds: 2, failureThreshold: 30 } }] },
      { phase: 'Running', containerStatuses: [{ name: 'c', started: false, state: { running: { startedAt: new Date(BEGAN).toISOString() } } }] },
    );
    renderTab(starting);
    expect(screen.getByRole('img', { name: 'Now 12 s' })).toBeInTheDocument();
    const before = made();

    pass(3);
    expect(screen.getByRole('img', { name: 'Now 15 s' })).toBeInTheDocument();
    expect(made()).toEqual(before);
  });
});
