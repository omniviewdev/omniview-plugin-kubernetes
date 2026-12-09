import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import { hostRecord } from '../kinds/testing';

import lab from './fixtures/lab.json';
import oracle from './fixtures/oracle.json';
import type { ContainerSpec, PodSpecDetail } from './object';

// Test support only: nothing in the pages imports this file. Two fixtures of a real cluster (Kubernetes v1.35.0 on kind, `hack/containers-capture/`):
//
//   - `lab.json`: the objects of the lab as the cluster holds them: a Pod with two init containers (one a sidecar), two containers and a debug container, the Pods that fail, a workload of each kind with the same template, the ConfigMaps
//     whole and the Secrets as the plugin's backend sends them (a key and its size);
//   - `oracle.json`: Pods the API server was asked about in a dry run, with the QoS class it computed and the Pod Security Standards warnings it gave at baseline and at restricted: what the evaluators are held to.

type Json = Readonly<Record<string, unknown>>;

export type LabPod = 'showcase' | 'crashloop' | 'oomkilled' | 'imagepull' | 'config-missing' | 'probes-all';
export type LabController = 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'ReplicaSet' | 'Job' | 'CronJob';

const pods = lab.pods as unknown as Readonly<Record<LabPod, Json>>;
const controllers = lab.controllers as unknown as Readonly<Record<LabController, Json>>;

/** A Pod of the lab as the cluster holds it (`kubectl get -o json`). */
export const labPod = (name: LabPod): Json => pods[name];

/** A workload of the lab, one of each kind, which all have the same Pod template. */
export const labController = (kind: LabController): Json => controllers[kind];

const member = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined);

/** The Pod template of a workload of the lab: `spec.template.spec`, and for a CronJob `spec.jobTemplate.spec.template.spec`. */
export function labTemplate(kind: LabController): unknown {
  const spec = member(labController(kind), 'spec');
  const owner = kind === 'CronJob' ? member(member(spec, 'jobTemplate'), 'spec') : spec;
  return member(member(owner, 'template'), 'spec');
}

const configMaps = lab.configMaps as unknown as Readonly<Record<string, Json>>;
const secrets = lab.secrets as unknown as Readonly<Record<string, Json>>;
const entries = (value: unknown): ReadonlyArray<readonly [string, unknown]> => (typeof value === 'object' && value !== null ? Object.entries(value) : []);

/** The ConfigMap or the Secret of the lab, by name, as the plugin's backend sends it. */
export const labConfigMap = (name: string): Json => configMaps[name] ?? {};
export const labSecret = (name: string): Json => secrets[name] ?? {};

/** What the model of an environment reads of a ConfigMap of the lab: each key with its text. */
export const labConfigMapData = (name: string): ReadonlyMap<string, string> =>
  new Map(entries(member(labConfigMap(name), 'data')).flatMap(([key, value]): ReadonlyArray<readonly [string, string]> => (typeof value === 'string' ? [[key, value]] : [])));

/** What it reads of a Secret of the lab: each key with its size, which is all the plugin's backend sends of it. */
export const labSecretSizes = (name: string): ReadonlyMap<string, number | undefined> =>
  new Map(
    entries(member(labSecret(name), 'data')).map(([key, value]): readonly [string, number | undefined] => {
      const size = member(value, 'size');
      return [key, typeof size === 'number' ? size : undefined];
    }),
  );

/** The container of a spec by its name, whatever kind it is: a test that names one that is not there is wrong. */
export function containerNamed(spec: PodSpecDetail, name: string): ContainerSpec {
  const found = [...(spec.containers ?? []), ...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])].find((one) => one.name === name);
  if (found === undefined) {
    throw new TypeError(`no container ${name}`);
  }

  return found;
}

const TYPES: Readonly<Record<LabController | 'Pod' | 'ConfigMap' | 'Secret', string>> = {
  Pod: 'k8s:/pods',
  Deployment: 'k8s:apps/deployments',
  StatefulSet: 'k8s:apps/statefulsets',
  DaemonSet: 'k8s:apps/daemonsets',
  ReplicaSet: 'k8s:apps/replicasets',
  Job: 'k8s:batch/jobs',
  CronJob: 'k8s:batch/cronjobs',
  ConfigMap: 'k8s:/configmaps',
  Secret: 'k8s:/secrets',
};

/** The record the host holds of an object of the lab. */
export const recordOf = (kind: keyof typeof TYPES, object: unknown): HostRecord => hostRecord(object, undefined, TYPES[kind]);

/** What the server said of one Pod of the oracle at each level of the Pod Security Standards. `refused` is the server's refusal of the Pod itself. */
export type OraclePod = {
  readonly name: string;
  readonly object: Json;
  readonly warn: Readonly<Record<'baseline' | 'restricted', { readonly warnings?: readonly string[]; readonly refused?: string }>>;
};

/** Every Pod of the oracle that the server accepted. */
export const ORACLE: readonly OraclePod[] = (oracle.pods as unknown as ReadonlyArray<Partial<OraclePod> & { readonly name: string }>).filter((pod): pod is OraclePod => pod.object !== undefined);

/** The `spec` the server returned for a Pod of the oracle, and the QoS class it computed for it. */
export const oracleSpec = (pod: OraclePod): unknown => member(pod.object, 'spec');
export const oracleQos = (pod: OraclePod): unknown => member(member(pod.object, 'status'), 'qosClass');

/**
 * The names of the checks of one level that the server's warnings say the Pod fails: `allowPrivilegeEscalation != false`, `host namespaces`. A warning reads `would violate PodSecurity "restricted:latest": <check> (<why>), <check> (<why>)`:
 * a check is the words before the bracket that opens its reasons, and its reasons may hold brackets and commas of their own.
 */
export function failedChecks(pod: OraclePod, level: 'baseline' | 'restricted'): readonly string[] {
  const names = new Set<string>();
  for (const warning of pod.warn[level].warnings ?? []) {
    const body = warning.slice(warning.indexOf('": ') + 3);
    let depth = 0;
    let start = 0;
    let name = '';
    for (let at = 0; at < body.length; at += 1) {
      const letter = body[at];
      if (letter === '(' && depth === 0) {
        name = body.slice(start, at).trim();
      }

      if (letter === '(') depth += 1;
      if (letter === ')') {
        depth -= 1;
        if (depth === 0) {
          names.add(name);
          start = at + 1;
          while (body[start] === ',' || body[start] === ' ') start += 1;
          at = start - 1;
        }
      }
    }
  }

  return [...names].sort();
}
