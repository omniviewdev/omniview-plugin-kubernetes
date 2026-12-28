import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { conditionRows, type ConditionInput, notOk, type ConditionRow } from '../detail/conditions';
import { CONDITION_HEADINGS, conditionProblems, problemSection } from '../detail/problemSection';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta, type DetailMeta } from '../detail/object';
import { card, facts, listOf, overviewModel, presentSections, textFact, type KindOverview } from '../detail/overview';
import { bytesText } from '../fields';
import { count, flag, isObject, member, objects, text, type Json } from '../object';
import { quantityOf } from '../quantity';

import { nodeRow } from './row';

// The page of one Node: what it says of the object a record holds, from the mock's `OVERVIEW.Node` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the words are the
// mock's. The header's word is the list's (`nodeRow`), so the page and the row never disagree. The mock's `14 Pods · 62% CPU requested` needs the Pods on the Node, which the page has no read for: there
// is no summary.

/** The part of a Node that its page reads, beyond what its list reads (`./object.ts`). */
export type NodeDetail = {
  readonly metadata: DetailMeta;
  readonly unschedulable?: boolean | undefined;
  readonly info: {
    readonly kubeletVersion?: string | undefined;
    readonly osImage?: string | undefined;
    readonly containerRuntimeVersion?: string | undefined;
    readonly kernelVersion?: string | undefined;
  };
  /** The address of `status.addresses` of type InternalIP. */
  readonly internalIP?: string | undefined;
  /** Undefined when the object holds no list of conditions. */
  readonly conditions?: readonly ConditionInput[] | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function nodeDetail(host: HostRecord): NodeDetail {
  const body = host.record.body;
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const state = isObject(status) ? status : NOTHING;
  const info = isObject(state.nodeInfo) ? state.nodeInfo : NOTHING;
  return {
    metadata: detailMeta(metadata),
    unschedulable: isObject(spec) ? flag(spec.unschedulable) : undefined,
    info: {
      kubeletVersion: text(info.kubeletVersion),
      osImage: text(info.osImage),
      containerRuntimeVersion: text(info.containerRuntimeVersion),
      kernelVersion: text(info.kernelVersion),
    },
    internalIP: objects(state.addresses)?.flatMap((address) => (address.type === 'InternalIP' ? (text(address.address) ?? []) : []))[0],
    conditions: conditionInputs(state.conditions),
  };
}

const ROLE_PREFIX = 'node-role.kubernetes.io/';
const ZONE = 'topology.kubernetes.io/zone';
const INSTANCE_TYPE = 'node.kubernetes.io/instance-type';

/** What kubectl prints as `Roles:`: the part after the prefix of every label that has it, in the object's order. A Node with none says none. */
function rolesOf(labels: Readonly<Record<string, string>>): string | undefined {
  const roles = Object.keys(labels).filter((key) => key.startsWith(ROLE_PREFIX) && key.length > ROLE_PREFIX.length).map((key) => key.slice(ROLE_PREFIX.length));
  return roles.length === 0 ? undefined : roles.join(', ');
}

/** Each image the Node holds, by a tagged name where it has one (the other names are digests), with its size. */
function imageRows(images: readonly Json[]): readonly DetailListRow[] {
  return images.map((image, index) => {
    const names = Array.isArray(image.names) ? image.names.filter((name): name is string => typeof name === 'string') : [];
    const size = count(image.sizeBytes);
    return {
      id: `image-${index}`,
      title: { kind: 'text', text: names.filter((name) => !name.includes('@')).at(-1) ?? names[0] ?? 'Unnamed image', mono: true },
      ...(size === undefined ? {} : { meta: { kind: 'text', text: bytesText(size) } }),
    };
  });
}

/** The conditions that a check of a Node's pressure reads. */
const PRESSURES: ReadonlySet<string> = new Set(['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable']);

/** The checks whose findings say of a Node what the problems of its page say. */
const coveredChecks = (rows: readonly ConditionRow[]): readonly string[] => [
  ...new Set(rows.filter(notOk).flatMap(({ type }) => (type === 'Ready' ? ['kubernetes/node.not-ready'] : PRESSURES.has(type) ? ['kubernetes/node.pressure'] : []))),
];

export const nodeOverview = overviewModel((host): KindOverview => {
  const row = nodeRow(host);
  const { metadata, info, internalIP, conditions } = nodeDetail(host);
  const body = host.record.body;
  const status = member(body, 'status');
  const allocatable = member(status, 'allocatable');
  const cpu = quantityOf(text(member(allocatable, 'cpu')));
  const memory = quantityOf(text(member(allocatable, 'memory')));
  return {
    state: row.status,
    createdAt: row.createdAt,
    sections: presentSections(
      card('allocatable', 'Allocatable', [
        textFact('cpu', 'CPU', cpu === undefined ? undefined : String(Number(cpu.toFixed(3)))),
        textFact('memory', 'Memory', memory === undefined ? undefined : bytesText(memory)),
        textFact('pods', 'Pods', text(member(allocatable, 'pods'))),
      ], { priority: 20 }),
      listOf('images', 'Images', imageRows(objects(member(status, 'images')) ?? []), { priority: 60 }),
      problemSection(conditionProblems(conditionRows(conditions)), CONDITION_HEADINGS, undefined, coveredChecks(conditionRows(conditions))),
    ),
    details: facts(
      textFact('kubelet', 'Kubelet version', info.kubeletVersion),
      textFact('os', 'OS image', info.osImage, { wide: true }),
      textFact('runtime', 'Container runtime', info.containerRuntimeVersion),
      textFact('ip', 'Internal IP', internalIP, { mono: true }),
      textFact('roles', 'Roles', rolesOf(metadata.labels)),
      textFact('kernel', 'Kernel version', info.kernelVersion),
      textFact('zone', 'Zone', metadata.labels[ZONE]),
      textFact('instance', 'Instance type', metadata.labels[INSTANCE_TYPE]),
    ),
    conditions: conditionRows(conditions),
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});
