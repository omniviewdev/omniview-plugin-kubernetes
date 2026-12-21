import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, selectorOf } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { firstOf, selectorItems, type SelectorDetail } from '../detail/text';
import { bodyOf, count, isObject, objects, text, type Json } from '../object';

import { networkPolicyRow } from './row';

// The page of one NetworkPolicy: which Pods it applies to (its pod selector, and the Pods it finds, which the backend says: `../../network/`), what its policy types are, and each of its ingress and egress rules as one compact row: who the traffic is
// allowed from or to, and on which ports. A policy of a direction that has no rule allows nothing in that direction, and says so as a row. All of what is here is the object's own.

const NOTHING: Json = {};

/** A label selector in words, as `kubectl describe` writes one: `app=web`, `tier in (front, edge)`, `env`, `!debug`. */
export function selectorText(selector: SelectorDetail | undefined): string {
  const labels = Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => `${key}=${value}`);
  const expressions = (selector?.matchExpressions ?? []).map(({ key, operator, values }) => {
    const set = `(${(values ?? []).join(', ')})`;
    switch (operator) {
      case 'In':
        return `${key} in ${set}`;
      case 'NotIn':
        return `${key} notin ${set}`;
      case 'Exists':
        return key;
      case 'DoesNotExist':
        return `!${key}`;
      default:
        return `${key} ${operator} ${set}`;
    }
  });
  return [...labels, ...expressions].join(', ');
}

const everything = (selector: SelectorDetail | undefined): boolean => selector !== undefined && selectorText(selector) === '';

/** One side of a rule: the Pods and namespaces it names, or an address range. */
export type PolicyPeer =
  | { readonly kind: 'pods'; readonly pods: string; readonly namespaces: string | undefined }
  | { readonly kind: 'namespaces'; readonly namespaces: string }
  | { readonly kind: 'range'; readonly cidr: string; readonly except: readonly string[] };

export type PolicyPort = { readonly protocol: string; readonly port: string | undefined; readonly endPort: number | undefined };

export type PolicyRule = {
  /** Empty when the rule names no peer: it allows every source (or destination). */
  readonly peers: readonly PolicyPeer[];
  /** Empty when the rule names no port: it allows every port. */
  readonly ports: readonly PolicyPort[];
};

function peerOf(value: Json): PolicyPeer | undefined {
  if (isObject(value.ipBlock)) {
    const cidr = text(value.ipBlock.cidr);
    return cidr === undefined ? undefined : { kind: 'range', cidr, except: Array.isArray(value.ipBlock.except) ? value.ipBlock.except.filter((entry): entry is string => typeof entry === 'string') : [] };
  }

  const pods = selectorOf(value.podSelector);
  const namespaces = selectorOf(value.namespaceSelector);
  if (pods !== undefined) {
    return { kind: 'pods', pods: everything(pods) ? 'all Pods' : selectorText(pods), namespaces: namespaces === undefined ? undefined : everything(namespaces) ? 'all namespaces' : selectorText(namespaces) };
  }

  return namespaces === undefined ? undefined : { kind: 'namespaces', namespaces: everything(namespaces) ? 'all namespaces' : selectorText(namespaces) };
}

function portOf(value: Json): PolicyPort {
  const number = count(value.port);
  return { protocol: text(value.protocol) ?? 'TCP', port: number === undefined ? text(value.port) : String(number), endPort: count(value.endPort) };
}

/** The rules of one direction (`spec.ingress` with its `from`, `spec.egress` with its `to`) in the order the object holds them. */
export function policyRules(rules: unknown, side: 'from' | 'to'): readonly PolicyRule[] {
  return (objects(rules) ?? []).map((rule) => ({
    peers: (objects(rule[side]) ?? []).flatMap((peer) => peerOf(peer) ?? []),
    ports: (objects(rule.ports) ?? []).map(portOf),
  }));
}

const peerText = (peer: PolicyPeer): string => {
  switch (peer.kind) {
    case 'pods':
      return peer.namespaces === undefined ? `Pods ${peer.pods === 'all Pods' ? 'in this namespace' : peer.pods}` : `${peer.pods === 'all Pods' ? 'All Pods' : `Pods ${peer.pods}`} in ${peer.namespaces === 'all namespaces' ? 'any namespace' : `namespaces ${peer.namespaces}`}`;
    case 'namespaces':
      return peer.namespaces === 'all namespaces' ? 'Any namespace' : `Namespaces ${peer.namespaces}`;
    case 'range':
      return peer.except.length === 0 ? peer.cidr : `${peer.cidr} except ${peer.except.join(', ')}`;
  }
};

/** How many peers and ports a rule says before it says how many more: its ports are what restrict it, so they are the last thing it would drop without a word. */
const SHOWN_PEERS = 6;
const SHOWN_PORTS = 16;

const portText = ({ protocol, port, endPort }: PolicyPort): string =>
  port === undefined ? `${protocol} any port` : `${protocol} ${port}${endPort === undefined ? '' : `\u2013${endPort}`}`;

/** The row of a rule: who first (`From` or `To`, or the words for a rule that names nobody), the ports in the line under it. */
export function ruleRow(rule: PolicyRule, index: number, side: 'from' | 'to'): DetailListRow {
  const word = side === 'from' ? 'From' : 'To';
  return {
    id: `${side}-${index}`,
    title: { kind: 'text', text: rule.peers.length === 0 ? (side === 'from' ? 'From any source' : 'To any destination') : `${word} ${firstOf(rule.peers.map(peerText), SHOWN_PEERS, 'peers', '; ')}` },
    detail: rule.ports.length === 0 ? 'On every port' : `On ${firstOf(rule.ports.map(portText), SHOWN_PORTS, 'ports')}`,
  };
}

/** The policy types the object states, or those the API takes when it states none: Ingress always, and Egress when the policy has egress rules. */
export function policyTypes(types: unknown, hasEgress: boolean): readonly string[] {
  const stated = Array.isArray(types) ? types.filter((type): type is string => typeof type === 'string') : [];
  return stated.length === 0 ? ['Ingress', ...(hasEgress ? ['Egress'] : [])] : stated;
}

const denied = (side: 'from' | 'to'): DetailListRow =>
  side === 'from'
    ? { id: 'deny-from', title: { kind: 'text', text: 'Denies all ingress' }, detail: 'No rule allows traffic to the selected Pods.' }
    : { id: 'deny-to', title: { kind: 'text', text: 'Denies all egress' }, detail: 'No rule allows traffic from the selected Pods.' };

/** The rows of one direction, and how many rules the policy states there: a denial is a row and no rule, so the heading counts none. */
function rulesOf(types: readonly string[], direction: string, rules: unknown, side: 'from' | 'to'): { readonly rows: readonly DetailListRow[]; readonly count: number } {
  const parsed = policyRules(rules, side);
  if (parsed.length > 0) {
    return { rows: parsed.map((rule, index) => ruleRow(rule, index, side)), count: parsed.length };
  }

  return { rows: types.includes(direction) ? [denied(side)] : [], count: 0 };
}

export const networkPolicyOverview = overviewModel((host, resolve): KindOverview => {
  const row = networkPolicyRow(host);
  const body = bodyOf(host);
  const { metadata, spec } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : NOTHING;
  const meta = detailMeta(metadata);
  const selector = selectorOf(specification.podSelector);
  const items = selectorItems(selector);
  const types = policyTypes(specification.policyTypes, (objects(specification.egress) ?? []).length > 0);
  const ingress = rulesOf(types, 'Ingress', specification.ingress, 'from');
  const egress = rulesOf(types, 'Egress', specification.egress, 'to');
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      // The empty selector is the one that selects every Pod, which is what the API means by it and what a person must be told.
      items.length === 0 ? (selector === undefined ? undefined : textFact('selector', 'Pod selector', 'Every Pod in the namespace', { wide: true })) : tagsFact('selector', 'Pod selector', items, { wide: true }),
      textFact('types', 'Policy types', types.join(', ')),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    sections: presentSections(
      listOf('ingress', 'Ingress rules', ingress.rows, { count: ingress.count, priority: 24 }),
      listOf('egress', 'Egress rules', egress.rows, { count: egress.count, priority: 26 }),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
