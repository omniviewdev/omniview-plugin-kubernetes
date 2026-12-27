import { createPushLogFeed, LinkProvider, MenuHost } from '@omniviewdev/kit';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import fromStart from './answers/crashing-from-start.json';
import crashing from './answers/crashing.json';
import * as answers from './answers/rollback';
import * as upgrades from './answers/upgrade';
import { runOf } from './operations';
import type { Connection } from './views/facts';
import type { LiveRun } from './views/operations';
import type { PodEvidence, PodQuestion } from './views/rollout';
import { RunView, type RunAct } from './views/run';
import { clock } from './views/words';

// The Pods of a run as its record tells them, and what is asked for the one that is open. The log and the events come from a double that keeps what it was asked.

const NOW = '2026-12-23T19:10:10Z', connection: Connection = { id: 'work', label: 'work', releaseVisual: undefined as never };
const pod = (name: string, word: string, more: object = {}) => ({ name, uid: `uid-${name}`, created: '2026-12-23T19:09:00Z', node: 'worker-1', restarts: 0, word, ...more });
const crash = (name: string) => pod(name, 'failing', { reason: 'CrashLoopBackOff', ended: 'Error', restarts: 3, container: 'app', exitCode: 1 });
const side = (ready: number, desired: number, items: readonly { readonly word: string; readonly reason?: string }[], more: object = {}) => {
  const failing = items.filter(({ word }) => word === 'failing');
  return { ready, desired, total: items.length, failing: failing.length, causes: failing.length ? [{ reason: failing[0]!.reason, count: failing.length }] : [], items, more: 0, ...more };
};
const web = (current: object, old: object | null = null, more: object = {}) => ({ id: 'apps/Deployment//web', kind: 'Deployment', name: 'web', namespace: 'shop', sided: true, new: current, old, ...more });
const waiting = { waiting: { what: 'workloads', objects: ['/ConfigMap//settings', 'apps/Deployment//web'], since: '2026-12-23T19:10:01Z', until: '2026-12-23T19:15:01Z' } };
const seen = (items: readonly object[], more: object = {}) => ({ at: NOW, state: 'known', items, more: 0, ...more });
const over = { ended: NOW, record: { revision: 8, status: 'failed', settled: true, previous: { revision: 6, status: 'deployed' } }, outcome: { code: 'notReady', text: 'Not ready: Deployment/web.', applied: 1, notApplied: 0, unknown: 0, stillRunning: [], notReady: ['apps/Deployment//web'], rolledBack: 'no' } };

const asked = new Set<PodQuestion>(), told = { evidence: {} as Partial<PodEvidence> };
function Evidence({ question, draw }: { readonly question: PodQuestion; readonly draw: (evidence: PodEvidence) => ReactNode }) {
  const [evidence] = useState((): PodEvidence => ({ state: 'there', events: [], ...told.evidence }));
  useEffect(() => { asked.add(question); return () => { asked.delete(question); }; }, [question]);
  const { pod: { name }, previous } = question;
  useEffect(() => { if (!question.quiet) opened.push(`${name}${previous ? ', previous' : ''}`); }, [name, previous, question.quiet]);
  return draw(evidence);
}
const opened: string[] = [];
function pageOf(rollout: object | null, state = 'running', more: object = {}) {
  const run = runOf({ ...upgrades.run(state, { ...(state === 'running' ? waiting : over), ...more }), rollout }, answers.release) as LiveRun;
  const nothing = () => undefined, act: RunAct = { copy: async () => undefined, openReleases: nothing, recover: undefined, openRelease: nothing, stop: nothing, review: nothing, upgrade: nothing, again: nothing, uninstall: nothing, openNotes: nothing, readAgain: nothing, openObject: () => undefined, evidence: (question, draw) => <Evidence key={question.pod.uid} question={question} draw={draw} /> };
  return <LinkProvider handler={{ hrefOf: () => '#', onOpen: nothing }}><MenuHost><RunView facts={{ release: answers.release, connection }} run={{ run, now: NOW }} act={act} /></MenuHost></LinkProvider>;
}
const show = (...given: Parameters<typeof pageOf>) => render(pageOf(...given));
const said = () => document.body.textContent;
const button = (name: string) => [...document.querySelectorAll('button')].find(item => item.textContent.trim().startsWith(name));
const view = () => document.querySelector('[role="group"][aria-label="Rollout"]');
const podRows = (label = 'New Pods') => [...document.querySelectorAll(`[aria-label="${label}"] tbody tr`)].map(row => row.textContent);
const questions = () => [...asked];
const log = () => { const feed = createPushLogFeed(); feed.push([{ seq: 1, source: '', timestamp: NOW, level: undefined, text: 'cannot start' }]); return feed; };

const parts = () => [...view()!.querySelectorAll('h3 button')].map(item => `${item.getAttribute('aria-expanded') === 'true' ? '▾' : '▸'} ${item.textContent}`);
const other = (current: object) => ({ ...web(current), id: 'apps/Deployment//worker', name: 'worker' });
const click = (name: string) => { fireEvent.click([...document.querySelectorAll('tbody tr')].find(row => row.textContent.includes(name))!); };
beforeEach(() => { told.evidence = {}; opened.length = 0; vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('what opens by itself', () => {
  it('is nothing until a Pod of a real run fails, then that one, and nothing else after it', () => {
    const page = show(seen(fromStart[0]!.items));
    let first: string | undefined;
    for (const { items } of fromStart) {
      page.rerender(pageOf(seen(items)));
      first ??= items.flatMap(item => item.new.items).find(({ word }) => word === 'failing')?.name;
      expect([...new Set(opened.map(name => name.replace(', previous', '')))]).toEqual(first ? [first] : []);
      expect(parts().filter(part => part.startsWith('▾')).map(part => part.slice(2))).toEqual(first ? ['Deployment crash'] : []);
    }
    expect(first).toBeDefined();
  });

  it('is not a Pod that is not ready yet, and is the first that crashes also when the page was there before', () => {
    const page = show(seen([other(side(0, 1, [pod('worker-a', 'notReady')])), web(side(0, 1, [pod('web-a', 'starting')]))]));
    expect(opened).toEqual([]);
    expect(parts().every(part => part.startsWith('▸'))).toBe(true);
    page.rerender(pageOf(seen([other(side(1, 1, [pod('worker-a', 'ready')])), web(side(0, 1, [crash('web-a')]))])));
    expect(opened).toEqual(['web-a, previous']);
  });

  it('is the Pod that never got ready where the run failed and none crashed', () => {
    const items = [web(side(0, 1, [pod('web-a', 'notReady')]))], page = show(seen(items));
    expect(opened).toEqual([]);
    page.rerender(pageOf(seen(items), 'failed'));
    expect(opened).toEqual(['web-a']);
  });

  it('is nothing where a person opened a Pod first, and a workload that fails says so in its row', () => {
    const page = show(seen([web(side(1, 1, [pod('web-a', 'ready')])), other(side(0, 1, [pod('worker-a', 'starting')]))]));
    fireEvent.click(view()!.querySelector('h3 button')!);
    click('web-a');
    const marked = () => view()!.querySelectorAll('[aria-label^="Pods of worker"] [data-ov-tone="error"]').length;
    expect(marked()).toBe(0);
    page.rerender(pageOf(seen([web(side(1, 1, [pod('web-a', 'ready')])), other(side(0, 1, [crash('worker-a')]))])));
    expect(opened).toEqual(['web-a']);
    expect(parts()).toEqual(['▾ Deployment web', '▸ Deployment worker']);
    expect(marked()).toBe(1);
  });
});

describe('a Pod that never gets ready', () => {
  const unhealthy = { events: [{ id: 'one', at: Date.parse(NOW), severity: 'warning' as const, reason: 'Unhealthy', message: 'Readiness probe failed: connection refused' }] };
  const other_ = { events: [{ ...unhealthy.events[0]!, reason: 'FailedMount' }] };
  const slow = () => web(side(0, 1, [pod('web-a', 'notReady', { container: 'app' })]));

  it.each([['its probe was refused', { ...unhealthy, runs: '2026-12-23T19:10:09Z' }, true], ['it runs for 10 s and there is a warning', { ...other_, runs: '2026-12-23T19:10:00Z' }, true],
    ['it runs for 9 s and there is a warning', { ...other_, runs: '2026-12-23T19:10:01Z' }, false], ['it runs for a minute without a warning', { runs: '2026-12-23T19:09:10Z' }, false]])('opens by itself while the run works, or stays closed: %s', (_, evidence, opens) => {
    told.evidence = evidence;
    show(seen([slow()]));
    expect(opened).toEqual(opens ? ['web-a'] : []);
  });

  it('gives its place to the first that fails, once, and a Pod that a person opened does not', () => {
    told.evidence = unhealthy;
    const page = show(seen([slow(), other(side(1, 1, [pod('worker-a', 'ready')]))]));
    page.rerender(pageOf(seen([slow(), other(side(0, 1, [crash('worker-a')]))])));
    expect(opened).toEqual(['web-a', 'worker-a, previous']);
    page.rerender(pageOf(seen([web(side(0, 1, [crash('web-a')])), other(side(0, 1, [crash('worker-a')]))])));
    expect(opened).toEqual(['web-a', 'worker-a, previous']);
    cleanup();
    opened.length = 0;
    const again = show(seen([slow(), other(side(1, 1, [pod('worker-a', 'ready')]))]));
    click('web-a');
    click('web-a');
    again.rerender(pageOf(seen([slow(), other(side(0, 1, [crash('worker-a')]))])));
    expect(opened).toEqual(['web-a', 'web-a']);
  });
});

describe('the open Pod', () => {
  it('stays through two minutes of Pods that really crash in turn, and nothing above it moves', () => {
    const page = show(seen(crashing[0]!.items)), rows = new Map<string, number>();
    let open = false;
    for (const { items } of crashing) {
      page.rerender(pageOf(seen(items)));
      if (!open && !opened.length) continue;
      if (!open) { open = true; podRows().forEach((row, place) => { rows.set(row.slice(0, 20), place); }); }
      expect(podRows().map(row => rows.get(row.slice(0, 20)))).toEqual(podRows().map((_, place) => place));
      expect(parts().map(part => part.slice(0, 5))).toEqual(['▾ Dep', '▸ Dep']);
      expect(parts()[0]).toContain('web');
    }
    expect(open).toBe(true);
    // The first end leaves a log without a run before it. After the restart it is the log of the one before, and that is all that changes.
    const [first] = opened;
    expect(opened).toEqual([first, `${first}, previous`]);
  });

  it('stays while its container runs again, and says so', () => {
    const page = show(seen([web(side(0, 1, [crash('web-a')])), other(side(0, 1, [pod('worker-a', 'starting')]))])), before = parts();
    page.rerender(pageOf(seen([web(side(1, 1, [pod('web-a', 'ready', { restarts: 4, unstable: true, reason: 'CrashLoopBackOff', ended: 'Error', exitCode: 1, container: 'app' })], { failing: 1 })), other(side(0, 1, [crash('worker-a')]))])));
    expect(opened).toEqual(['web-a, previous']);
    expect(parts()).toEqual(before);
    expect(podRows()).toEqual([expect.stringContaining('Crashed, running')]);
    expect(said()).toContain('Exit 1');
    expect(view()!.textContent).toContain('1 failing');
  });

  it('leaves its place to the next bad one only when it is gone', () => {
    const page = show(seen([web(side(0, 2, [crash('web-b'), pod('web-a', 'starting')]))]));
    page.rerender(pageOf(seen([web(side(0, 2, [crash('web-a'), crash('web-b')]))])));
    expect(opened).toEqual(['web-b, previous']);
    // Not listed is not gone, as long as others are counted that are not listed either.
    page.rerender(pageOf(seen([web({ ...side(0, 2, [crash('web-a')]), total: 30, more: 29 })])));
    expect(opened).toEqual(['web-b, previous']);
    page.rerender(pageOf(seen([web(side(0, 2, [crash('web-a')]))])));
    expect(opened).toEqual(['web-b, previous', 'web-a, previous']);
  });

  it('is the one that a person opened, also when it went, and none when a person closed it', () => {
    const page = show(seen([web(side(1, 2, [crash('web-a'), pod('web-b', 'ready')]))]));
    click('web-b');
    expect(opened).toEqual(['web-a, previous', 'web-b']);
    page.rerender(pageOf(seen([web(side(0, 1, [crash('web-a')]))])));
    expect(questions()).toMatchObject([{ pod: { name: 'web-b' } }]);
    expect(document.querySelector('[aria-label="Pod web-b"]')?.textContent).toContain('Gone');
    click('web-a');
    click('web-a');
    expect(questions()).toEqual([]);
    page.rerender(pageOf(seen([web(side(0, 2, [crash('web-a'), crash('web-c')]))])));
    expect(questions()).toEqual([]);
  });

  it('stays when the run ends', () => {
    const items = [web(side(0, 1, [crash('web-a')]))], page = show(seen(items));
    page.rerender(pageOf(seen(items), 'failed'));
    expect(opened).toEqual(['web-a, previous']);
    expect(questions()).toMatchObject([{ once: true }]);
  });
});

describe('the Pods of a run', () => {
  it.each([['denied', 'Log: no access'], ['failed', 'Log: not available'], ['empty', 'No output']] as const)('says of a log that is %s: %s', (logState, words) => {
    told.evidence = { logState };
    show(seen([web(side(0, 1, [crash('web-new')]))]));
    expect(said()).toContain(words);
    expect(document.querySelector('[data-halves]')).toBeNull();
  });
  it('opens the first Pod that fails, and asks for the log before its restart and for no other Pod', () => {
    told.evidence = { log: log() };
    show(seen([web(side(0, 1, [crash('web-new')]), side(1, 1, [pod('web-old', 'ready')]))]));
    expect(podRows()).toEqual([expect.stringContaining('web-new')]);
    expect(podRows('Old Pods')).toEqual([expect.stringContaining('web-old')]);
    expect(questions()).toMatchObject([{ pod: { name: 'web-new', container: 'app' }, previous: true, once: false }]);
    expect(said()).toContain('Exit 1');
    expect(said()).toContain('app, previous');
    fireEvent.click(view()!.querySelector('[aria-expanded="true"]')!);
    expect(questions()).toEqual([]);
  });

  it('takes the failing Pods of one cause as one line, which opens', () => {
    const items = Array.from({ length: 8 }, (_, index) => crash(`web-${index}`));
    show(seen([web({ ...side(140, 200, items), total: 200, more: 192 }, side(60, 60, [pod('old', 'ready')], { total: 60, more: 59 }))]));
    expect(podRows()).toEqual([expect.stringMatching(/8 Pods.*CrashLoopBackOff/)]);
    expect(said()).toContain('Deployment web 140/200, 8 failing');
    expect(said()).toContain('192 more');
    fireEvent.click(document.querySelector('[aria-label="New Pods"] tbody tr')!);
    expect(podRows()).toHaveLength(9);
  });

  it('counts the Pods of a cause that are not listed', () => {
    show(seen([web({ ...side(0, 200, Array.from({ length: 20 }, (_, index) => crash(`web-${index}`))), total: 200, failing: 200, causes: [{ reason: 'CrashLoopBackOff', count: 200 }], more: 180 })]));
    expect(podRows()).toEqual([expect.stringMatching(/200 Pods/)]);
    expect(said()).not.toContain('180 more');
  });

  it.each([
    ['active', { failed: 1, limit: 3 }, 'Failed 1/3'], ['active', { failed: 0, limit: 3 }, 'Running'], ['failed', { failed: 3, limit: 3 }, 'Failed'],
    // A person stopped the wait for it, and the Job goes on.
    ['failed', { failed: 0, limit: 3 }, 'Not followed', 'stopped'],
  ])('says of a hook that is %s after %o: %s', (state, attempts, word, result = '') => {
    const run = upgrades.run('running'), hook = run.steps.find(({ kind }) => kind === 'hook')!, items = [{ id: hook.object, kind: 'Job', name: 'migrate', namespace: 'shop', hook: 'pre-upgrade', attempts, sided: false, new: side(0, 1, [pod('migrate-a', 'failing', { reason: 'Error', exitCode: 1, container: 'migrate' })]), old: null }];
    show(seen(items), 'running', { waiting: null, steps: run.steps.map(step => step === hook ? { ...step, state, result } : step) });
    expect(view()?.textContent).toContain(word);
    expect(view()?.textContent.includes('Failed 1/3')).toBe(word === 'Failed 1/3');
  });

  it('keeps the last state after the end, reads the open Pod once, and says when it is gone', () => {
    told.evidence = { state: 'gone' };
    show(seen([web(side(0, 1, [crash('web-new')]))]), 'failed', { ended: '2026-12-23T19:12:00Z' });
    // The last change was before the end, and a warning can come after it.
    expect(said()).toContain(`Ended ${clock('2026-12-23T19:12:00Z', true)}`);
    expect(said()).not.toContain('As of');
    expect(questions()).toMatchObject([{ once: true }]);
    expect(said()).toContain('Gone');
    expect(button('Open Pod')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('shows what was kept of the log of a Pod that is gone, and since when, in the place of its live log', () => {
    told.evidence = { state: 'gone', kept: { feed: log(), at: '2026-12-23T19:10:10Z', pod: 'web-new', container: 'app' } };
    show(seen([web(side(0, 1, [crash('web-new')]))]), 'failed');
    expect(said()).toContain(`Log at ${clock('2026-12-23T19:10:10Z', true)}`);
    expect(document.querySelector('[aria-label="Pod web-new"]')?.textContent).toMatch(/^Log at \S+web-newapp/);
    expect(document.querySelector('[data-halves="1"]')).not.toBeNull();
    cleanup();
    // One Pod of a cause was read. Its log says why the others failed too, under its own name.
    told.evidence = { state: 'gone', kept: { at: '2026-12-23T19:10:10Z', pod: 'web-other', container: 'app' } };
    show(seen([web(side(0, 1, [crash('web-new')]))]), 'failed');
    expect(said()).toContain('web-other');
    expect(said()).toContain('No output');
  });

  it('asks for the Pod with its run and its workload, also of an upgrade that was rolled back', () => {
    const rollout = seen([web(side(0, 1, [crash('web-new')]))]);
    render(pageOf(rollout, 'failed', { rollback: upgrades.rolledBack('succeeded').rollback }));
    fireEvent.click([...document.querySelectorAll('[role="radio"]')].find(item => item.textContent.startsWith('Upgrade'))!);
    expect(questions()).toMatchObject([{ run: 'RUN-ONE', object: 'apps/Deployment//web', pod: { name: 'web-new' }, once: true }]);
  });

  it('says that a probe failed only when an event says so', () => {
    const items = [web(side(0, 1, [pod('web-new', 'notReady', { container: 'app' })]))];
    show(seen(items), 'failed');
    expect(said()).toContain('Not ready');
    expect(said()).not.toContain('Probe failed');
    cleanup();
    told.evidence = { events: [{ id: 'one', at: Date.parse(NOW), severity: 'warning', reason: 'Unhealthy', message: 'Readiness probe failed: connection refused', count: 25 }] };
    show(seen(items), 'failed');
    expect(said()).toContain('Probe failed');
    expect(said()).toContain('connection refused');
    expect(said()).toContain('×25');
  });

  it('gives a log without warnings, and warnings without a log, the whole width', () => {
    const items = [web(side(0, 1, [crash('web-new')]))], halves = () => document.querySelector('[data-halves]')?.getAttribute('data-halves');
    told.evidence = { log: log() };
    show(seen(items));
    expect(halves()).toBe('1');
    expect(said()).not.toMatch(/No warnings/);
    cleanup();
    told.evidence = { log: log(), denied: 'events' };
    show(seen(items));
    expect(halves()).toBe('2');
    expect(said()).toContain('Events: no access');
  });

  it('says which right lacks, beside what could be read, and leaves everything out where nobody looked', () => {
    show(seen([web(side(1, 1, [pod('web-new', 'ready')]))], { state: 'denied', needs: 'list controllerrevisions.apps in shop' }));
    expect(said()).toContain('Needs list controllerrevisions.apps in shop');
    expect(said()).toContain('Deployment web');
    cleanup();
    show(null);
    expect(view()).toBeNull();
    expect(said()).toContain('Deployment web');
    expect(said()).not.toContain('ConfigMap settings');
  });

  it('has one list where nobody can tell new from old', () => {
    show(seen([web(side(1, 2, [pod('web-a', 'ready'), pod('web-b', 'starting')]), null, { sided: false })]));
    fireEvent.click(view()!.querySelector('h3 button')!);
    expect(podRows('Pods')).toHaveLength(2);
    expect(document.querySelector('[aria-label="New Pods"]')).toBeNull();
  });
});
