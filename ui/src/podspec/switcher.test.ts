import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { podSpecOf } from './object';
import type { PodSpecSubject, PodSubject } from './subject';
import { resolveSelection, switcherOf } from './switcher';
import { labPod, labTemplate } from './testing';

// The list that switches the tab: the Pod, or for a workload its template, first; then the init containers, numbered and joined; then the containers; then the debug containers, each with a glyph of the state it is in. The tab opens on the first
// container that is failing, and on the first container otherwise.

const podSubject = (name: Parameters<typeof labPod>[0]): PodSubject => ({ mode: 'pod', pod: toPodDetail(labPod(name)), addressKey: 'address:x' });
const template: PodSpecSubject = { mode: 'template', spec: podSpecOf(labTemplate('Deployment')), labels: {}, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined };
const groupsOf = (subject: PodSpecSubject) => switcherOf(subject).groups.map((group) => [group.id, group.label, group.order, group.items.map((item) => item.id)]);
const itemOf = (subject: PodSpecSubject, id: string) => switcherOf(subject).groups.flatMap((group) => group.items).find((item) => item.id === id);

describe('the list of a Pod', () => {
  const subject = podSubject('showcase');

  it('is the Pod, then the init containers as steps, then the containers, then the debug containers, each in a group of its own', () => {
    expect(groupsOf(subject)).toEqual([
      ['lead', undefined, undefined, ['pod']],
      ['init', 'Init containers', 'sequence', ['init:migrate', 'init:proxy']],
      ['regular', 'Containers', undefined, ['regular:api', 'regular:worker']],
      ['ephemeral', 'Debug containers', undefined, ['ephemeral:debugger']],
    ]);
  });

  it('draws the state each container is in with the glyph of its role and the platform\'s word', () => {
    expect(itemOf(subject, 'init:migrate')?.status).toEqual({ role: 'healthy', label: 'Completed' });
    expect(itemOf(subject, 'regular:api')?.status).toEqual({ role: 'running', label: 'Running' });
    expect(itemOf(subject, 'ephemeral:debugger')?.status).toEqual({ role: 'running', label: 'Running' });
    expect(itemOf(podSubject('crashloop'), 'regular:boom')?.status).toMatchObject({ role: 'error', label: 'Error' });
  });

  it('draws the state of the Pod itself with the entry that says it', () => {
    expect(itemOf(subject, 'pod')).toMatchObject({ label: 'Pod', status: { role: 'running', label: 'Running' } });
  });

  it('draws work that waits to start with the clock, and work under way with the loader: a Pending Pod and a Pending container are queued, a container being created is not', () => {
    const podOf = (body: unknown): PodSpecSubject => ({ mode: 'pod', pod: toPodDetail(body), addressKey: undefined });
    const waiting = podOf({ spec: { containers: [{ name: 'waits' }] }, status: { phase: 'Pending' } });
    expect(itemOf(waiting, 'pod')?.status).toEqual({ role: 'progress', label: 'Pending', queued: true });
    expect(itemOf(waiting, 'regular:waits')?.status).toEqual({ role: 'progress', label: 'Pending', queued: true });
    const creating = podOf({ spec: { containers: [{ name: 'starts' }] }, status: { phase: 'Pending', containerStatuses: [{ name: 'starts', state: { waiting: { reason: 'ContainerCreating' } } }] } });
    expect(itemOf(creating, 'pod')?.status).toEqual({ role: 'progress', label: 'ContainerCreating', queued: false });
    expect(itemOf(creating, 'regular:starts')?.status).toEqual({ role: 'progress', label: 'ContainerCreating', queued: false });
  });

  it('marks a sidecar, which is an init container that keeps running, and says which container a debug container works in', () => {
    expect(itemOf(subject, 'init:proxy')?.marks).toEqual([{ icon: 'repeat', label: 'Sidecar' }]);
    expect(itemOf(subject, 'init:migrate')?.marks).toBeUndefined();
    expect(itemOf(subject, 'ephemeral:debugger')?.detail).toBe('→ api');
  });

  it('draws each container as the part of the Pod the window\'s store has a visual for, once the Pod has an address, and the generic container before', () => {
    expect(itemOf(subject, 'regular:api')?.visual).toEqual({ visual: resourceVisualKey('address:x', ['container', 'api']), fallback: 'box' });
    expect(itemOf(subject, 'init:migrate')?.visual).toEqual({ visual: resourceVisualKey('address:x', ['initContainer', 'migrate']), fallback: 'box' });
    expect(itemOf(subject, 'ephemeral:debugger')?.visual).toEqual({ visual: resourceVisualKey('address:x', ['ephemeralContainer', 'debugger']), fallback: 'box' });
    expect(itemOf({ ...subject, addressKey: undefined }, 'regular:api')?.visual).toEqual({ fallback: 'box' });
  });

  it('lists the entries in the order they are drawn', () => {
    expect(switcherOf(subject).entries.map((entry) => [entry.id, entry.kind, entry.name])).toEqual([
      ['pod', 'pod', 'Pod'],
      ['init:migrate', 'init', 'migrate'],
      ['init:proxy', 'init', 'proxy'],
      ['regular:api', 'regular', 'api'],
      ['regular:worker', 'regular', 'worker'],
      ['ephemeral:debugger', 'ephemeral', 'debugger'],
    ]);
  });
});

describe('the list of a template', () => {
  it('has the template first, in place of the Pod, with no state, and no group of debug containers, which a template cannot have', () => {
    expect(groupsOf(template)).toEqual([
      ['lead', undefined, undefined, ['pod']],
      ['init', 'Init containers', 'sequence', ['init:migrate', 'init:proxy']],
      ['regular', 'Containers', undefined, ['regular:api', 'regular:worker']],
    ]);
    expect(itemOf(template, 'pod')).toMatchObject({ label: 'Template' });
    expect(itemOf(template, 'pod')?.status).toBeUndefined();
    expect(itemOf(template, 'regular:api')?.status).toBeUndefined();
    expect(itemOf(template, 'regular:api')?.visual).toEqual({ fallback: 'box' });
  });

  it('draws each container as the part of the workload the window\'s store has a visual for, as it does for a Pod, and the workload\'s own visual for the template, which stands for its Pods, once the page has read the workload', () => {
    const addressed: PodSpecSubject = { ...template, addressKey: 'address:deploy' };
    expect(itemOf(addressed, 'pod')?.visual).toEqual({ visual: resourceVisualKey('address:deploy'), fallback: 'box' });
    expect(itemOf(addressed, 'regular:api')?.visual).toEqual({ visual: resourceVisualKey('address:deploy', ['container', 'api']), fallback: 'box' });
    expect(itemOf(addressed, 'init:migrate')?.visual).toEqual({ visual: resourceVisualKey('address:deploy', ['initContainer', 'migrate']), fallback: 'box' });
  });

  it('still marks a sidecar, which a template says by the restart policy of the container', () => {
    expect(itemOf(template, 'init:proxy')?.marks).toEqual([{ icon: 'repeat', label: 'Sidecar' }]);
  });

  it('is only the template when it has no container', () => {
    const empty: PodSpecSubject = { mode: 'template', spec: podSpecOf({}), labels: {}, annotations: {}, namespace: undefined, addressKey: undefined, selector: undefined };
    expect(groupsOf(empty)).toEqual([['lead', undefined, undefined, ['pod']]]);
    expect(switcherOf(empty).initial).toBe('pod');
  });
});

describe('the entry the tab opens on', () => {
  it.each([
    ['the first container, when no container is failing', podSubject('showcase'), 'regular:api'],
    ['the container that exited with an error', podSubject('crashloop'), 'regular:boom'],
    ['the container whose image cannot be pulled', podSubject('imagepull'), 'regular:app'],
    ['the container that was killed for its memory', podSubject('oomkilled'), 'regular:hog'],
    ['the container whose configuration is wrong', podSubject('config-missing'), 'regular:app'],
    ['the first container of a template, which fails at nothing', template, 'regular:api'],
  ])('is %s', (_what, subject, id) => {
    expect(switcherOf(subject).initial).toBe(id);
  });

  it('is an init container that is failing, before a container, since it comes first and keeps the Pod from starting', () => {
    const pod = toPodDetail({
      spec: { initContainers: [{ name: 'i' }], containers: [{ name: 'c' }] },
      status: {
        phase: 'Pending',
        initContainerStatuses: [{ name: 'i', state: { waiting: { reason: 'CrashLoopBackOff' } } }],
        containerStatuses: [{ name: 'c', state: { waiting: { reason: 'PodInitializing' } } }],
      },
    });
    expect(switcherOf({ mode: 'pod', pod, addressKey: undefined }).initial).toBe('init:i');
  });

  it('is the first container when none is failing, and the first of the Pod when it has none that is regular', () => {
    const only = toPodDetail({ spec: { initContainers: [{ name: 'i' }] }, status: {} });
    expect(switcherOf({ mode: 'pod', pod: only, addressKey: undefined }).initial).toBe('pod');
  });
});

describe('a selection that was chosen', () => {
  const switcher = switcherOf(podSubject('showcase'));

  it('stands while it names an entry of the list, and gives way to the entry the tab opens on when it does not', () => {
    expect(resolveSelection(switcher, 'regular:worker')).toBe('regular:worker');
    expect(resolveSelection(switcher, 'pod')).toBe('pod');
    expect(resolveSelection(switcher, 'regular:gone')).toBe('regular:api');
    expect(resolveSelection(switcher, undefined)).toBe('regular:api');
  });
});
