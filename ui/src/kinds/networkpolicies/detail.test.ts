import { describe, expect, it } from 'vitest';

import type { OverviewList } from '../detail/overview';
import { rowOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { networkPolicyDefinition } from './definition';
import { networkPolicyOverview, policyRules, policyTypes, ruleRow, selectorText } from './detail';

// The page of a NetworkPolicy, held to a policy as a cluster serves it: the pod selector, the policy types, and each rule as one compact row (who the traffic is allowed from or to, and on which ports). A direction the policy covers with no rule denies all of
// it, and says so as a row.

const record = (object: unknown) => hostRecord(object, undefined, networkPolicyDefinition.type);
const policy = (spec: unknown) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'p', namespace: 'shop' }, spec });
const section = (object: unknown, id: string) => networkPolicyOverview(record(object)).sections?.find((candidate): candidate is OverviewList => candidate.kind === 'list' && candidate.id === id);
const lines = (object: unknown, id: string) => section(object, id)?.rows.map((row) => [row.title.kind === 'text' ? row.title.text : '?', row.detail]);

describe('a label selector in words', () => {
  it('writes labels as key=value and each expression the way kubectl does', () => {
    expect(selectorText({ matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['front', 'edge'] }, { key: 'env', operator: 'NotIn', values: ['dev'] }, { key: 'canary', operator: 'Exists' }, { key: 'debug', operator: 'DoesNotExist' }] })).toBe(
      'app=web, tier in (front, edge), env notin (dev), canary, !debug',
    );
    expect(selectorText({})).toBe('');
  });
});

describe('the rules of a policy', () => {
  const INGRESS = [
    {
      from: [
        { podSelector: { matchLabels: { role: 'frontend' } } },
        { namespaceSelector: { matchLabels: { team: 'a' } }, podSelector: { matchLabels: { role: 'client' } } },
        { namespaceSelector: {} },
        { podSelector: {} },
        { ipBlock: { cidr: '10.0.0.0/16', except: ['10.0.1.0/24', '10.0.2.0/24'] } },
      ],
      ports: [{ protocol: 'TCP', port: 80 }, { port: 8080, endPort: 8090 }, { protocol: 'UDP', port: 'dns' }, { protocol: 'SCTP' }],
    },
    {},
  ];

  it('are one row for each: who first, in the words of what the peer names, then the ports under it', () => {
    expect(lines(policy({ policyTypes: ['Ingress'], ingress: INGRESS }), 'ingress')).toEqual([
      ['From Pods role=frontend; Pods role=client in namespaces team=a; Any namespace; Pods in this namespace; 10.0.0.0/16 except 10.0.1.0/24, 10.0.2.0/24', 'On TCP 80, TCP 8080\u20138090, UDP dns, SCTP any port'],
      ['From any source', 'On every port'],
    ]);
  });

  it('say the destination of an egress rule with To, and a rule with no peer as any destination', () => {
    expect(lines(policy({ policyTypes: ['Egress'], egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ protocol: 'UDP', port: 53 }] }, { ports: [{ port: 443 }] }] }), 'egress')).toEqual([
      ['To 0.0.0.0/0', 'On UDP 53'],
      ['To any destination', 'On TCP 443'],
    ]);
  });

  it('read a peer and a port only when they have the shape the API gives', () => {
    const rule = policyRules([{ from: [{ ipBlock: {} }, { nothing: true }, 5], ports: [{ protocol: 'TCP', port: 1.5 }, 'x'] }], 'from')[0];
    expect(rule?.peers).toEqual([]);
    expect(rule && ruleRow(rule, 0, 'from').title).toEqual({ kind: 'text', text: 'From any source' });
  });

  it('are a denial, said as a row, for a direction the policy covers and has no rule for', () => {
    expect(lines(policy({ podSelector: {}, policyTypes: ['Ingress', 'Egress'] }), 'ingress')).toEqual([['Denies all ingress', 'No rule allows traffic to the selected Pods.']]);
    expect(lines(policy({ podSelector: {}, policyTypes: ['Ingress', 'Egress'] }), 'egress')).toEqual([['Denies all egress', 'No rule allows traffic from the selected Pods.']]);
    expect(section(policy({ podSelector: {}, policyTypes: ['Ingress'] }), 'ingress')?.count).toBe(0);
    expect(section(policy({ policyTypes: ['Ingress'], ingress: INGRESS }), 'ingress')?.count).toBe(2);
  });

  it('are not drawn for a direction the policy does not cover', () => {
    expect(section(policy({ podSelector: {}, policyTypes: ['Ingress'] }), 'egress')).toBeUndefined();
  });

  it('take the policy types the API takes when the object states none: Ingress, and Egress when it has egress rules', () => {
    expect(policyTypes(undefined, false)).toEqual(['Ingress']);
    expect(policyTypes([], true)).toEqual(['Ingress', 'Egress']);
    expect(policyTypes(['Egress'], false)).toEqual(['Egress']);
    expect(section(policy({ podSelector: {} }), 'ingress')?.rows[0]?.id).toBe('deny-from');
    expect(section(policy({ podSelector: {} }), 'egress')).toBeUndefined();
  });
});

describe('the Details of a policy', () => {
  it('say the pod selector as chips, and the empty selector as the words for every Pod: it is the one that selects them all', () => {
    const chips = networkPolicyOverview(record(policy({ podSelector: { matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['front'] }] } }))).details.find((fact) => fact.id === 'selector')?.cell;
    expect(chips).toEqual({ kind: 'tags', items: [{ text: 'app', value: 'web' }, { text: 'tier In (front)' }] });
    expect(rowOf(networkPolicyOverview(record(policy({ podSelector: {} }))), 'Pod selector')).toBe('Every Pod in the namespace');
    expect(rowOf(networkPolicyOverview(record(policy({ policyTypes: ['Ingress', 'Egress'], podSelector: {} }))), 'Policy types')).toBe('Ingress, Egress');
  });

  it('say nothing of a selector the object does not hold', () => {
    expect(rowOf(networkPolicyOverview(record(policy({}))), 'Pod selector')).toBeUndefined();
  });
});
