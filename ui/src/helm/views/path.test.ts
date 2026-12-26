import { describe, expect, it } from 'vitest';

import { absent, denied, known, unknown, type Edge, type LiveObject, type Member, type Neighbour, type ReleaseFacts } from './facts';
import { pathLine, pathOf } from './path';

type Part = Pick<ReleaseFacts, 'connection' | 'release' | 'members' | 'neighbours' | 'routes' | 'now'>;
const ready = (count = '1/1'): LiveObject => ({ state: { role: 'healthy', label: `Ready ${count}` }, replicas: { ready: 1, desired: 1 } });
const object = (kind: string, name: string, live: Member['live'] = known({ state: { role: 'info', label: 'Present' } })): Member =>
  ({ id: `${kind}/${name}`, ref: { group: { Deployment: 'apps', Ingress: 'networking.k8s.io' }[kind] ?? '', kind, name }, relation: 'manifest', live });
const beside = (kind: string, name: string, of?: string, live: Neighbour['live'] = unknown('Not read')): Neighbour => ({ ...object(kind, name), relation: 'neighbour', of, live }) as Neighbour;
const web = object('Deployment', 'web', known(ready())), service = object('Service', 'web', known({ state: { role: 'info', label: 'ClusterIP · 1/1 ready' }, endpoints: { ready: 1, notReady: 0 } }));
const edge = (from: Member | Neighbour, to: Member | Neighbour, kind: Edge['kind'], named?: boolean): Edge => ({ from: from.id, to: to.id, kind, named, field: 'field' });
const facts = (members: readonly Member[], neighbours: readonly Neighbour[] = []): Part => ({ connection: { id: 'work', label: 'work' }, release: { namespace: 'edge', name: 'web' }, members, neighbours, routes: [], now: '2026-12-23T19:10:00Z' });
const draw = (part: Part, edges: readonly Edge[], more?: Parameters<typeof pathOf>[2]) => {
  const path = pathOf(part as ReleaseFacts, edges, more);
  return { ...path, node: (id: string) => path.nodes.get(id)!, rows: path.strands.map(({ cells }) => Object.values(cells).flat()) };
};
const failingPod = (owner: string, name = 'bad-1'): Member => ({ id: `Pod/${name}`, ref: { group: '', kind: 'Pod', name }, relation: 'controller', owner, live: known({ state: { role: 'error', label: 'CrashLoopBackOff' } }) });

describe('the path of a release', () => {
  it('stands in four lanes, and a card of another release says whose it is', () => {
    const front = beside('Ingress', 'front', 'edge/gateway', known({ state: { role: 'info', label: 'a.example, b.example' } })), db = beside('Service', 'db', 'data/postgres', known({ state: { role: 'info', label: 'ClusterIP' } })), login = beside('Secret', 'login');
    const path = draw(facts([web, service], [front, db, login]), [edge(front, service, 'routes'), edge(service, web, 'selects'), edge(web, db, 'needs', true), edge(web, login, 'needs')]);
    expect(path.strands).toEqual([{ id: front.id, cells: { entry: [front.id], service: [service.id], workload: [web.id], need: [db.id, login.id] } }]);
    expect(path.node(front.id)).toMatchObject({ title: 'a.example +1', lines: ['front'], of: 'edge/gateway' });
    // Named by a text, not declared by a field.
    expect(path.lines.map(({ tone }) => tone)).toEqual([undefined, undefined, 'weak', undefined]);
    // Nobody read the Secret, and the card says so without calling it a problem.
    expect(path.node(login.id)).toMatchObject({ lines: ['Secret', 'Not read'], tone: undefined });
    expect(path.broken).toBe(0);
  });

  it('says on the card what is wrong, with the image, the count and the Pod that fails first', () => {
    const live = known({ ...ready(), state: { role: 'attention' as const, label: 'Degraded' }, images: ['registry.test:5000/shop/web:2@sha256:abc', 'side:1'] });
    const well: Member = { ...failingPod(web.id, 'a-well'), live: known({ state: { role: 'healthy', label: 'Ready' } }) };
    expect(draw(facts([{ ...web, live }, well, failingPod(web.id)]), []).node(web.id)).toMatchObject({ tone: 'error', lines: ['web:2 +1', 'CrashLoopBackOff'], count: '1/1', pods: [{ name: 'bad-1' }, { name: 'a-well' }] });
  });

  it('puts what is wrong first, and gives a colour to nothing else', () => {
    const bad = object('Deployment', 'bad', known(ready())), front = object('Ingress', 'front'), gone = beside('Service', 'gone', undefined, { state: 'absent', expected: true });
    const path = draw(facts([web, service, front, bad, failingPod(bad.id)], [gone]), [edge(service, web, 'selects'), edge(front, gone, 'routes')]);
    expect(path.rows).toEqual([[bad.id], [front.id, gone.id], [service.id, web.id]]);
    expect(path.lines.map(({ tone }) => tone)).toEqual([undefined, 'broken']);
    expect(path.broken).toBe(2);
    expect(pathLine(facts([service, front], [gone]) as ReleaseFacts)).toBe('1/1 ready · 1 Service · 1 missing');
  });

  it('is broken at a port that the Service does not have, and at a Service that picks nothing', () => {
    const front = object('Ingress', 'front'), idle = object('Service', 'idle', known({ state: { role: 'info', label: 'ClusterIP' }, endpoints: { ready: 0, notReady: 0 } }));
    const path = draw(facts([web, service, front, idle]), [{ ...edge(front, service, 'routes'), fault: 'Port 8081 missing' }, edge(service, web, 'selects')]);
    expect(path.node(front.id)).toMatchObject({ tone: 'error', lines: ['front', 'Port 8081 missing'] });
    expect(path.lines[0]).toMatchObject({ tone: 'broken' });
    expect(path.node(idle.id)).toMatchObject({ tone: 'attention', lines: ['No endpoints'] });
  });

  it('shows Pods of others behind a Service, and how old a read is that nobody follows', () => {
    const canary = { ...beside('Deployment', 'canary', 'edge/canary', known({ state: { role: 'attention', label: '0/1 ready here' } })) }, both = { ...service, live: known({ state: { role: 'info' as const, label: 'ClusterIP' }, endpoints: { ready: 1, notReady: 1 }, others: 1 }) };
    const config = object('ConfigMap', 'conf', known({ state: { role: 'info', label: 'Present' }, readAt: '2026-12-23T19:07:00Z' }));
    const path = draw(facts([web, both, config], [canary]), [edge(service, web, 'selects'), edge(service, canary, 'selects'), edge(web, config, 'needs')]);
    expect(path.node(canary.id)).toMatchObject({ lane: 'workload', of: 'edge/canary', tone: 'attention', lines: ['0/1 ready here'] });
    expect(path.node(service.id).lines).toEqual(['1/2 ready', '+1 Pod of others']);
    expect(path.node(config.id).lines).toEqual(['ConfigMap', 'Read 3\u00a0min ago']);
  });

  it('says nothing of a refused object but that nobody may read it, and leaves out what an uninstall took away', () => {
    const refused = object('Service', 'web', denied('get services/web in shop')), over = object('Deployment', 'old', absent);
    expect([...draw(facts([refused, over]), []).nodes.values()].map(({ id, tone, lines }) => [id, tone, lines])).toEqual([[refused.id, 'unknown', ['No access']]]);
  });

  it('has one card for each kind of what is well and has no entry, and lets out what a person looks at', () => {
    const quiet = Array.from({ length: 6 }, (_, i) => object('Deployment', `quiet-${i}`, known(ready()))), front = object('Ingress', 'front'), bad = object('Deployment', 'bad', known({ state: { role: 'error', label: 'Degraded 0/1' } }));
    const own = beside('Secret', 'own'), shared = beside('Secret', 'shared'), all = [web, service, front, bad, ...quiet];
    const edges = [edge(front, service, 'routes'), edge(service, web, 'selects'), edge(quiet[0]!, own, 'needs'), edge(quiet[0]!, shared, 'needs'), edge(web, shared, 'needs')];
    const path = draw(facts(all, [own, shared]), edges);
    expect(path.rows).toEqual([[bad.id], [front.id, service.id, web.id, shared.id], ['fold:workload:Deployment', own.id]]);
    expect(path.node('fold:workload:Deployment')).toMatchObject({ title: '6 Deployments', lines: ['All ready'] });
    const lost = known(ready()).value, old = (item: Member): Member => ({ ...item, live: { state: 'stale', since: '2026-12-23T19:09:00Z', value: lost } });
    expect(draw(facts([bad, ...quiet.map(old)]), []).node('fold:workload:Deployment')).toMatchObject({ tone: 'stale', lines: ['Was ready'] });
    expect(path.lines.map(({ from, to }) => `${from}>${to}`)).toContain('fold:workload:Deployment>Secret/shared');
    // A need comes out with the workload that has it.
    expect(draw(facts([...all, object('Deployment', 'one-more', known(ready()))], [own, shared]), edges, { selected: own.id }).rows).toContainEqual([quiet[0]!.id, own.id]);
    // Whoever needs what is missing is not well.
    const hurt = draw(facts([...all, object('Deployment', 'one-more', known(ready()))], [{ ...own, live: { state: 'absent', expected: true } }, shared]), edges);
    expect(hurt.node(quiet[0]!.id)).toBeDefined();
    // A list has all of them.
    expect(draw(facts(all, [own, shared]), edges, { whole: true }).nodes.size).toBe(all.length + 2);
  });

  it('has one card for many needs of one kind that the same workloads have', () => {
    const configs = Array.from({ length: 96 }, (_, i) => beside('ConfigMap', `conf-${i}`)), login = beside('Secret', 'login');
    const path = draw(facts([web], [...configs, login]), [...configs, login].map(item => edge(web, item, 'needs')));
    expect([...path.nodes.values()].map(({ title }) => title)).toEqual(['web', '96 ConfigMaps', 'login']);
    // It says how old the oldest read of them is.
    const read = (at: string, i: number) => object('ConfigMap', `own-${i}`, known({ state: { role: 'info', label: 'Present' }, readAt: at })), own = ['2026-12-23T19:09:50Z', '2026-12-23T19:05:00Z', '2026-12-23T19:08:00Z'].map(read);
    expect([...draw(facts([web, ...own]), own.map(item => edge(web, item, 'needs'))).nodes.values()].at(-1)).toMatchObject({ title: '3 ConfigMaps', lines: ['Read 5\u00a0min ago'] });
  });

  it('is broken at a needed Service that nothing answers for, of this release or of another', () => {
    const service = (name: string, ready: number, notReady: number, of?: string) => beside('Service', name, of, known({ state: { role: 'info', label: 'ClusterIP' }, endpoints: { ready, notReady } }));
    const none = service('db', 0, 0, 'data/postgres'), low = service('mq', 0, 2), well = service('mail', 1, 1), own = object('Service', 'cache', known({ state: { role: 'info', label: 'ClusterIP' }, endpoints: { ready: 0, notReady: 1 } }));
    const path = draw(facts([web, own], [none, low, well]), [none, low, well, own].map(item => edge(web, item, 'needs', true)));
    expect([none, low, own].map(({ id }) => [path.node(id).tone, path.node(id).state?.label])).toEqual([['error', 'No endpoints'], ['error', '0/2 ready'], ['error', '0/1 ready']]);
    expect(path.node(low.id).lines).toEqual(['Service', '0/2 ready']);
    expect(path.node(well.id)).toMatchObject({ lines: ['Service', '1/2 ready'] });
    expect(path.node(well.id).tone).toBeUndefined();
    expect(path.lines.map(({ tone }) => tone)).toEqual(['broken', 'broken', 'weak', 'broken']);
    expect(path.broken).toBe(3);
  });

  it('puts into one card only what is alike: nothing refused, unknown or of another release hides under what is well', () => {
    const present = known({ state: { role: 'info' as const, label: 'Present' } }), quiet = Array.from({ length: 7 }, (_, i) => object('Deployment', `quiet-${i}`, known(ready())));
    const own = Array.from({ length: 4 }, (_, i) => object('Secret', `own-${i}`, present)), refused = object('Secret', 'refused', denied('get secrets')), shared = beside('Secret', 'shared'), lent = beside('Service', 'lent', 'data/postgres', present);
    const taken = object('Secret', 'taken', known({ state: { role: 'attention', label: 'Other release' } })), needs = [...own, refused, shared, lent];
    const path = draw(facts([...quiet, ...own, refused, taken], [shared, lent]), [...needs.map((item, i) => edge(quiet[i % 6]!, item, 'needs')), edge(quiet[6]!, taken, 'needs')]);
    expect(path.rows).toEqual([[quiet[6]!.id, taken.id], ['fold:workload:Deployment', refused.id, 'fold:need:Secret', shared.id, lent.id]]);
    expect(path.node('fold:workload:Deployment').title).toBe('6 Deployments');
    expect(path.node('fold:need:Secret').title).toBe('4 Secrets');
    expect(path.node(refused.id).lines).toContain('No access');
    expect(path.node(shared.id).lines).toContain('Not read');
    // Several that nobody read are one card that says so.
    const many = Array.from({ length: 3 }, (_, i) => beside('Secret', `far-${i}`)), one = draw(facts([web], many), many.map(item => edge(web, item, 'needs')));
    expect([...one.nodes.values()].at(-1)).toMatchObject({ title: '3 Secrets', lines: ['Not read'] });
  });

  it('never puts a need whose read failed under the ones that are well', () => {
    const present = known({ state: { role: 'info' as const, label: 'Present' } }), own = Array.from({ length: 4 }, (_, i) => object('Secret', `own-${i}`, present));
    const quiet = Array.from({ length: 7 }, (_, i) => object('Deployment', `quiet-${i}`, known(ready())));
    for (const [word, live] of [['No answer', { state: 'unknown', reason: 'timeout', word: 'No answer' }], ['Login not accepted', { state: 'unknown', reason: 'expired', word: 'Login not accepted' }], ['Pending', known({ state: { role: 'progress', label: 'Pending' } })]] as const) {
      const bad = object('Secret', 'bad', live as Member['live']), needs = [...own, bad];
      for (const users of [[web], quiet]) {
        const path = draw(facts([...users, ...needs]), needs.map(item => edge(users[0]!, item, 'needs')));
        expect(path.node(bad.id)?.lines, word).toContain(word);
        expect([...path.nodes.values()].some(({ title }) => title === '4 Secrets'), word).toBe(true);
      }
    }
  });

  it('keeps the first screen of 500 objects small, with what fails on its own', () => {
    const many = Array.from({ length: 125 }, (_, i) => [object('Ingress', `app-${i}`), object('Service', `app-${i}`), object('Deployment', `app-${i}`, known(ready())), object('ConfigMap', `app-${i}`)]).flat();
    const edges = many.flatMap((item, i) => i % 4 ? [edge(many[i - 1]!, item, (['routes', 'selects', 'needs'] as const)[i % 4 - 1]!)] : []);
    const path = draw(facts([...many, failingPod('Deployment/app-7')]), edges);
    expect(path.rows).toEqual([['Ingress/app-7', 'Service/app-7', 'Deployment/app-7', 'ConfigMap/app-7'], ['fold:entry:Ingress', 'fold:service:Service', 'fold:workload:Deployment', 'fold:need:ConfigMap']]);
    expect(path.node('fold:entry:Ingress').title).toBe('124 Ingresses');
  });
});
