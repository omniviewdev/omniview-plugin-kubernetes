import { formatElapsed } from '@omniviewdev/kit';

import { annotationModels, labelModels, type TagModel } from '../kinds/detail/metadata';
import type { ObjectRef } from '../kinds/detail/overview';
import type { ContainerStatusDetail } from '../pod/data/object';

import type { ContainerSpec, PodSpecDetail } from './object';
import { quantityOf } from './quantity';
import { labelOf, quantityText, unitOf } from './resources';
import { namespaceOf, specOf, type PodSpecSubject } from './subject';

// What the Pod entry says in words and numbers that no chart says: the addresses of a Pod, the account it runs as, the settings of its network and of its lifetime that are not the defaults, and for the template of a workload the labels and
// annotations its Pods are made with. And what a container says of how it runs that is not the default. A fact is one name and one value; a setting that is the platform's default is not one. Pure and time-free.

export type FactValue =
  | { readonly kind: 'text'; readonly text: string; readonly mono?: boolean }
  | { readonly kind: 'chips'; readonly chips: readonly string[]; readonly mono?: boolean }
  | { readonly kind: 'ref'; readonly ref: ObjectRef; readonly text: string }
  | { readonly kind: 'refs'; readonly refs: ReadonlyArray<{ readonly ref: ObjectRef; readonly text: string }> };

export type FactRow = {
  readonly id: string;
  readonly label: string;
  readonly value: FactValue;
};

const text = (id: string, label: string, value: string | undefined, mono = false): FactRow | undefined =>
  value === undefined || value === '' ? undefined : { id, label, value: mono ? { kind: 'text', text: value, mono } : { kind: 'text', text: value } };

const chips = (id: string, label: string, values: readonly string[], mono = false): FactRow | undefined =>
  values.length === 0 ? undefined : { id, label, value: mono ? { kind: 'chips', chips: values, mono } : { kind: 'chips', chips: values } };

const present = (rows: ReadonlyArray<FactRow | undefined>): readonly FactRow[] => rows.filter((row): row is FactRow => row !== undefined);

/** The addresses of a family each, as the status says them: the list when it has one, else the one address of the older field. */
function addressesOf(list: ReadonlyArray<{ readonly ip?: string }> | undefined, single: string | undefined): readonly string[] {
  const found = (list ?? []).flatMap((address) => (address.ip === undefined || address.ip === '' ? [] : [address.ip]));
  return found.length > 0 ? found : single === undefined || single === '' ? [] : [single];
}

function networkFacts(spec: PodSpecDetail): readonly FactRow[] {
  const dns = spec.dnsConfig;
  return present([
    spec.dnsPolicy === undefined || spec.dnsPolicy === 'ClusterFirst' ? undefined : text('dnsPolicy', 'DNS policy', spec.dnsPolicy),
    chips('nameservers', 'Nameservers', dns?.nameservers ?? [], true),
    chips('searches', 'Search domains', dns?.searches ?? [], true),
    chips('resolverOptions', 'Resolver options', (dns?.options ?? []).map((option) => (option.value === undefined ? option.name : `${option.name}:${option.value}`)), true),
    chips('hostAliases', 'Host aliases', spec.hostAliases.map((alias) => `${alias.ip} \u2192 ${alias.hostnames.join(', ')}`), true),
    text('hostname', 'Hostname', spec.hostname, true),
    text('subdomain', 'Subdomain', spec.subdomain, true),
    spec.setHostnameAsFQDN === true ? text('fqdn', 'Hostname as FQDN', 'On') : undefined,
    text('hostnameOverride', 'Hostname override', spec.hostnameOverride, true),
  ]);
}

/** The settings of a Pod that are not the defaults, and what a Pod says of itself: its addresses, its account, its gates. The Pod's own facts come from its status; a template has none. */
export function podFacts(subject: PodSpecSubject): readonly FactRow[] {
  const spec = specOf(subject);
  const namespace = namespaceOf(subject);
  const status = subject.mode === 'pod' ? subject.pod.status : undefined;
  const account = spec.serviceAccountName;
  const conditions = status?.conditions ?? [];
  return present([
    chips('podIPs', 'Pod IPs', addressesOf(status?.podIPs, status?.podIP), true),
    chips('hostIPs', 'Host IPs', addressesOf(status?.hostIPs, status?.hostIP), true),
    account === undefined || account === '' ? undefined : { id: 'serviceAccount', label: 'Service account', value: { kind: 'ref', ref: { kind: 'ServiceAccount', name: account, namespace }, text: account } },
    spec.automountServiceAccountToken === false ? text('token', 'Service account token', 'Not mounted') : undefined,
    spec.enableServiceLinks === false ? text('serviceLinks', 'Service links', 'Off') : undefined,
    spec.hostUsers === false ? text('userNamespace', 'User namespace', 'Own') : undefined,
    spec.shareProcessNamespace === true ? text('processNamespace', 'Process namespace', 'Shared') : undefined,
    ...networkFacts(spec),
    spec.restartPolicy === undefined || spec.restartPolicy === 'Always' ? undefined : text('restartPolicy', 'Restart policy', spec.restartPolicy),
    spec.terminationGracePeriodSeconds === undefined || spec.terminationGracePeriodSeconds === 30 ? undefined : text('gracePeriod', 'Grace period', formatElapsed(spec.terminationGracePeriodSeconds)),
    spec.activeDeadlineSeconds === undefined ? undefined : text('deadline', 'Deadline', formatElapsed(spec.activeDeadlineSeconds)),
    text('os', 'OS', spec.osName),
    spec.imagePullSecrets.length === 0 ? undefined : { id: 'pullSecrets', label: 'Pull secrets', value: { kind: 'refs', refs: spec.imagePullSecrets.map((name) => ({ ref: { kind: 'Secret', name, namespace }, text: name })) } },
    chips(
      'readinessGates',
      'Readiness gates',
      spec.readinessGates.map((type) => {
        const condition = conditions.find((candidate) => candidate.type === type);
        return condition?.status === undefined ? type : `${type} \u00b7 ${condition.status}`;
      }),
    ),
    chips('resourceClaims', 'Resource claims', spec.resourceClaims),
    chips(
      'overhead',
      'Overhead',
      Object.entries(spec.overhead).flatMap(([key, value]) => {
        const amount = quantityOf(value);
        return amount === undefined ? [] : [`${labelOf(key)} ${quantityText(unitOf(key), amount)}`];
      }),
    ),
  ]);
}

// --- the template ------------------------------------------------------------------------------------------------------------------------------------------------------

/** The labels and annotations a template's Pods are made with, as the Overview says those of an object: the keys sorted, and the value of a key that can hold a credential not in the data. A Pod's own are the Overview's. */
export function templateTags(subject: PodSpecSubject): { readonly labels: readonly TagModel[]; readonly annotations: readonly TagModel[] } {
  return subject.mode === 'template' ? { labels: labelModels(subject.labels), annotations: annotationModels(subject.annotations) } : { labels: [], annotations: [] };
}

// --- a container ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** How a container runs, when it is not as every container does: the user the runtime started it as, its terminal and its standard input, the file its last words are read from, the restart it asks for and the claims it makes. */
export function runtimeFacts(container: ContainerSpec, status: ContainerStatusDetail | undefined): readonly FactRow[] {
  const user = status?.user;
  const who = user === undefined ? [] : [user.uid === undefined ? undefined : `UID ${String(user.uid)}`, user.gid === undefined ? undefined : `GID ${String(user.gid)}`, user.supplementalGroups.length === 0 ? undefined : `groups ${user.supplementalGroups.join(', ')}`].filter((part) => part !== undefined);
  return present([
    who.length === 0 ? undefined : text('runsAs', 'Runs as', who.join(' \u00b7 '), true),
    container.tty === true ? text('tty', 'TTY', 'On') : undefined,
    container.stdin === true ? text('stdin', 'Stdin', 'On') : undefined,
    container.stdinOnce === true ? text('stdinOnce', 'Stdin once', 'On') : undefined,
    container.terminationMessagePath === undefined || container.terminationMessagePath === '/dev/termination-log' ? undefined : text('terminationMessage', 'Termination message', container.terminationMessagePath, true),
    container.terminationMessagePolicy === undefined || container.terminationMessagePolicy === 'File' ? undefined : text('terminationPolicy', 'Termination policy', container.terminationMessagePolicy),
    container.restartPolicy === undefined || container.restartPolicy === 'Always' ? undefined : text('restartPolicy', 'Restart policy', container.restartPolicy),
    chips(
      'restartRules',
      'Restart rules',
      container.restartPolicyRules.map((rule) => {
        const codes = rule.exitCodes === undefined || rule.exitCodes.values.length === 0 ? undefined : `exit ${rule.exitCodes.operator === 'NotIn' ? 'not ' : ''}${rule.exitCodes.values.join(', ')}`;
        return codes === undefined ? (rule.action ?? '') : `${codes} \u2192 ${rule.action ?? ''}`;
      }),
    ),
    chips(
      'claims',
      'Claims',
      container.claims.map((claim) => (claim.request === undefined ? claim.name : `${claim.name} \u00b7 ${claim.request}`)),
    ),
  ]);
}

