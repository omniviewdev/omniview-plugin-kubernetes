import { describe, expect, it } from 'vitest';

import { absent, denied, known, unknown, type Edge, type LiveObject, type Member, type Neighbour, type ReleaseFacts } from './facts';
import { pathLine, pathOf } from './path';

type Part = Pick<ReleaseFacts, 'connection' | 'release' | 'members' | 'neighbours' | 'routes'>;
const ready = (count = '1/1'): LiveObject => ({ state: { role: 'healthy', label: `Ready ${count}` }, replicas: { ready: 1, desired: 1 } });
const object = (kind: string, name: string, live: Member['live'] = known({ state: { role: 'info', label: 'Present' } })): Member =>
  ({ id: `${kind}/${name}`, ref: { group: { Deployment: 'apps', Ingress: 'networking.k8s.io' }[kind] ?? '', kind, name }, relation: 'manifest', live });
const beside = (kind: string, name: string, of?: string, live: Neighbour['live'] = unknown('Not read')): Neighbour => ({ ...object(kind, name), relation: 'neighbour', of, live }) as Neighbour;
const web = object('Deployment', 'web', known(ready())), service = object('Service', 'web', known({ state: { role: 'info', label: 'ClusterIP · 1/1 ready' }, endpoints: { ready: 1, notReady: 0 } }));
const edge = (from: Member | Neighbour, to: Member | Neighbour, kind: Edge['kind'], named?: boolean): Edge => ({ from: from.id, to: to.id, kind, named, field: 'field' });
const facts = (members: readonly Member[], neighbours: readonly Neighbour[] = []): Part => ({ connection: { id: 'work', label: 'work' }, release: { namespace: 'edge', name: 'web' }, members, neighbours, routes: [] });
const draw = (part: Part, edges: readonly Edge[]) => {
  const path = pathOf(part as ReleaseFacts, edges);
  return { ...path, node: (id: string) => path.nodes.find(node => node.id === id)! };
};

describe('the path of a release', () => {
  it('stands in four lanes, with a frame round what another release brings', () => {
    const front = beside('Ingress', 'front', 'edge/gateway', known({ state: { role: 'info', label: 'a.example' } })), db = beside('Service', 'db', 'data/postgres', known({ state: { role: 'info', label: 'ClusterIP' } })), login = beside('Secret', 'login');
    const path = draw(facts([web, service], [front, db, login]), [edge(front, service, 'routes'), edge(service, web, 'selects'), edge(web, db, 'needs', true), edge(web, login, 'needs')]);
    expect(path.lanes.map(({ label }) => label)).toEqual(['Entry', 'Services', 'Workloads', 'Needs']);
    expect([front, service, web, db, login].map(({ id }) => path.node(id).tier)).toEqual([0, 1, 2, 3, 3]);
    expect(path.groups.map(({ label }) => label)).toEqual(['gateway', 'data/postgres']);
    expect(path.node(front.id)).toMatchObject({ label: 'a.example', sublabel: 'front' });
    // Named by a text, not declared by a field.
    expect(path.edges.map(({ strength }) => strength)).toEqual(['strong', 'strong', 'weak', 'strong']);
    // Nobody read the Secret, so nothing is said of it.
    expect(path.node(login.id)).toMatchObject({ state: 'unknown' });
    expect(path.nodes.every(({ status }) => status === undefined)).toBe(true);
  });

  it('is drawn from a workload back to a Service of the same release, also in a circle', () => {
    const api = object('Deployment', 'api', known(ready())), apiService = object('Service', 'api');
    const path = draw(facts([web, api, service, apiService]), [edge(service, web, 'selects'), edge(apiService, api, 'selects'), edge(web, apiService, 'needs', true), edge(api, service, 'needs', true)]);
    expect(path.edges.map(({ role }) => role)).toEqual(['flow', 'flow', 'reference', 'reference']);
  });

  it('keeps two entries of the same host apart', () => {
    const host = known({ state: { role: 'info' as const, label: 'a.example' } }), own = object('Ingress', 'front', host), other = beside('Ingress', 'edge', 'edge/gateway', host);
    expect(draw(facts([own, service], [other]), [edge(own, service, 'routes'), edge(other, service, 'routes')]).nodes.filter(({ label }) => label === 'a.example').map(({ sublabel }) => sublabel)).toEqual(['front', 'edge']);
  });

  it('puts what is wrong first and gives a colour to nothing else', () => {
    const pod: Member = { id: 'pod', ref: { group: '', kind: 'Pod', name: 'bad-1' }, relation: 'controller', owner: 'Deployment/bad', live: known({ state: { role: 'error', label: 'CrashLoopBackOff' } }) };
    const bad = object('Deployment', 'bad', known({ ...ready(), state: { role: 'attention', label: 'Degraded' } })), front = object('Ingress', 'front'), gone = beside('Service', 'gone', undefined, { state: 'absent', expected: true });
    const path = draw(facts([web, service, front, bad, pod], [gone]), [edge(front, gone, 'routes'), edge(service, web, 'selects')]);
    expect(path.nodes.slice(0, 2).map(({ id }) => id).sort()).toEqual([bad.id, gone.id].sort());
    expect(path.node(bad.id).status?.label).toBe('CrashLoopBackOff');
    expect(path.edges[0]).toMatchObject({ status: { role: 'error' } });
    expect(path.edges[1]?.status).toBeUndefined();
    expect(pathLine(facts([service, front], [gone]) as ReleaseFacts)).toBe('1/1 ready · 1 Service · 1 missing');
  });

  it('says nothing of a refused object but that it is unknown, and leaves out what an uninstall took away', () => {
    const refused = object('Service', 'web', denied('get services/web in shop')), over = object('Deployment', 'old', absent);
    const path = draw(facts([refused, over]), []);
    expect(path.nodes.map(({ id, state, stateLabel }) => [id, state, stateLabel])).toEqual([[refused.id, 'unknown', 'No access']]);
  });

  it('keeps what is well and has no entry in one frame, and what fails or is entered outside of it', () => {
    const quiet = Array.from({ length: 6 }, (_, i) => object('Deployment', `quiet-${i}`, known(ready()))), front = object('Ingress', 'front'), bad = object('Deployment', 'bad', known({ state: { role: 'error', label: 'Degraded 0/1' } }));
    const own = beside('Secret', 'own'), shared = beside('Secret', 'shared');
    const connected = [edge(front, service, 'routes'), edge(service, web, 'selects'), edge(quiet[0]!, own, 'needs'), edge(quiet[0]!, shared, 'needs'), edge(web, shared, 'needs')];
    const path = draw(facts([web, service, front, bad, ...quiet], [own, shared]), connected);
    expect([...path.others].sort()).toEqual([own.id, ...quiet.map(({ id }) => id)].sort());
    // It is as unknown as the one outside.
    expect(path.node(own.id).status?.label).toBe('Unknown');
    // What a person looks at comes out, with what leads to it.
    expect(pathOf(facts([web, service, front, bad, ...quiet, object('Deployment', 'one-more', known(ready()))], [own, shared]) as ReleaseFacts, connected, own.id).others).toEqual(new Set([...quiet.slice(1).map(({ id }) => id), 'Deployment/one-more']));
    expect(draw(facts([web, service, front, bad, ...quiet.slice(1)], [own, shared]), connected).others.size).toBe(0);
  });

  it('has one card for each of 500 objects', () => {
    const many = Array.from({ length: 250 }, (_, i) => [object('Deployment', `app-${i}`, known(ready())), object('Service', `app-${i}`)]).flat();
    const path = draw(facts(many), many.flatMap((item, i) => i % 2 ? [edge(item, many[i - 1]!, 'selects')] : []));
    expect(new Set(path.nodes.map(({ id }) => id)).size).toBe(500);
    expect(new Set(path.edges.map(({ id }) => id)).size).toBe(250);
  });
});
