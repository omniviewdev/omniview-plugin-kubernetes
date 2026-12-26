import { describe, expect, it } from 'vitest';

import { liveOf, managerIn, strangerIn } from './live';
import { managerLine, managerWord, strayLine, toolOf, valueOf } from './views/facts';

// The answer of the followed read, as the backend writes it: what the workloads made, what is behind the Services, and which part gave no answer.

const release = { name: 'web', namespace: 'shop' };
const known = (value: unknown) => ({ state: 'known', value });
const listed = (...items: unknown[]) => known({ items, more: 0 });
const pod = (name: string, more: Record<string, unknown> = {}) => ({ name, uid: name, created: '2026-12-23T19:00:00Z', word: 'ready', restarts: 0, replicaSet: 'web-1', node: 'worker-1', ...more });
const workload = (kind: string, name: string, pods: unknown, more: Record<string, unknown> = {}) =>
  ({ id: `apps/${kind}//${name}`, kind, name, namespace: 'shop', state: 'observed', health: known({ word: 'ready', ready: 1, desired: 1, failing: [] }), pods, ...more });
const service = { id: '/Service//web', kind: 'Service', name: 'web', namespace: 'shop', state: 'observed' };
const answer = (objects: readonly unknown[], more: Record<string, unknown> = {}) => liveOf({
  revision: 3, status: 'deployed', at: '2026-12-23T19:10:00Z', health: known({ word: 'ready', ready: 1, desired: 1, failing: [] }), objects,
  services: listed(), ingresses: listed(), budgets: listed(), autoscalers: listed(), ...more,
}, release, false)!;

describe('the Pods of a release', () => {
  it('keep the parts of a core that bound them', () => {
    const live = answer([workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, items: [pod('a', { requests: { cpu: 0.25, memory: 268435456 }, limits: { cpu: 0.5 } })] }))]);
    expect(valueOf(live.made[0]!.live)!.pod).toMatchObject({ requests: { cpu: 0.25, memory: 268435456 }, limits: { cpu: 0.5, memory: undefined } });
  });

  const sets = known({ more: 0, items: [{ name: 'web-1', uid: 's', created: '2026-12-23T19:00:00Z', revision: 3, newest: true, ready: 1, desired: 1 }] });

  it('stand under the ReplicaSet that made them, and under the workload when none did', () => {
    const live = answer([
      workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, items: [pod('web-1-a')] }), { replicaSets: sets }),
      workload('StatefulSet', 'db', known({ total: 1, ready: 1, more: 0, items: [pod('db-0', { replicaSet: undefined })] })),
    ]);
    const by = new Map(live.made.map((item) => [item.ref.name, item]));
    expect(by.get('web-1-a')).toMatchObject({ relation: 'controller', owner: by.get('web-1')!.id });
    expect(by.get('db-0')).toMatchObject({ relation: 'controller', owner: 'apps/StatefulSet//db' });
    expect(live.pods).toEqual({ state: 'known', value: { total: 2, ready: 2, more: 0, gap: undefined } });
  });

  it('say which stored revision they are of, by their set or by themselves, and nothing where the answer does not', () => {
    const live = answer([
      workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, items: [pod('web-1-a')] }), { replicaSets: known({ more: 0, items: [{ name: 'web-1', newest: true, ready: 1, desired: 1, template: 3 }] }) }),
      workload('StatefulSet', 'db', known({ total: 2, ready: 2, more: 0, items: [pod('db-0', { replicaSet: undefined, template: 1 }), pod('db-1', { replicaSet: undefined, template: 'r1' })] })),
    ]);
    expect(live.made.map(item => [item.ref.name, item.relation === 'controller' ? item.template : undefined])).toEqual([['web-1', 3], ['web-1-a', undefined], ['db-0', 1], ['db-1', undefined]]);
  });

  it('are counted as far as they are known, with the reason for the rest', () => {
    const some = answer([workload('Deployment', 'web', known({ total: 2000, ready: 1990, more: 1999, items: [pod('web-1-a')] })), workload('DaemonSet', 'agent', { state: 'denied', needs: 'list pods in shop' })]);
    expect(some.pods).toMatchObject({ state: 'known', value: { total: 2000, ready: 1990, more: 1999, gap: { state: 'denied', needs: 'list pods in shop' } } });
    expect(answer([workload('DaemonSet', 'agent', { state: 'denied', needs: 'list pods in shop' })]).pods).toMatchObject({ state: 'denied' });
  });

  it('say why one of them does not run, and are no problem while they only wait', () => {
    const cause = { problem: true, reason: 'ImagePullBackOff', message: 'The image "registry.invalid/web:1" could not be pulled. The registry has no such host.', container: 'web', image: 'registry.invalid/web:1' };
    const live = answer([workload('Deployment', 'web', known({ total: 2, ready: 0, more: 0, items: [pod('a', { cause }), pod('b', { node: undefined, cause: { problem: false, reason: 'Unschedulable' } })] }))]);
    const [bad, waiting] = live.made.map((item) => valueOf(item.live)!);
    expect(bad).toMatchObject({ state: { role: 'error', label: 'ImagePullBackOff' }, problem: { title: 'Image not pulled: registry.invalid/web:1', brief: 'web:1', message: 'Container web: ImagePullBackOff. The registry has no such host.' }, pod: { ready: false } });
    expect(waiting).toMatchObject({ state: { role: 'progress', label: 'Unschedulable' } });
    expect(waiting?.problem).toBeUndefined();
  });

  it('name the word of Kubernetes where the message is withheld or missing, so that a cause is never a blank', () => {
    const titleOf = (cause: Record<string, unknown>) => valueOf(answer([workload('Deployment', 'web', known({ total: 1, ready: 0, more: 0, items: [pod('a', { cause: { problem: true, ...cause } })] }))]).made[0]!.live)?.problem?.title;
    expect(titleOf({ reason: 'CreateContainerError', message: 'Details withheld.', container: 'web' })).toBe('CreateContainerError');
    expect(titleOf({ reason: 'CrashLoopBackOff', container: 'web' })).toBe('CrashLoopBackOff');
  });

  it('stand under a ReplicaSet that says whether the rollout goes to it, where there is more than one', () => {
    const set = (name: string, newest: boolean, ready: number) => ({ name, uid: name, created: '2026-12-23T19:00:00Z', revision: 1, newest, ready, desired: 1 });
    const made = (...items: unknown[]) => answer([workload('Deployment', 'web', known({ total: 0, ready: 0, more: 0, items: [] }), { health: { word: 'progressing', problem: true, ready: 1, desired: 1 }, replicaSets: known({ more: 0, items }) })]).made.map((item) => valueOf(item.live)!);
    const [next, before] = made(set('web-2', true, 0), set('web-1', false, 1));
    // A rollout that is stopped does not go on, so nothing of it spins.
    expect(next).toMatchObject({ rollout: 'current', state: { role: 'attention', label: 'Progressing 0/1' } });
    expect(before).toMatchObject({ rollout: 'previous', state: { role: 'healthy' } });
    expect(made(set('web-1', true, 1))[0]?.rollout).toBeUndefined();
  });
});

describe('the path of a release', () => {
  const objects = [workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, items: [pod('web-1-a')] })), service];
  const item = (endpoints: unknown, more: Record<string, unknown> = {}) => ({ name: 'web', namespace: 'shop', manifest: true, type: 'ClusterIP', endpoints, ...more });
  const pathOf = (live: ReturnType<typeof answer>) => valueOf(live.path)!;
  const web = 'apps/Deployment//web', front = 'networking.k8s.io/Ingress//front';

  it('goes to what the selector names, and by the endpoints alone where a Service has none', () => {
    const behind = known({ ready: 1, notReady: 0, pods: [{ name: 'web-1-a', ready: true }, { name: 'stranger', ready: true }] });
    expect(pathOf(answer(objects, { services: listed(item(known({ ready: 0, notReady: 0, pods: [] }), { workloads: [web] })) }))).toEqual([{ from: '/Service//web', to: web, kind: 'selects', field: 'spec.selector' }]);
    expect(pathOf(answer(objects, { services: listed(item(behind, { workloads: [] })) }))).toEqual([{ from: '/Service//web', to: web, kind: 'selects', field: 'endpoints[].targetRef' }]);
  });

  it('says why a connection carries nothing, and what others run behind a Service', () => {
    const live = answer(objects, {
      services: listed(item(known({ ready: 1, notReady: 1, pods: [] }), { workloads: [web], noPort: [{ port: 'metrics', pods: 1, of: 2, names: ['gone-from-the-answer'] }], others: [{ kind: 'Deployment', name: 'canary', uid: 'c', claimedBy: 'edge/canary', pods: 1, ready: 0 }] })),
      ingresses: listed({ name: 'front', namespace: 'shop', claimedBy: 'shop/gateway', hosts: ['a.example'], services: ['web'], rules: [{ index: 0, service: 'web', port: 80, there: true }, { index: 1, service: 'web', port: 8081, there: true, noPort: true }], addresses: 1 }),
    });
    expect(pathOf(live)?.map(({ to, field, fault }) => [to, field, fault])).toEqual([[web, 'spec.selector', 'Port metrics missing · 1 of 2 Pods'], ['apps/Deployment//canary', 'spec.selector', undefined], ['/Service//web', 'spec.rules[1]', 'Port 8081 missing']]);
    expect(live.neighbours.find(({ ref }) => ref.name === 'canary')).toMatchObject({ of: 'edge/canary', live: { value: { state: { role: 'attention', label: '0/1 ready here' } } } });
    expect(live.objects.get('/Service//web')).toMatchObject({ value: { others: 1 } });
  });

  it('blames of two workloads behind a Service the one whose Pods lack the port', () => {
    const both = [...objects, workload('Deployment', 'side', known({ total: 1, ready: 1, more: 0, items: [pod('side-1-a')] }))], side = 'apps/Deployment//side';
    const faults = (names: readonly string[], pods: number) => pathOf(answer(both, { services: listed(item(known({ ready: 2, notReady: 0, pods: [] }), { workloads: [side, web], noPort: [{ port: 'web', pods, of: 2, names }] })) })).map(({ to, fault }) => [to, fault]);
    expect(faults(['side-1-a'], 1)).toEqual([[side, 'Port web missing · 1 of 2 Pods'], [web, undefined]]);
    expect(faults(['side-1-a', 'web-1-a'], 2)).toEqual([[side, 'Port web missing'], [web, 'Port web missing']]);
  });

  it('comes from an Ingress of another release, which is no object of this one', () => {
    const rules = [{ index: 0, host: 'a.example', paths: 2, service: 'web', there: true }, { index: 0, host: 'a.example', paths: 1, service: 'theirs', there: true }];
    const live = answer(objects, { ingresses: listed({ name: 'front', namespace: 'shop', claimedBy: 'shop/gateway', hosts: ['a.example'], services: ['web'], rules, addresses: 1 }) });
    expect(live.neighbours).toMatchObject([{ id: front, of: 'shop/gateway', ref: { name: 'front', namespace: undefined }, live: { value: { state: { label: 'a.example' } } } }]);
    expect(pathOf(live)).toEqual([{ from: front, to: '/Service//web', kind: 'routes', field: 'spec.rules[0]' }]);
    expect(live.objects.has(front)).toBe(false);
  });

  it('says of a Service that an Ingress of the release leads to whether it is there, and when nobody knows', () => {
    const rules = [{ service: 'gone', there: false }, { index: 0, host: 'b.example', service: 'other', there: true }, { index: 1, host: 'c.example', service: 'unread' }];
    const live = answer([...objects, { ...service, id: front, kind: 'Ingress', name: 'front' }], { ingresses: listed({ name: 'front', namespace: 'shop', manifest: true, hosts: [], services: [], rules, addresses: 0 }) });
    expect(live.neighbours.map(({ ref, live: { state } }) => [ref.name, state])).toEqual([['gone', 'absent'], ['other', 'known'], ['unread', 'unknown']]);
    expect(pathOf(live).map(({ field }) => field)).toEqual(['spec.defaultBackend', 'spec.rules[0]', 'spec.rules[1]']);
  });

  it('ends at what the Pods need: an object of the release, one that nobody read, and a Service that a variable names', () => {
    const uses = { more: 3, items: [
      { kind: 'ConfigMap', name: 'settings', namespace: 'shop', field: 'volumes[settings]' }, { kind: 'Secret', name: 'login', namespace: 'shop', field: 'containers[web].envFrom' },
      { kind: 'Service', name: 'db', namespace: 'data', field: 'containers[web].env[DB_HOST]', named: true }, { kind: 'Service', name: 'gone', namespace: 'shop', field: 'containers[web].env[GONE_URL]', named: true, missing: true },
    ] };
    const live = answer([workload('Deployment', 'web', known({ total: 0, ready: 0, more: 0, items: [] }), { uses }), { ...service, id: '/ConfigMap//settings', kind: 'ConfigMap', name: 'settings' }], {
      services: listed({ name: 'db', namespace: 'data', manifest: false, claimedBy: 'data/postgres', type: 'ClusterIP', endpoints: known({ ready: 2, notReady: 0, pods: [] }) }),
    });
    expect(pathOf(live).map(({ to, named }) => [to, named])).toEqual([['/ConfigMap//settings', undefined], ['/Secret//login', undefined], ['/Service/data/db', true], ['/Service//gone', true]]);
    expect(live.neighbours.map(({ ref, of, live: { state } }) => [ref.name, of, state])).toEqual([['db', 'data/postgres', 'known'], ['login', undefined, 'unknown'], ['gone', undefined, 'absent']]);
    expect(valueOf(live.objects.get(web)!)?.facts).toContainEqual({ label: 'Needs not listed', value: '3' });
  });

  it('keeps the parts that are known beside one that is refused', () => {
    const refused = answer(objects, { services: listed(item({ state: 'denied', needs: 'list endpointslices in shop' }, { workloads: [web] })), ingresses: { state: 'denied', needs: 'list ingresses in shop' } });
    expect(refused.services).toEqual([{ namespace: 'shop', why: { state: 'denied', needs: 'list endpointslices in shop' } }]);
    expect(refused.routes).toEqual([{ why: { state: 'denied', needs: 'list ingresses in shop' } }]);
    expect(pathOf(refused)).toHaveLength(1);
  });

  it('says what nobody read, which is not the same as not needed', () => {
    const cron = { id: 'batch/CronJob//report', kind: 'CronJob', name: 'report', namespace: 'shop', state: 'observed' };
    const live = answer([workload('Deployment', 'web', known({ total: 0, ready: 0, more: 0, items: [] }), { uses: { items: [], more: 0, unreadServices: 2, unreadClaims: 1 } }), cron]);
    expect(live.services).toEqual([{ why: { state: 'unknown', reason: '2 addresses not looked for' } }]);
    expect(live.needs).toEqual([{ why: { state: 'unknown', reason: '1 workload not read · 1 claim not known' } }]);
    const read = answer([workload('Deployment', 'web', known({ total: 0, ready: 0, more: 0, items: [] }), { uses: { items: [], more: 0, unreadServices: 0, unreadClaims: 0 } })]);
    expect([read.services, read.needs]).toEqual([[], []]);
  });

  it('goes to a name in the DNS without a word about endpoints', () => {
    const live = answer(objects, { services: listed({ name: 'web', namespace: 'shop', manifest: true, type: 'ExternalName', externalName: 'db.example.com' }) });
    expect(valueOf(live.objects.get('/Service//web')!)).toMatchObject({ state: { role: 'info', label: 'db.example.com' } });
    expect(valueOf(live.objects.get('/Service//web')!)?.endpoints).toBeUndefined();
    expect(live.services).toEqual([]);
  });

  it('says how many Services it leaves out', () => {
    expect(answer(objects, { services: known({ items: [], more: 7 }) }).services).toEqual([{ why: { state: 'unknown', reason: '7 not listed' } }]);
  });

  it('is told of one namespace where another one is refused', () => {
    const front = { name: 'front', namespace: 'shop', hosts: ['a.example'], services: ['web'], rules: [], addresses: 1 };
    const live = answer(objects, { ingresses: { ...listed(front), gaps: [{ namespace: 'closed', state: 'denied', needs: 'list ingresses in closed' }] } });
    expect(live.routes).toEqual([{ namespace: 'closed', why: { state: 'denied', needs: 'list ingresses in closed' } }]);
    expect(live.neighbours).toHaveLength(1);
  });
});

it('verifies nothing in an answer without its moment, its revision or its health', () => {
  for (const missing of [{ at: undefined }, { revision: undefined }, { health: undefined }]) expect(answer([], missing)).toBeUndefined();
});

describe('what the answer says of its own edges', () => {
  it('names the other workloads that fail beside the first one', () => {
    const failing = ['web', 'worker', 'mail', 'cache', 'cron'].map((name) => `apps/Deployment//${name}`);
    const health = (count: number) => valueOf(answer([], { health: known({ word: 'degraded', ready: 0, desired: 5, failing: failing.slice(0, count) }) }).health)?.detail ?? '';
    expect(health(2)).toContain('Also: Deployment worker.');
    expect(health(5)).toContain('Also: Deployment worker, Deployment mail, Deployment cache and 1 more.');
    expect(health(1)).not.toContain('Also');
  });

  it('counts the Pods that ended apart from those that should run', () => {
    expect(valueOf(answer([workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, ended: 3, items: [pod('web-1-a')] }))]).pods)).toMatchObject({ total: 1, ended: 3 });
  });

  it('keeps the moment of an object that is read once beside the ones that are followed', () => {
    const live = answer([workload('Deployment', 'web', known({ total: 0, ready: 0, more: 0, items: [] }), { followed: false, at: '2026-12-23T19:00:00Z' }), service]);
    expect(valueOf(live.objects.get('apps/Deployment//web')!)?.readAt).toBe('2026-12-23T19:00:00.000Z');
    expect(valueOf(live.objects.get('/Service//web')!)?.readAt).toBeUndefined();
  });

  it('says that a workload without the marks of Helm may not be of the release', () => {
    expect(valueOf(answer([], { health: known({ word: 'ready', ready: 1, desired: 1, failing: [], unmarked: 1 }) }).health)?.gaps).toContain('1 workload without Helm marks');
  });

  it('tells a Service without an endpoint from one whose Pods are not ready', () => {
    const state = (ready: number, notReady: number) => valueOf(answer([service], { services: listed({ name: 'web', namespace: 'shop', manifest: true, type: 'ClusterIP', endpoints: known({ ready, notReady, pods: [] }) }) }).objects.get('/Service//web')!)?.state.label;
    expect([state(0, 0), state(0, 2)]).toEqual(['ClusterIP · no endpoints', 'ClusterIP · 0/2 ready']);
  });

  it('names the ports of a Service', () => {
    const live = answer([service], { services: listed({ name: 'web', namespace: 'shop', manifest: true, type: 'ClusterIP', ports: [{ port: 80, protocol: 'TCP', name: 'http' }, { port: 53, protocol: 'UDP' }], endpoints: known({ ready: 0, notReady: 0, pods: [] }) }) });
    expect(valueOf(live.objects.get('/Service//web')!)?.facts).toEqual([{ label: 'Ports', value: '80 http, 53/UDP' }]);
  });

  it('has the objects of a release in the namespace that it installs into, which is not always that of its record', () => {
    const stored = { name: 'web', namespace: 'flux-system', installedIn: 'shop' };
    const live = liveOf({ revision: 3, at: '2026-12-23T19:10:00Z', health: known({ word: 'ready', failing: [] }), objects: [workload('Deployment', 'web', known({ total: 1, ready: 1, more: 0, items: [pod('web-1-a')] }))] }, stored, false)!;
    expect(live.made[0]?.ref.namespace).toBeUndefined();
  });
});

describe('who manages a release', () => {
  const by = (...items: unknown[]) => managerIn({ state: 'known', manager: { items, more: 0, of: 10 } });
  const flux = { tool: 'flux', kind: 'HelmRelease', namespace: 'apps', name: 'checkout', objects: 9 };

  it('is the tool that marked most of them, and both where two did', () => {
    const argo = { tool: 'argo', kind: 'Application', name: 'shop', objects: 10 };
    expect(managerLine(by(flux))).toBe('Flux apps/checkout');
    expect(toolOf(by(flux))?.object.kind).toBe('HelmRelease');
    expect(managerLine(by(argo, flux))).toBe('Argo CD shop and Flux apps/checkout');
    // Nobody can say which of the two takes a change back, so nothing is decided on it.
    expect(toolOf(by(argo, flux))).toBeUndefined();
  });

  it('is nobody where one stray label names a tool, and the label is told with how many have it', () => {
    const stray = by({ tool: 'argo', kind: 'Application', name: 'copied', objects: 1 });
    expect(managerLine(stray)).toBeUndefined();
    expect(managerWord(stray)).toBe('None found');
    expect(strayLine(stray)).toBe('Argo CD copied on 1 of 10 objects');
    expect(managerLine(by({ ...flux, objects: 5 }))).toBeUndefined();
  });

  it('is nobody only where somebody looked', () => {
    expect(by()).toEqual({ state: 'known', value: { tools: [], stray: [], of: 10 } });
    expect(managerIn({ state: 'known' }).state).toBe('unknown');
    // A tool that this version does not know is not taken for one that it does.
    expect(by({ ...flux, tool: 'other' })).toEqual(by());
  });
});

it('tells whose an object is by the marks of Helm', () => {
  const body = (name?: string, namespace?: string) => ({ metadata: { annotations: { ...(name ? { 'meta.helm.sh/release-name': name } : {}), ...(namespace ? { 'meta.helm.sh/release-namespace': namespace } : {}) } } });
  const shop = { namespace: 'shop', name: 'web' };
  expect(strangerIn(body('web', 'shop'), shop)).toBeUndefined();
  expect(strangerIn(body('payments', 'bank'), shop)).toBe('belongs to bank/payments');
  // A release of the same name in another namespace is another one.
  expect(strangerIn(body('web', 'bank'), shop)).toBe('belongs to bank/web');
  expect(strangerIn({ metadata: {} }, shop)).toBe('has no mark of web');
});

describe('the volumes of a release', () => {
  const claim = (name: string, more: Record<string, unknown> = {}) => ({ name, namespace: 'shop', phase: 'Bound', size: '8Gi', class: 'standard', usedBy: 'StatefulSet/db', manifest: false, deleting: false, ...more });

  it('are the claims with what each one is, and nothing where nobody asked', () => {
    expect(answer([]).volumes).toBeUndefined();
    const read = answer([], { claims: listed(claim('data-db-0'), claim('data-db-1', { phase: 'Pending' }), claim('data-db-2', { deleting: true }), claim('data-db-3', { phase: '' })) }).volumes;
    expect(valueOf(read!)!.items.map(({ ref, state, size, storageClass }) => [ref.name, state.role, state.label, size, storageClass])).toEqual([
      ['data-db-0', 'healthy', 'Bound', '8 GiB', 'standard'], ['data-db-1', 'attention', 'Pending', '8 GiB', 'standard'], ['data-db-2', 'progress', 'Deleting', '8 GiB', 'standard'], ['data-db-3', 'attention', 'No state', '8 GiB', 'standard'],
    ]);
  });

  it('give a claim of the manifest its state among the resources', () => {
    const claimed = { id: '/PersistentVolumeClaim//exports', kind: 'PersistentVolumeClaim', name: 'exports', namespace: 'shop', state: 'observed' };
    expect(valueOf(answer([claimed], { claims: listed(claim('exports', { phase: 'Pending', manifest: true })) }).objects.get(claimed.id)!)!.state.label).toBe('Pending');
  });

  it('say that a claim is not there, and leave one of another release its own word', () => {
    const theirs = { id: '/PersistentVolumeClaim//data', kind: 'PersistentVolumeClaim', name: 'data', namespace: 'shop', state: 'observed', owner: 'other', claimedBy: 'bank/ledger' };
    const live = answer([theirs], { claims: listed(claim('data', { manifest: true }), claim('uploads', { phase: 'Missing', size: '' })) });
    expect(valueOf(live.objects.get(theirs.id)!)!.state.label).toBe('Other release');
    expect(valueOf(live.volumes!)!.items[1]).toMatchObject({ state: { role: 'error', label: 'Missing' }, size: undefined });
  });

  it('are as well known on the path as in their own list', () => {
    const uses = { items: ['data-db-0', 'data-db-1', 'cache'].map(name => ({ kind: 'PersistentVolumeClaim', name, namespace: 'shop', field: 'volumeClaimTemplates[data]' })), more: 0 };
    const live = answer([workload('StatefulSet', 'db', known({ total: 0, ready: 0, more: 0, items: [] }), { uses })], { claims: listed(claim('data-db-0'), claim('data-db-1', { phase: 'Missing' })) });
    expect(live.neighbours.map(({ ref, live: item }) => [ref.name, item.state, valueOf(item)?.state.label])).toEqual([['data-db-0', 'known', 'Bound'], ['data-db-1', 'absent', undefined], ['cache', 'unknown', undefined]]);
  });

  it('keep what is known beside a workload that nobody could read', () => {
    const { volumes } = answer([], { claims: { ...listed(claim('data-db-0')), gaps: [{ state: 'denied', needs: 'get statefulsets in shop', namespace: 'shop' }] } });
    expect(valueOf(volumes!)).toMatchObject({ items: [{ ref: { name: 'data-db-0' } }], gaps: [{ namespace: 'shop', why: { state: 'denied' } }] });
  });

  it('say which right is missing', () => {
    expect(answer([], { claims: { state: 'denied', needs: 'list persistentvolumeclaims in shop' } }).volumes).toEqual({ state: 'denied', needs: 'list persistentvolumeclaims in shop' });
  });
});
