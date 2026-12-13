import type { PanelSessionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it } from 'vitest';

import { logsCard } from './card';

// What the plugin adds to the card of a Logs session it opened (`panel.sessions.logs.card`): the host draws the kind, the resource as a link, the sources the session streams and the state; the plugin says where
// the resource is. One card serves every session the plugin opens, a Pod's and a workload's, and tells them apart by the page of the resource, which the session carries in its route. The card is a function of
// the session the host hands it, which carries the connection as its scope and the resource's route.

const session = (over: Partial<PanelSessionV1> = {}): PanelSessionV1 => ({
  id: 's-1',
  tool: 'logs',
  title: 'cart-api',
  scope: 'kind-a',
  state: 'running',
  since: 0,
  cause: '',
  route: { page: 'pod', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
  ...over,
});

const workload = (page: string) => session({ route: { page, connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } } });

describe('logsCard: the session of a Pod', () => {
  it('says the connection and the namespace, and nothing of its containers: the host says the sources the session streams', () => {
    expect(logsCard(session())).toEqual({
      facts: [
        ['Connection', 'kind-a'],
        ['Namespace', 'checkout'],
      ],
    });
  });

  it('leaves out what it does not know: a session whose resource has no namespace, or that has no connection, says nothing of it', () => {
    expect(logsCard(session({ route: undefined, scope: '' })).facts).toEqual([]);
    expect(logsCard(session({ scope: '' })).facts).toEqual([['Namespace', 'checkout']]);
  });

  it('says nothing else: the kind, the link and the state are the host\'s', () => {
    expect(Object.keys(logsCard(session()))).toEqual(['facts']);
  });
});

describe('logsCard: the session of a workload', () => {
  it.each([
    ['deployment', 'Deployment'],
    ['statefulset', 'StatefulSet'],
    ['daemonset', 'DaemonSet'],
    ['replicaset', 'ReplicaSet'],
    ['job', 'Job'],
  ])('says the connection, the namespace and the Kind of the page %s: %s', (page, kind) => {
    expect(logsCard(workload(page))).toEqual({
      facts: [
        ['Connection', 'kind-a'],
        ['Namespace', 'checkout'],
        ['Kind', kind],
      ],
    });
  });

  it('says no Kind for a page that is not one of the plugin\'s kinds, and no more than it knows', () => {
    expect(logsCard(workload('somewhere')).facts).toEqual([
      ['Connection', 'kind-a'],
      ['Namespace', 'checkout'],
    ]);
  });

  it('leaves out what it does not know: a session with no connection says none, and one with no route says neither a namespace nor a Kind', () => {
    expect(logsCard({ ...workload('deployment'), scope: '' }).facts).toEqual([
      ['Namespace', 'checkout'],
      ['Kind', 'Deployment'],
    ]);
    expect(logsCard(session({ route: undefined })).facts).toEqual([['Connection', 'kind-a']]);
  });

  it('says nothing else: the kind of session, the link and the state are the host\'s', () => {
    expect(Object.keys(logsCard(workload('job')))).toEqual(['facts']);
  });
});
