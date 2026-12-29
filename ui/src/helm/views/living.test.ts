import { describe, expect, it } from 'vitest';

import { recordedIn, outsideIn } from '../useLife';
import { known, valueOf, type Member, type ReleaseFacts, type Revision } from './facts';
import { drawnOf, firstOf, happenedOf, isAsking, isReady, notesOf, MOST, rangeFor, type Life, type Recorded } from './living';

// The case of a person whose release broke: a ConfigMap changed by kubectl, an upgrade five minutes later, and Pods that go missing two minutes after it.
const NOW = Date.parse('2026-12-26T14:40:00Z'), at = (time: string) => `2026-12-26T${time}Z`, ms = (time: string) => Date.parse(at(time)), micros = (time: string) => String(ms(time) * 1000);
const workload = (name: string, ready: number, desired: number, kind = 'Deployment') => ({ id: `apps/${kind}//${name}`, relation: 'manifest', ref: { group: 'apps', version: 'v1', kind, name }, live: known({ state: { label: '', role: 'healthy' }, replicas: { ready, desired } }) }) as unknown as Member;
const revision = (number: number, time: string, status = 'Superseded') => ({ number, status, at: at(time), chart: 'checkout', version: `1.${number}.0`, change: { state: 'absent' } }) as unknown as Revision;
const factsOf = (over: Partial<ReleaseFacts> = {}) => ({ now: at('14:40:00'), connection: {}, release: { namespace: 'shop', name: 'checkout' }, head: revision(7, '14:31:00', 'Deployed'), members: [workload('cache', 1, 1), workload('checkout', 1, 3)], revisions: { items: [revision(7, '14:31:00', 'Deployed'), revision(6, '09:04:00')], missing: [], omitted: 0 }, record: { firstDeployed: at('09:04:00') }, ...over }) as unknown as ReleaseFacts;
const version = (from: string, to: string, ready?: number, desired?: number) => ({ from: micros(from), to: to && micros(to), attributes: ready === undefined ? null : { readyReplicas: ready, desiredReplicas: desired } }) as never;
const population = (first: string, gaps: readonly { from: string; to: string }[] = []) => ({ population: { type: 't', scope: 's' }, firstObserved: first && micros(first), observedSince: '', gaps }) as never;
const checkout = recordedIn({ versions: [version('14:33:00', '', 1, 3), version('14:20:00', '14:33:00', 3, 3), version('13:50:00', '14:20:00', 3, 3)], next: '' }, population('13:50:00'), NOW);
const answer = { revision: 7, writes: [{ id: '/ConfigMap//conf', apiVersion: 'v1', kind: 'ConfigMap', name: 'conf', by: 'kubectl-patch', at: at('14:26:00'), fields: ['data.TIMEOUT'], moreFields: 0 }], moreWrites: 0, unread: 0, needs: [] };
const lifeOf = (over: Partial<Life> = {}): Life => ({ outside: outsideIn(answer, 7)!, recorded: new Map<string, Recorded>([['apps/Deployment//checkout', checkout]]), again: () => undefined, ...over });
const rowsOf = (facts: ReleaseFacts, life: Life, range = rangeFor(facts, NOW)) => drawnOf(facts, life, happenedOf(facts, life), range, NOW).rows;

describe('the life of a release', () => {
  it('has the answer without a press: the Pods that went missing, and all that happened around them', () => {
    const happened = happenedOf(factsOf(), lifeOf()), first = firstOf(happened, NOW - 3_600_000);
    expect([rangeFor(factsOf(), NOW), first?.what, first?.ref?.name]).toEqual(['1h', '1 of 3 ready', 'checkout']);
    expect(happened.map(({ what, detail, fields }) => [what, detail ?? fields?.[0]])).toEqual([['1 of 3 ready', 'Before 3 of 3 ready'], ['r7', 'Deployed'], ['kubectl-patch', 'data.TIMEOUT'], ['r6', 'Superseded']]);
  });

  it('has every lane, the range and the axis before the answers, and the same ones after them', () => {
    const early = lifeOf({ outside: { state: 'reading' }, recorded: 'reading' }), facts = factsOf(), some = lifeOf({ recorded: new Map() });
    const shape = (life: Life) => { const { rows, domain } = drawnOf(facts, life, happenedOf(facts, life), rangeFor(facts, NOW), NOW); return [domain, rows.map(({ id, label, value }) => [id, label, id === 'outside' ? '' : value])]; };
    for (const life of [some, lifeOf({ outside: { state: 'reading' } }), lifeOf(), lifeOf({ recorded: undefined })]) expect(shape(life)).toEqual(shape(early));
    expect([early, some, lifeOf({ outside: { state: 'reading' } })].map(life => isAsking(facts, life))).toEqual([true, true, true]);
    expect(isAsking(facts, lifeOf({ recorded: new Map(['cache', 'checkout'].map(name => [`apps/Deployment//${name}`, { state: 'failed' as const }])) }))).toBe(false);
    expect(isAsking(facts, lifeOf({ recorded: undefined }))).toBe(false);
  });

  it('begins with the release where that is younger than the range, and says once that Pods are missing', () => {
    const versions = [{ from: micros('14:38:00'), to: '', attributes: { readyReplicas: 2, desiredReplicas: 3, status: 'Partially ready', statusRole: 'attention' } }, version('14:20:00', '14:38:00', 3, 3)] as never;
    const facts = factsOf({ record: { firstDeployed: at('14:20:00') } as never, revisions: { items: [revision(1, '14:20:00', 'Deployed')], missing: [], omitted: 0 } }), life = lifeOf({ recorded: new Map([['apps/Deployment//checkout', recordedIn({ versions, next: '' }, population('13:00:00'), NOW)]]) });
    const { domain: [from, to], rows } = drawnOf(facts, life, happenedOf(facts, life), '1h', NOW);
    expect(to - from).toBeCloseTo(20.4, 5);
    expect(rows[2].spans?.map(({ label }) => label.split(' · ').slice(0, -1).join(' · '))).toEqual(['3 of 3 ready', '2 of 3 ready']);
  });

  it('draws one stretch for equal numbers, and a quiet gap where nobody recorded', () => {
    const rows = rowsOf(factsOf(), lifeOf(), '1h');
    expect(rows.map(({ label }) => label)).toEqual(['Revisions', 'cache', 'checkout', 'Changed outside', 'Cluster']);
    expect(rows[2].spans?.map(({ label, shape, tone }) => [label, shape, tone])).toEqual([['Not recorded', 'gap', 'muted'], [expect.stringContaining('3 of 3 ready'), 'bar', 'success'], [expect.stringContaining('1 of 3 ready'), 'bar', 'warning']]);
    expect(rows[1]).toMatchObject({ pending: true });
  });

  it('tells a rollout that does not go on, also while the old Pods stay', () => {
    const seen = (status: string, statusRole: string) => ({ readyReplicas: 3, desiredReplicas: 3, status, statusRole });
    const versions = [{ from: micros('14:36:00'), to: '', attributes: seen('Failed', 'error') }, { from: micros('14:31:00'), to: micros('14:36:00'), attributes: seen('Progressing', 'progress') }, { from: micros('14:00:00'), to: micros('14:31:00'), attributes: seen('Available', 'healthy') }] as never;
    const life = lifeOf({ recorded: new Map([['apps/Deployment//checkout', recordedIn({ versions, next: '' }, population('14:00:00'), NOW)]]) });
    expect(rowsOf(factsOf(), life, '1h')[2].spans?.map(({ tone, label }) => [tone, label.split(' · ').slice(0, 2).join(' · ')]).slice(1)).toEqual([['success', expect.stringMatching(/^3 of 3 ready/)], ['info', '3 of 3 ready · Progressing'], ['error', '3 of 3 ready · Failed']]);
    expect(firstOf(happenedOf(factsOf(), life), 0)?.what).toBe('3 of 3 ready · Failed');
  });

  it('is solid only where the host says what it recorded', () => {
    const bare = recordedIn({ versions: [version('14:00:00', '', 3, 3)], next: '' }, undefined, NOW), gap = recordedIn({ versions: [version('14:00:00', '', 3, 3)], next: '' }, population('13:00:00', [{ from: micros('14:10:00'), to: micros('14:12:00') }]), NOW);
    const spans = (recorded: Recorded) => rowsOf(factsOf(), lifeOf({ recorded: new Map([['apps/Deployment//checkout', recorded]]) }), '1h')[2].spans;
    expect(spans(bare)?.at(-1)).toMatchObject({ shape: 'hatch', label: expect.stringContaining('Not recorded throughout') });
    expect(spans(gap)?.map(({ label }) => label.split(' · ')[0])).toEqual(['3 of 3 ready', 'Not recorded', '3 of 3 ready']);
  });

  it('knows nothing of the time before a page that is not all, and of Pods that nobody counted', () => {
    const cut = recordedIn({ versions: [version('14:00:00', '')], next: 'more' }, population('10:00:00'), NOW);
    expect(cut).toMatchObject({ since: ms('14:00:00'), stretches: [{ ready: undefined }] });
    expect(rowsOf(factsOf(), lifeOf({ recorded: new Map([['apps/Deployment//checkout', cut]]) }), '1h')[2].spans?.at(-1)).toMatchObject({ tone: 'muted', label: expect.stringContaining('Unknown') });
  });

  it('has no row for what it does not have, and never says that nothing changed', () => {
    const none = { ...answer, writes: [] };
    expect(rowsOf(factsOf(), lifeOf({ recorded: undefined, outside: outsideIn(none, 7)! }))).toMatchObject([{ label: 'Revisions' }, { spans: [{ label: 'Not recorded', shape: 'gap' }] }, { spans: [{ label: 'Not recorded' }] }, { label: 'Changed outside', value: 'No trace', marks: [] }, { label: 'Cluster', marks: [] }]);
    expect(rowsOf(factsOf(), lifeOf({ recorded: undefined, outside: { state: 'denied', needs: 'x' } })).at(-2)).toMatchObject({ label: 'Changed outside', value: 'No access' });
    expect(notesOf(lifeOf({ outside: outsideIn({ ...answer, unread: 2, missing: 1, moreWrites: 1300 }, 7)! }))).toEqual(['2 not read', '1 missing', expect.stringMatching(/more$/)]);
    expect(rowsOf(factsOf(), lifeOf({ recorded: undefined, outside: outsideIn({ ...none, unread: 2 }, 7)! })).at(-2)).toMatchObject({ label: 'Changed outside', value: '2 not read', marks: [] });
    expect(rowsOf(factsOf(), lifeOf({ outside: outsideIn({ ...answer, writes: [{ ...answer.writes[0], at: undefined }] }, 7)! })).at(-2)).toMatchObject({ value: '1 no time', marks: [] });
  });

  it('keeps what the cluster wrote apart, and out of the changes since a revision', () => {
    const [write] = answer.writes, writes = [{ ...write, by: 'omniview-kubernetes', at: at('14:20:00') }, { ...write, by: 'kube-controller-manager', at: at('14:10:00'), cluster: true }];
    const life = lifeOf({ outside: outsideIn({ ...answer, writes }, 7)! }), happened = happenedOf(factsOf(), life);
    expect(rowsOf(factsOf(), life).slice(-2)).toMatchObject([{ label: 'Changed outside', marks: [{ label: expect.stringContaining('Omniview') }] }, { label: 'Cluster', marks: [{ tone: 'muted' }] }]);
    expect(happened.map(({ what }) => what)).toEqual(['1 of 3 ready', 'r7', 'Omniview', 'Cluster', 'r6']);
    const only = lifeOf({ outside: outsideIn({ ...answer, writes: writes.slice(1) }, 7)! });
    expect(rowsOf(factsOf(), only).at(-2)).toMatchObject({ value: 'No trace', valueTip: 'Upgrades erase traces' });
  });

  it('takes the time of a revision from the cluster, and not from the clock of who ran Helm', () => {
    const facts = factsOf({ revisions: { items: [revision(7, '14:34:00', 'Deployed'), revision(6, '09:04:00')], missing: [], omitted: 0 } });
    // The record of r6 is hours younger than r6 itself: it came back from a backup.
    const life = lifeOf({ outside: outsideIn({ ...answer, writes: [], stored: [{ revision: 7, at: at('14:32:00') }, { revision: 6, at: at('13:00:00') }] }, 7)! });
    expect(happenedOf(facts, life).filter(({ revision }) => revision).map(({ at }) => at)).toEqual([ms('14:32:00'), ms('09:04:00')]);
  });

  it('lists a change without a time that can be true at the end, with who and what', () => {
    const life = lifeOf({ outside: outsideIn({ ...answer, writes: [{ ...answer.writes[0], at: undefined }] }, 7)! }), happened = happenedOf(factsOf(), life);
    expect(happened.at(-1)).toMatchObject({ what: 'kubectl-patch', at: -Infinity });
    expect([rangeFor(factsOf(), NOW), firstOf(happened, -Infinity)?.what]).toEqual(['1h', '1 of 3 ready']);
  });

  it('says that a healthy release is ready, and takes the way up of its install for no break', () => {
    const facts = factsOf({ members: [workload('checkout', 3, 3)], record: { firstDeployed: at('14:00:00') } as never, revisions: { items: [revision(1, '14:00:00', 'Deployed')], missing: [], omitted: 0 } });
    const upOf = (first: string, last: number) => recordedIn({ versions: [version('14:00:20', '', last, 3), version('14:00:00', '14:00:20', 0, 3)], next: '' }, population(first), NOW, ms('14:00:00'));
    const livesWith = (recorded: Recorded) => lifeOf({ outside: outsideIn({ ...answer, writes: [] }, 7)!, recorded: new Map([['apps/Deployment//checkout', recorded]]) });
    const well = livesWith(upOf('13:00:00', 3));
    expect(isReady(facts)).toBe(true);
    expect(rowsOf(facts, well)[1].spans?.map(({ tone }) => tone)).toEqual(['info', 'success']);
    const bound = lifeOf({ outside: outsideIn({ ...answer, writes: [{ ...answer.writes[0], cluster: true, at: at('14:00:03') }] }, 7)!, recorded: new Map() });
    expect(firstOf(happenedOf(facts, bound), 0, true)?.what).toBe('r1');
    expect(happenedOf(facts, well).map(({ what }) => what)).toEqual(['r1']);
    // All Pods can be there while a rollout failed.
    const stuck = workload('checkout', 3, 3), failed = { ...stuck, live: known({ ...valueOf(stuck.live)!, state: { label: 'Rollout failed', role: 'error' } }) } as unknown as Member;
    expect(isReady({ ...facts, members: [failed] })).toBe(false);
    // One that hangs is a break once Helm waits no more, also where it came up in the end.
    const hung = (after: string) => recordedIn({ versions: [version(after, '', 3, 3), version('14:00:00', after, 0, 3)], next: '' }, population('13:00:00'), NOW, ms('14:00:00'));
    expect(happenedOf(facts, livesWith(hung('14:09:00'))).map(({ what }) => what)).toEqual(['r1']);
    expect(happenedOf(facts, livesWith(hung('14:25:00'))).find(({ drop }) => drop)).toMatchObject({ at: ms('14:10:00'), what: '0 of 3 ready', detail: 'Not ready after 10 min' });
    expect(rowsOf(facts, livesWith(hung('14:25:00')))[1].spans?.map(({ tone }) => tone)).toEqual(['info', 'error', 'success']);
    const none = recordedIn({ versions: [version('14:00:00', '', 0, 0)], next: '' }, population('13:00:00'), NOW, ms('14:00:00'));
    expect(happenedOf(facts, livesWith(none)).map(({ what }) => what)).toEqual(['r1']);
    // An install that never came up is one, and one whose beginning nobody recorded says so.
    expect(happenedOf(facts, livesWith(upOf('13:00:00', 1))).some(({ drop }) => drop)).toBe(true);
    expect(happenedOf(facts, livesWith(upOf('14:00:10', 3))).map(({ what }) => what)).toContain('0 of 3 ready');
    expect(isReady(factsOf())).toBe(false);
  });

  it('gives a revision and a write of the same second one time, as nobody knows which came first', () => {
    const facts = factsOf({ revisions: { items: [revision(7, '14:31:00.700', 'Deployed')], missing: [], omitted: 0 } }), life = lifeOf({ outside: outsideIn({ ...answer, writes: [{ ...answer.writes[0], at: at('14:31:00') }] }, 7)! });
    expect(happenedOf(facts, life).filter(({ at }) => at === ms('14:31:00')).map(({ what }) => what).sort()).toEqual(['kubectl-patch', 'r7']);
  });

  it('has the Pods that went missing while nothing was recorded, and says so', () => {
    const gone = recordedIn({ versions: [version('14:33:00', '', 0, 3), version('13:50:00', '14:10:00', 3, 3)], next: '' }, population('13:50:00', [{ from: micros('14:10:00'), to: micros('14:33:00') }]), NOW);
    expect(firstOf(happenedOf(factsOf(), lifeOf({ recorded: new Map([['apps/Deployment//checkout', gone]]) })), ms('13:40:00'))).toMatchObject({ what: '0 of 3 ready', detail: 'Not recorded before' });
    const back = recordedIn({ versions: [version('14:33:00', '', 3, 3), version('13:50:00', '14:10:00', 0, 3)], next: '' }, population('13:50:00'), NOW);
    expect(happenedOf(factsOf(), lifeOf({ recorded: new Map([['apps/Deployment//checkout', back]]) })).filter(({ at }) => at === ms('14:33:00'))).toEqual([]);
  });

  it('leaves out what had the same names before the release began', () => {
    const versions = [version('14:21:00', '', 3, 3), version('14:05:00', '14:10:00', 0, 3), version('13:50:00', '14:05:00', 3, 3)];
    const now = recordedIn({ versions, next: '' }, population('13:50:00', [{ from: micros('14:10:00'), to: micros('14:21:00') }]), NOW, ms('14:20:00'));
    expect(now).toMatchObject({ stretches: [{ from: ms('14:21:00'), ready: 3 }], since: ms('14:20:00'), gaps: [{ from: ms('14:20:00'), to: ms('14:21:00') }] });
  });

  it('is about the revision that was asked for', () => {
    expect(outsideIn(answer, 6)).toBeUndefined();
    expect(valueOf(outsideIn(answer, 7)!)?.writes[0]?.ref).toMatchObject({ kind: 'ConfigMap', group: '', version: 'v1' });
  });

  it('makes one mark of what stands too close, and draws at most ten workloads', () => {
    const writes = ['14:26:00', '14:26:10', '14:26:20'].map((time, index) => ({ ...answer.writes[0], by: `tool-${index}`, at: at(time) }));
    const marks = rowsOf(factsOf(), lifeOf({ outside: outsideIn({ ...answer, writes }, 7)! }), '1h').at(-2)?.marks;
    expect(marks).toHaveLength(1);
    expect(marks?.[0].label).toMatch(/^3 changes /);
    const many = factsOf({ members: Array.from({ length: 32 }, (_, index) => workload(`w-${index}`, index === 31 ? 0 : 1, 1)) });
    const drawn = drawnOf(many, lifeOf(), happenedOf(many, lifeOf()), '1h', NOW);
    expect([drawn.rows.length, drawn.rows[1].label, drawn.more]).toEqual([MOST + 3, 'w-31', 22]);
  });
});
