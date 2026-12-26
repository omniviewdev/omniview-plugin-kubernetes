import { describe, expect, it } from 'vitest';

import { denied, known, unknown, type LiveObject, type Member, type Neighbour, type PodsRead, type ReleaseFacts } from './facts';
import { lookAt, type Looked } from './looked';

const live = (uid: string, label = 'Ready'): Member['live'] => known({ uid, state: { role: 'healthy', label } } satisfies LiveObject);
const web = (state: Member['live']): Member => ({ id: 'web', ref: { group: 'apps', kind: 'Deployment', name: 'web' }, relation: 'manifest', live: state });
const pod = (state: Member['live']): Member => ({ id: 'pod', ref: { group: '', kind: 'Pod', name: 'web-1' }, relation: 'controller', owner: 'web', live: state });
const facts = (members: readonly Member[], more: Partial<ReleaseFacts> = {}): ReleaseFacts => ({ members, neighbours: [], traffic: known([]), pods: known({ total: 1, ready: 1, more: 0 } satisfies PodsRead), ...more }) as unknown as ReleaseFacts;
const through = (on: string, ...states: (ReleaseFacts | undefined)[]) => states.reduce<Looked | undefined>((kept, state) => lookAt(kept, state, on), undefined);
const labelOf = (looked: Looked | undefined) => looked?.object?.live.state === 'known' ? looked.object.live.value.state.label : undefined;

describe('what a person looks at', () => {
  it('stays with its last state when it is deleted, also after another one takes its name', () => {
    const gone = web({ state: 'absent', expected: true });
    for (const states of [[gone], [gone, web(live('b'))], [web(live('b'))]]) {
      const looked = through('web', facts([web(live('a', 'Ready 1/1'))]), ...states.map(item => facts([item])));
      expect([looked?.lost, labelOf(looked)]).toEqual(['Deleted', 'Ready 1/1']);
    }
  });

  it('is what is there now as soon as they look again', () => {
    expect(labelOf(lookAt(undefined, facts([web(live('b', 'New'))]), 'web'))).toBe('New');
    const looked = through('web', facts([web(live('a'))]), facts([web(live('b'))]));
    expect(lookAt(looked, facts([pod(live('p'))]), 'pod')?.lost).toBeUndefined();
    expect(lookAt(looked, facts([web(live('b'))]), undefined)).toBeUndefined();
  });

  it('is deleted only where the list is whole, and else is not listed', () => {
    const before = facts([web(live('a')), pod(live('p'))]), after = (pods: PodsRead) => facts([web(live('a'))], { pods: known(pods) });
    expect(through('pod', before, after({ total: 0, ready: 0, more: 0 }))?.lost).toBe('Deleted');
    expect(through('pod', before, after({ total: 30, ready: 30, more: 10 }))?.lost).toBe('Not listed');
    expect(through('pod', before, facts([web(live('a'))], { pods: denied('list pods') }))?.lost).toBe('Not listed');
    // It comes back into the list, or another one does.
    const hidden = through('pod', before, after({ total: 30, ready: 30, more: 10 }));
    expect(lookAt(hidden, before, 'pod')?.lost).toBeUndefined();
    expect(lookAt(hidden, facts([web(live('a')), pod(live('q'))]), 'pod')?.lost).toBe('Deleted');
  });

  it('is not deleted while nobody can say', () => {
    const before = facts([web(live('a'))]);
    for (const state of [undefined, facts([web(unknown('No answer'))]), facts([web(denied('get deployments'))]), facts([web({ state: 'stale', since: '', value: { uid: 'a', state: { role: 'healthy', label: 'Ready' } } })])]) expect(through('web', before, state)?.lost).toBeUndefined();
    // The answer comes back, with another one in its place.
    expect(through('web', before, facts([web(unknown('No answer'))]), facts([web(live('b'))]))?.lost).toBe('Deleted');
  });

  it('is a connection or an object of another release as well', () => {
    const edge = { from: 'front', to: 'web', kind: 'routes', field: 'spec.defaultBackend' } as const, front = { ...web(live('f')), id: 'front', relation: 'neighbour' } as Neighbour;
    const before = facts([web(live('a'))], { neighbours: [front], traffic: known([edge]) }), after = facts([web(live('a'))]);
    expect(through('front>web', before, after)).toMatchObject({ lost: 'Not listed', edge });
    expect(through('front', before, after)).toMatchObject({ lost: 'Not listed', object: front });
  });

  it('is the same answer for the same facts, so that a page comes to rest', () => {
    const state = facts([web(live('a'))]), looked = through('web', state);
    expect(lookAt(looked, facts([web(live('a'))]), 'web')).toBe(looked);
    const gone = facts([]), lost = lookAt(looked, gone, 'web');
    expect(lookAt(lost, gone, 'web')).toBe(lost);
  });
});
