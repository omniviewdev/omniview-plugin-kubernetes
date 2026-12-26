import { describe, expect, it } from 'vitest';

import { affectedIn } from '../affected';
import { mapOf, reasonOf, totalsOf, wordOf, type Affected, type Effect, type EffectKind } from './affecting';
import { valueOf } from './facts';
import type { ChangePlan, PlannedAction } from './operations';

const object = (kind: string, name: string, more: Record<string, unknown> = {}) => ({ apiVersion: { Service: 'v1', Ingress: 'networking.k8s.io/v1' }[kind] ?? 'apps/v1', kind, name, namespace: 'shop', ...more });
const web = object('Deployment', 'web', { id: 'web' }), edge = object('Ingress', 'edge', { claimedBy: 'edge/gateway' });
const body = (more: Record<string, unknown> = {}) => ({
  plan: 'P', totals: { restart: 2, target: 1, old: 1 }, moreEffects: 1, moreFollowers: 2, unreadObjects: ['hidden'], unread: [{ kind: 'CronJob', namespace: 'shop', state: 'denied', needs: 'list cronjobs' }],
  effects: [
    { kind: 'target', object: edge, by: ['old'], count: 1, field: 'spec.rules[0]', named: true }, { kind: 'restart', object: web, by: ['web'], count: 2, from: 2, to: 4, down: 1, field: 'spec.template', unsure: true },
    { kind: 'old', object: object('Deployment', 'reader', { id: 'reader' }), by: ['conf'], count: 1, field: 'envFrom' }, { kind: 'explodes', object: web, by: [], count: 1, field: 'x' },
  ],
  followers: [{ object: object('Service', 'web', { id: 'service' }), of: 'web', field: 'spec.selector' }, { object: edge, of: 'nobody', field: 'spec.rules[0]' }], ...more,
});
const answer = () => valueOf(affectedIn(body(), 'P')!)!;
const planned = (id: string, action: PlannedAction) => ({ id, ref: { group: '', kind: 'Service', name: id }, action, tried: true, fields: [], more: 0 });
const plan = { operation: 'upgrade', objects: [planned('web', 'change'), planned('old', 'delete'), planned('conf', 'change'), planned('calm', 'create'), planned('same', 'same')] } as unknown as ChangePlan;
const draw = (found: Affected) => mapOf(found, plan, 'shop/web');

describe('what a plan touches', () => {
  it('has a word of at most four for each effect, and says which field no rule knows', () => {
    const effect = (kind: EffectKind): Effect => ({ kind, object: { id: 'web', ref: { group: '', version: 'v1', kind: 'Service', name: 'web', namespace: 'shop' } }, by: ['web'], count: 1, field: 'spec.selector' });
    expect((['leads', 'fewer', 'back', 'entry', 'port', 'host', 'path', 'unreached', 'unscaled', 'idle'] as const).map(kind => wordOf(effect(kind)))).toEqual(['Leads to other Pods', 'Leads to fewer Pods', 'Gets its Pods back', 'Other entry', 'Other port', 'Loses a host', 'Loses a path', 'No longer reached', 'No longer scales', 'No longer runs']);
    expect(reasonOf({ id: 'web', why: 'rule', field: 'spec.ports', more: 2 })).toBe('No rule · spec.ports +2');
  });

  it('is taken only for the plan that was asked about, and only in kinds that the page knows', () => {
    expect(affectedIn(body(), 'another')).toBeUndefined();
    expect(affectedIn({ plan: 'P' }, 'P')).toBeUndefined();
    expect(answer().effects.map(({ kind }) => kind)).toEqual(['target', 'restart', 'old']);
    expect(answer().more).toBe(3);
  });

  it('is counted with the worst first', () => {
    expect(totalsOf(answer()).map(({ label }) => label)).toEqual(['1 loses its target', '1 keeps old config', '2 Pods restart']);
    expect(answer().effects.map(wordOf)).toEqual(['Loses its target', 'Restarts · 2 → 4 Pods', 'Keeps old config']);
  });

  it('goes from the change over the Pods to what depends on them, the worst first', () => {
    const map = draw(answer()), node = (id: string) => map.nodes.get(id)!, edge = 'other:networking.k8s.io/Ingress/shop/edge';
    expect(map.strands.map(({ cells }) => cells)).toEqual([
      { change: ['change:old'], pods: [], on: [`on:${edge}`] }, { change: ['change:conf'], pods: ['pods:reader'], on: [] }, { change: ['change:web'], pods: ['pods:web'], on: ['on:service'] }, { change: [], pods: [], on: ['on:unread:CronJob/shop'] },
    ]);
    // Only the text of a variable says that somebody loses the first one.
    expect(map.lines).toEqual([{ id: `change:old>on:${edge}`, tone: 'weak' }, { id: 'change:web>pods:web' }, { id: 'change:conf>pods:reader' }, { id: 'pods:web>on:service' }].map(line => expect.objectContaining(line)));
    expect(node(`on:${edge}`)).toMatchObject({ tone: 'error', of: 'edge/gateway', lines: ['Loses its target'] });
    expect(node('pods:reader')).toMatchObject({ tone: 'attention', lines: ['Keeps old config'] });
    expect(node('pods:web')).toMatchObject({ lines: ['Restarts · 2 → 4 Pods', 'At most 1 down', 'Not tried'] });
    expect(node('pods:web').tone).toBeUndefined();
    // Nobody could look, which is not the same as nobody is touched.
    expect(node('on:unread:CronJob/shop')).toMatchObject({ tone: 'unknown', lines: ['No access', 'In shop'] });
    expect(map.quiet).toBe(1);
  });

  it('counts as without effect only what somebody judged, and puts a Service without Pods behind them', () => {
    const service = object('Service', 'web', { id: 'service' }), found = valueOf(affectedIn(body({
      totals: { pods: 1, spare: 1, waits: 2, may: 1, renews: 1 }, notJudged: [{ id: 'calm', why: 'rule' }, { id: 'old', why: 'beyond' }], beyond: true, unread: [],
      effects: [{ kind: 'pods', object: service, by: ['web'], count: 1, field: 'spec.selector' }, { kind: 'spare', object: object('Service', 'api', { id: 'api' }), by: ['web'], count: 1, field: 'spec.selector' },
        { kind: 'waits', object: web, by: ['web'], count: 2, field: 'spec.updateStrategy.rollingUpdate.partition' }, { kind: 'may', object: web, by: ['web'], count: 1, field: 'spec.paused' }, { kind: 'renews', object: web, by: ['web'], count: 1, field: 'volumeMounts' }],
    }), 'P')!)!, map = draw(found);
    expect(found.effects.map(wordOf)).toEqual(['Loses its Pods', 'No spare Pod', '2 Pods held back', 'May restart', 'Updates by itself']);
    expect(totalsOf(found).map(({ label }) => label)).toEqual(['1 loses its Pods', '1 without a spare Pod', '1 may restart', '2 Pods wait', '1 updates by itself']);
    expect(map.nodes.get('on:service')).toMatchObject({ lane: 'on', tone: 'error' });
    expect(map.nodes.get('on:api')).toMatchObject({ lane: 'on', tone: 'attention' });
    // `conf` was judged. Of `calm` and `old` nobody can say it.
    expect(map.quiet).toBe(1);
    expect(found).toMatchObject({ beyond: true, notJudged: [{ id: 'calm', why: 'rule' }, { id: 'old', why: 'beyond' }] });
  });

  it('says of a change what it does to the first fields, and no value that is hidden', () => {
    const text = (value: string) => ({ masked: false, text: value }), field = (path: string, live: unknown, after: unknown) => ({ path, change: 'changes', live, after });
    const fields = [field('spec.template.spec.containers[web].image', text('shop/web:1'), text('shop/web:2')), field('data.password', { masked: true }, { masked: true }), field('spec.replicas', undefined, text('2')), { ...field('x', undefined, undefined), change: 'drift' }];
    const label = field('metadata.labels[helm.sh/chart]', text('web-1'), text('web-2'));
    const marked = { ...plan, objects: plan.objects.map(item => item.id === 'web' ? { ...item, fields: [label, fields[1], fields[0]] } : item) } as unknown as ChangePlan;
    expect(mapOf(answer(), marked, 'shop/web').nodes.get('change:web')?.lines).toEqual(['image 1 → 2', { text: 'password', hidden: true }, '+1 field']);
    const changed = { ...plan, objects: plan.objects.map(item => item.id === 'web' ? { ...item, fields, more: 3 } : item) } as unknown as ChangePlan;
    expect(mapOf(answer(), changed, 'shop/web').nodes.get('change:web')?.lines).toEqual(['image 1 → 2', { text: 'password', hidden: true }, '+4 fields']);
  });
});
