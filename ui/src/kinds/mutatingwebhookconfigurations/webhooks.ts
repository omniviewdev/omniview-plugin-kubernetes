import type { DetailKvRow, DetailKvSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { KindRow, Resolve } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, selectorOf } from '../detail/object';
import { card, facts, presentSections, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { selectorItems } from '../detail/text';
import { bytesText } from '../fields';
import { isObject, member, metadataOf, objects, text, type Json, type ObjectMeta } from '../object';
import { identityOf } from '../rows';

// What a MutatingWebhookConfiguration and a ValidatingWebhookConfiguration share: their `webhooks`, at the top of the object. A webhook's CA bundle is a certificate: only its size is read, never its bytes.

export type Webhook = {
  readonly name: string | undefined;
  /** The Service it calls, or nothing for one that calls a URL. */
  readonly service: { readonly namespace: string; readonly name: string } | undefined;
  readonly path: string | undefined;
  readonly url: string | undefined;
  /** The bytes of the CA bundle; undefined for a webhook that states none. */
  readonly caBytes: number | undefined;
  readonly failurePolicy: string | undefined;
  readonly sideEffects: string | undefined;
  /** `CREATE, UPDATE apps/deployments`, one for each rule. */
  readonly rules: readonly string[];
};

const words = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** `group/resource` for each resource of each group a rule names; the core group has no prefix. */
export function ruleResources(rule: Json): string {
  const resources = words(rule.resources);
  return words(rule.apiGroups).flatMap((group) => resources.map((resource) => (group === '' ? resource : `${group}/${resource}`))).join(', ');
}

/** A rule as a page says it: the operations, what they are of, and the names and the scope that narrow it. */
export function ruleText(rule: Json): string {
  const names = words(rule.resourceNames);
  const scope = text(rule.scope);
  const narrowed = scope === 'Cluster' ? ' (cluster-scoped only)' : scope === 'Namespaced' ? ' (namespaced only)' : '';
  return `${words(rule.operations).join(', ')} ${ruleResources(rule)}${names.length === 0 ? '' : ` named ${names.join(', ')}`}${narrowed}`;
}

/** Each rule of a list; empty for none. */
export const rulesText = (rules: unknown): string => (objects(rules) ?? []).map(ruleText).join(' · ');

/** The namespace and object selectors that narrow what a webhook or a policy is asked about. A selector that matches everything (`{}`) has no row. */
export const selectorFacts = (narrowed: unknown): ReadonlyArray<DetailKvRow | undefined> => [
  tagsFact('namespaceSelector', 'Namespace selector', selectorItems(selectorOf(member(narrowed, 'namespaceSelector'))), { wide: true }),
  tagsFact('objectSelector', 'Object selector', selectorItems(selectorOf(member(narrowed, 'objectSelector'))), { wide: true }),
];

/** The `matchConditions` of a webhook or a policy, each as its name and expression. */
export const matchConditionsFact = (narrowed: unknown): DetailKvRow | undefined =>
  textFact('matchConditions', 'Match conditions', (objects(member(narrowed, 'matchConditions')) ?? []).map((condition) => `${text(condition.name) ?? ''}: ${text(condition.expression) ?? ''}`).join(' · '), { wide: true });

/** The bytes a base64 text holds. */
const bytesOf = (base64: string): number => Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);

export type WebhookConfigurationObject = { readonly metadata?: ObjectMeta; readonly webhooks?: readonly Webhook[] };

export function webhookConfigurationObject(host: HostRecord): WebhookConfigurationObject {
  const body = host.record.body;
  if (!isObject(body)) {
    return {};
  }

  return {
    metadata: metadataOf(body.metadata),
    // The API omits an empty list.
    webhooks: (objects(body.webhooks) ?? []).map((webhook) => {
      const config = webhook.clientConfig;
      const service = member(config, 'service');
      const namespace = text(member(service, 'namespace'));
      const name = text(member(service, 'name'));
      const bundle = text(member(config, 'caBundle'));
      return {
        name: text(webhook.name),
        service: namespace === undefined || name === undefined ? undefined : { namespace, name },
        path: text(member(service, 'path')),
        url: text(member(config, 'url')),
        caBytes: bundle === undefined || bundle === '' ? undefined : bytesOf(bundle),
        failurePolicy: text(webhook.failurePolicy),
        sideEffects: text(webhook.sideEffects),
        rules: (objects(webhook.rules) ?? []).map(ruleText),
      };
    }),
  };
}

/** What the list holds of one webhook configuration. A field the object does not hold is undefined. */
export type WebhookConfigurationRow = KindRow & {
  /** kubectl's WEBHOOKS. */
  readonly webhooks: number | undefined;
  /** `namespace/name` of each Service a webhook calls, once each. */
  readonly services: readonly string[] | undefined;
  /** One for each webhook, in their order. */
  readonly failurePolicies: readonly string[] | undefined;
  readonly sideEffects: readonly string[] | undefined;
};

const some = (items: readonly string[]): readonly string[] | undefined => (items.length === 0 ? undefined : items);

export function webhookConfigurationRowOf(host: HostRecord): WebhookConfigurationRow {
  const configuration = webhookConfigurationObject(host);
  const webhooks = configuration.webhooks ?? [];
  return {
    ...identityOf(host, configuration, false),
    webhooks: configuration.webhooks?.length,
    services: some([...new Set(webhooks.flatMap(({ service }) => (service === undefined ? [] : [`${service.namespace}/${service.name}`])))]),
    failurePolicies: some(webhooks.map(({ failurePolicy }) => failurePolicy ?? 'Not stated')),
    sideEffects: some(webhooks.map(({ sideEffects }) => sideEffects ?? 'Not stated')),
  };
}

function webhookCard(webhook: Webhook, raw: Json | undefined, index: number, resolve: Resolve | undefined): DetailKvSection | undefined {
  const { service } = webhook;
  return card(`webhook-${index}`, webhook.name ?? 'Webhook', [
    service === undefined ? undefined : refFact('service', 'Service', { kind: 'Service', name: service.name, namespace: service.namespace }, { text: `${service.namespace}/${service.name}`, resolve }),
    textFact('path', 'Path', webhook.path, { mono: true }),
    textFact('url', 'URL', webhook.url, { mono: true }),
    textFact('caBundle', 'CA bundle', webhook.caBytes === undefined ? undefined : bytesText(webhook.caBytes)),
    textFact('failurePolicy', 'Failure policy', webhook.failurePolicy),
    textFact('sideEffects', 'Side effects', webhook.sideEffects),
    textFact('timeout', 'Timeout', typeof raw?.timeoutSeconds === 'number' ? `${raw.timeoutSeconds}s` : undefined),
    textFact('rules', 'Rules', webhook.rules.join(' · '), { wide: true }),
    ...selectorFacts(raw),
    matchConditionsFact(raw),
  ], { priority: 20 + index });
}

/** The page of one webhook configuration: a card for each webhook, with where it calls, what for and what happens when it cannot. */
export function webhookConfigurationOverview(host: HostRecord, row: WebhookConfigurationRow, resolve: Resolve | undefined): KindOverview {
  const body = host.record.body;
  const meta = detailMeta(isObject(body) ? body.metadata : undefined);
  const raw = objects(member(body, 'webhooks'));
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(textFact('webhooks', 'Webhooks', row.webhooks?.toLocaleString('en-US'))),
    sections: presentSections(...(webhookConfigurationObject(host).webhooks ?? []).map((webhook, index) => webhookCard(webhook, raw?.[index], index, resolve))),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
}
