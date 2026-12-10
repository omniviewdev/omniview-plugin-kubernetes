import type { StatusSummaryItem } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import { podSpecModel } from '../../podspec/model';
import type { PodSpecDetail } from '../../podspec/object';
import type { KindCommands } from '../definition';
import { conditionRows, type ConditionInput } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, controllerOf, detailMeta, podTemplateOf, selectorOf, templateSpecOf, type DetailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { selectorItems, type SelectorDetail } from '../detail/text';
import { bodyOf, isObject, type Json } from '../object';

import { replicaSetRow, type ReplicaSetRow } from './row';

// The page of one ReplicaSet: what it says of the object a record holds, from the mock's `OVERVIEW.ReplicaSet` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the
// words are the mock's. The header's word is the list's (`replicaSetRow`), so the page and the row never disagree about what state the ReplicaSet is in. The template's containers and volumes are drawn as a Pod's are (`../../podspec/`); the related
// Pods are not here: the status file of K2c-1 says what each needs.

/** The part of a ReplicaSet that its page reads, beyond what its list reads (`./object.ts`). */
export type ReplicaSetDetail = {
  readonly metadata: DetailMeta;
  readonly spec: {
    /** What the Pod template says: its containers and volumes. */
    readonly template: PodSpecDetail;
    readonly selector?: SelectorDetail | undefined;
    /** The service account of the Pods it makes, from the template. */
    readonly serviceAccountName?: string | undefined;
  };
  /** Undefined when the object holds no status at all. */
  readonly status?: { readonly conditions?: readonly ConditionInput[] | undefined } | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function replicaSetDetail(host: HostRecord): ReplicaSetDetail {
  const body = bodyOf(host);
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : {};
  return {
    metadata: detailMeta(metadata),
    spec: { template: templateSpecOf(specification), selector: selectorOf(specification.selector), serviceAccountName: podTemplateOf(specification).serviceAccountName },
    status: isObject(status) ? { conditions: conditionInputs(status.conditions) } : undefined,
  };
}

/** The Deployment's revision the ReplicaSet is, which the Deployment writes on it. */
const REVISION = 'deployment.kubernetes.io/revision';

/** The one line that leads the first screen, without the state (the chip says it): `2/3 ready`. A ReplicaSet that does not state its counts says nothing here, as the list does (`./row.ts`). */
function summaryOf({ desired, ready }: ReplicaSetRow): readonly StatusSummaryItem[] {
  return desired === undefined || ready === undefined ? [] : [{ value: `${ready}/${desired}`, label: 'ready' }];
}

export const replicaSetOverview = overviewModel((host): KindOverview => {
  const row = replicaSetRow(host);
  const { metadata, spec, status } = replicaSetDetail(host);
  const owner = controllerOf(metadata.ownerReferences);
  const account = spec.serviceAccountName;
  return {
    state: row.status,
    createdAt: row.createdAt,
    template: podSpecModel(spec.template, metadata.namespace, host.addressKey),
    summary: summaryOf(row),
    details: facts(
      refFact('owner', 'Owner', owner === undefined ? undefined : { group: owner.group, kind: owner.kind, name: owner.name, namespace: metadata.namespace }),
      textFact('revision', 'Revision', metadata.annotations[REVISION]),
      refFact('serviceAccount', 'Service account', account === undefined ? undefined : { group: '', kind: 'ServiceAccount', name: account, namespace: metadata.namespace }, { text: account }),
      tagsFact('selector', 'Selector', selectorItems(spec.selector), { wide: true }),
    ),
    conditions: conditionRows(status?.conditions),
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});

/** The commands of a ReplicaSet's header (K59). Logs and Forward port are the page's to do (`../../logs/workload`, `../../forward/workload`); the rest of the menu is offered unavailable (`../detail/commands.ts`). The detail page supplies the Delete action. */
export function replicaSetCommands(): KindCommands {
  return {
    primary: { id: 'logs', label: 'Logs' },
    danger: { id: 'delete', label: 'Delete' },
    menu: [{ id: 'forward-port', label: 'Forward port…' }, { id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
  };
}

/** The counts of a ReplicaSet's status that are its pods: `status.replicas`, the pods it targets that are not terminated. An old ReplicaSet of a Deployment, scaled to zero, says none. */
export const replicaSetPodCounts = ['replicas'] as const;
