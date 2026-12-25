import type { TagItem } from '@omniviewdev/kit';
import type { DetailKvRow } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { podSpecModel } from '../../podspec/model';
import type { PodSpecDetail } from '../../podspec/object';
import { conditionRows, type ConditionInput } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta, podTemplateOf, selectorOf, templateSpecOf, statusBehind, strategyOf, type DetailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact } from '../detail/provenance';
import { selectorItems, strategyText, UPDATE_NOT_OBSERVED, type SelectorDetail, type StrategyDetail } from '../detail/text';
import { count, isObject, type Json } from '../object';

import { daemonSetRow, type DaemonSetRow } from './row';

// The page of one DaemonSet: what it says of the object a record holds, from the mock's `OVERVIEW.DaemonSet` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the
// words are the mock's. The header's word is the list's (`daemonSetRow`), so the page and the row never disagree about what state the DaemonSet is in. The template's containers and volumes are drawn as a Pod's are (`../../podspec/`); the related Pods
// are not here: the status file of K2c-1 says what each needs.

/** The part of a DaemonSet that its page reads, beyond what its list reads (`./object.ts`). */
export type DaemonSetDetail = {
  readonly metadata: DetailMeta;
  readonly spec: {
    /** What the Pod template says: its containers and volumes. */
    readonly template: PodSpecDetail;
    readonly strategy?: StrategyDetail | undefined;
    readonly selector?: SelectorDetail | undefined;
    /** The service account of the Pods it makes, from the template. */
    readonly serviceAccountName?: string | undefined;
    /** The labels a Node must carry to take a Pod, from the template. Undefined when the template states none. */
    readonly nodeSelector?: Readonly<Record<string, string>> | undefined;
  };
  /** Undefined when the object holds no status at all. */
  readonly status?: { readonly numberMisscheduled?: number | undefined; readonly observedGeneration?: number | undefined; readonly conditions?: readonly ConditionInput[] | undefined } | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function daemonSetDetail(host: HostRecord): DaemonSetDetail {
  const body = host.record.body;
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : {};
  const template = podTemplateOf(specification);
  return {
    metadata: detailMeta(metadata),
    spec: {
      template: templateSpecOf(specification),
      strategy: strategyOf(specification.updateStrategy),
      selector: selectorOf(specification.selector),
      serviceAccountName: template.serviceAccountName,
      nodeSelector: template.nodeSelector,
    },
    status: isObject(status) ? { numberMisscheduled: count(status.numberMisscheduled), observedGeneration: count(status.observedGeneration), conditions: conditionInputs(status.conditions) } : undefined,
  };
}

const EVERY_NODE = 'All nodes';

/** The Node selector as the mock says it: the labels a Node must carry as chips, and `All nodes` for a DaemonSet that asks for none (it then runs one Pod on every node). */
function nodeSelectorFact(labels: Readonly<Record<string, string>> | undefined): DetailKvRow | undefined {
  const items: readonly TagItem[] = Object.entries(labels ?? {}).map(([key, value]) => ({ key, value }));
  return items.length === 0 ? textFact('nodeSelector', 'Node selector', EVERY_NODE) : tagsFact('nodeSelector', 'Node selector', items);
}

/**
 * The Nodes row of the Details card, which was the line that led the first screen (design 12 FS1): `3/3 ready · 3 up to date`, without the state (the chip says it). The API never omits the two counts of the ratio, so a DaemonSet that
 * lacks either has no row; `updatedNumberScheduled` it omits for none, so an absent one is zero (the list says the same, `./row.ts`). A status that describes an older spec than the object holds
 * (`behind`: `statusBehind`) says no count of Pods up to date, which would be against the older template.
 */
function nodesOf({ desired, ready, updated }: DaemonSetRow, behind: boolean): string | undefined {
  return desired === undefined || ready === undefined || updated === undefined ? undefined : `${ready}/${desired} ready · ${behind ? UPDATE_NOT_OBSERVED : `${updated} up to date`}`;
}

export const daemonSetOverview = overviewModel((host, resolve): KindOverview => {
  const row = daemonSetRow(host);
  const { metadata, spec, status } = daemonSetDetail(host);
  const account = spec.serviceAccountName;
  const misscheduled = status?.numberMisscheduled;
  return {
    state: row.status,
    createdAt: row.createdAt,
    template: podSpecModel(spec.template, metadata.namespace, host.addressKey),
    details: facts(
      textFact('nodes', 'Nodes', nodesOf(row, statusBehind(metadata.generation, status?.observedGeneration))),
      nodeSelectorFact(spec.nodeSelector),
      textFact('strategy', 'Update strategy', strategyText(spec.strategy), { wide: true }),
      textFact('misscheduled', 'Misscheduled', misscheduled === undefined || misscheduled <= 0 ? undefined : String(misscheduled)),
      refFact('serviceAccount', 'Service account', account === undefined ? undefined : { kind: 'ServiceAccount', name: account, namespace: metadata.namespace }, { text: account, resolve }),
      helmReleaseFact(metadata),
      tagsFact('selector', 'Selector', selectorItems(spec.selector), { wide: true }),
    ),
    conditions: conditionRows(status?.conditions),
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});

/** The counts of a DaemonSet's status that are its pods: the nodes that run one of them and are meant to (`currentNumberScheduled`), and the nodes that run one and are not (`numberMisscheduled`). Forward port reads the same counts for the pods it can reach (`./definition.ts`). */
export const daemonSetPodCounts = ['currentNumberScheduled', 'numberMisscheduled'] as const;
