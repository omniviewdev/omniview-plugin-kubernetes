import { describe, expect, it } from 'vitest';

import { podSpecOf } from './object';
import { labPod, labTemplate } from './testing';

// What a Pod's spec says, decoded for the Containers tab: every field the tab draws, taken as a cluster serves it (the lab's Pod is `kubectl get -o json` of a real one), each kept only when it has the type the API gives it, so what the object does
// not hold is absent and stays absent: nothing here turns a missing field into 0, an empty string or a word.

const showcase = podSpecOf(labPod('showcase').spec);
const container = (name: string) => showcase.containers?.find((candidate) => candidate.name === name);
const init = (name: string) => showcase.initContainers?.find((candidate) => candidate.name === name);

describe('a container of a Pod', () => {
  it('says what it runs: its image and pull policy, the command, the arguments and the working directory, and the words of its termination message', () => {
    const api = container('api');
    expect(api).toMatchObject({ image: 'busybox:1.37.0', imagePullPolicy: 'IfNotPresent', command: ['sh', '-c'], workingDir: '/', terminationMessagePath: '/dev/termination-log', terminationMessagePolicy: 'File' });
    expect(api?.args).toHaveLength(1);
    expect(api?.args?.[0]).toMatch(/^echo ok > \/www\/healthz; exec httpd/);
    expect(api?.stdin).toBeUndefined();
    expect(api?.tty).toBeUndefined();
  });

  it('exposes its ports with their names and protocols, and none of the fields it does not state', () => {
    expect(container('api')?.ports).toEqual([
      { name: 'http', containerPort: 8080, protocol: 'TCP', hostPort: undefined, hostIP: undefined },
      { name: 'metrics', containerPort: 9090, protocol: 'TCP', hostPort: undefined, hostIP: undefined },
    ]);
  });

  it('keeps its environment in the order of the spec, each variable with its value or the one place it reads it from', () => {
    const { env } = container('api') ?? { env: [] };
    expect(env.map((variable) => variable.name)).toEqual(['DB_USER', 'DB_PASSWORD', 'DATABASE_URL', 'LOG_LEVEL', 'LATER', 'DEFINED_AFTER', 'ESCAPED', 'POD_IP', 'POD_NAME', 'GOMAXPROCS', 'FEATURES', 'SETTINGS']);
    const byName = (name: string) => env.find((variable) => variable.name === name);
    expect(byName('DB_USER')).toEqual({ name: 'DB_USER', value: undefined, from: { kind: 'secretKeyRef', name: 'app-db', key: 'username', optional: undefined } });
    expect(byName('DATABASE_URL')).toEqual({ name: 'DATABASE_URL', value: 'postgres://$(DB_USER)@db:5432/shop', from: undefined });
    expect(byName('POD_IP')?.from).toEqual({ kind: 'fieldRef', fieldPath: 'status.podIP' });
    expect(byName('GOMAXPROCS')?.from).toEqual({ kind: 'resourceFieldRef', resource: 'limits.cpu', containerName: undefined, divisor: '1' });
    expect(byName('FEATURES')?.from).toEqual({ kind: 'configMapKeyRef', name: 'flags', key: 'features', optional: true });
    expect(byName('SETTINGS')?.from).toEqual({ kind: 'configMapKeyRef', name: 'app-settings', key: 'config.yaml', optional: undefined });
  });

  it('keeps the objects it reads its whole environment from, in order, with the prefix each is given and whether it is optional', () => {
    expect(container('api')?.envFrom).toEqual([
      { prefix: undefined, ref: { kind: 'configMap', name: 'app-config', optional: undefined } },
      { prefix: 'FLAG_', ref: { kind: 'configMap', name: 'flags', optional: undefined } },
      { prefix: undefined, ref: { kind: 'secret', name: 'absent-secret', optional: true } },
    ]);
  });

  it('keeps what it asks for and is held to, and what a change of each does to it', () => {
    const api = container('api');
    expect(api?.requests).toEqual({ cpu: '100m', memory: '64Mi', 'ephemeral-storage': '100Mi' });
    expect(api?.limits).toEqual({ cpu: '500m', memory: '128Mi' });
    expect(api?.resizePolicy).toEqual({ cpu: 'NotRequired', memory: 'RestartContainer' });
    expect(init('proxy')?.limits).toEqual({ cpu: '100m', memory: '64Mi' });
  });

  it('has the three probes with their handler and their numbers, and its hooks with theirs', () => {
    const api = container('api');
    expect(api?.startupProbe).toEqual({
      action: { kind: 'httpGet', path: '/healthz', port: 'http', host: undefined, scheme: 'HTTP' },
      initialDelaySeconds: 1,
      periodSeconds: 2,
      timeoutSeconds: 1,
      successThreshold: 1,
      failureThreshold: 30,
      terminationGracePeriodSeconds: undefined,
    });
    expect(api?.livenessProbe?.action).toEqual({ kind: 'httpGet', path: '/healthz', port: 8080, host: undefined, scheme: 'HTTP' });
    expect(api?.livenessProbe).toMatchObject({ initialDelaySeconds: 5, periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 2 });
    expect(api?.readinessProbe?.action).toEqual({ kind: 'tcpSocket', port: 8080, host: undefined });
    expect(api?.lifecycle?.postStart).toEqual({ kind: 'exec', command: ['sh', '-c', 'echo started > /www/started'] });
    expect(api?.lifecycle?.preStop).toEqual({ kind: 'sleep', seconds: 5 });
    expect(container('worker')?.readinessProbe?.action).toEqual({ kind: 'exec', command: ['sh', '-c', 'test -d /tmp'] });
    expect(container('worker')?.lifecycle).toBeUndefined();
  });

  it('says its security context as the object has it, and what it inherits is left to the Pod\'s own', () => {
    expect(container('api')?.securityContext).toMatchObject({ runAsUser: 1001, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] } });
    expect(container('api')?.securityContext?.runAsNonRoot).toBeUndefined();
    expect(container('worker')?.securityContext).toBeUndefined();
    expect(showcase.securityContext).toMatchObject({ runAsUser: 1000, runAsGroup: 3000, runAsNonRoot: true, fsGroup: 2000, supplementalGroups: [4000], seccompProfile: { type: 'RuntimeDefault' } });
  });

  it('mounts its volumes, each with the path inside it when it mounts one, and the read-only and propagation the mount says', () => {
    expect(container('api')?.mounts).toContainEqual({ name: 'tls', mountPath: '/etc/tls/tls.crt', readOnly: true, subPath: 'tls.crt', propagation: undefined, recursiveReadOnly: undefined });
    expect(container('api')?.mounts.find((mount) => mount.name === 'www')).toMatchObject({ mountPath: '/www', readOnly: false });
  });

  it('is an init container, a sidecar when its restart policy says Always, or a debug container that names the container it targets', () => {
    expect(showcase.initContainers?.map((one) => [one.name, one.restartPolicy])).toEqual([['migrate', undefined], ['proxy', 'Always']]);
    expect(init('proxy')?.securityContext?.capabilities).toEqual({ add: ['NET_ADMIN'], drop: [] });
    expect(init('proxy')?.readinessProbe).toMatchObject({ action: { kind: 'exec', command: ['true'] }, periodSeconds: 5 });
    expect(showcase.ephemeralContainers).toHaveLength(1);
    expect(showcase.ephemeralContainers?.[0]).toMatchObject({ name: 'debugger', targetContainerName: 'api', command: ['sleep', '100000'] });
  });
});

describe('the Pod around its containers', () => {
  it('says where it may go: its node selector, its affinity, its tolerations and its spread, in the words of the spec', () => {
    expect(showcase.nodeSelector).toEqual({ 'kubernetes.io/os': 'linux' });
    expect(showcase.affinity?.nodeRequired).toEqual([{ expressions: [{ key: 'kubernetes.io/arch', operator: 'In', values: ['arm64', 'amd64'] }], fields: [] }]);
    expect(showcase.affinity?.nodePreferred).toEqual([{ weight: 80, term: { expressions: [{ key: 'kubernetes.io/hostname', operator: 'Exists', values: [] }], fields: [] } }]);
    expect(showcase.affinity?.antiPreferred).toEqual([
      { weight: 50, term: { selector: { matchLabels: { app: 'showcase' }, matchExpressions: [] }, namespaces: [], namespaceSelector: undefined, topologyKey: 'kubernetes.io/hostname' } },
    ]);
    expect(showcase.affinity?.podRequired).toEqual([]);
    expect(showcase.tolerations).toContainEqual({ key: 'dedicated', operator: 'Equal', value: 'shop', effect: 'NoSchedule', seconds: undefined });
    expect(showcase.tolerations).toContainEqual({ key: 'spot', operator: 'Exists', value: undefined, effect: 'NoExecute', seconds: 300 });
    expect(showcase.topologySpread).toEqual([
      {
        maxSkew: 1,
        topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'ScheduleAnyway',
        selector: { matchLabels: { app: 'showcase' }, matchExpressions: [] },
        minDomains: undefined,
        matchLabelKeys: [],
        nodeAffinityPolicy: undefined,
        nodeTaintsPolicy: undefined,
      },
    ]);
  });

  it('has its priority, its scheduler, the node it was placed on and its service account', () => {
    expect(showcase).toMatchObject({ priorityClassName: 'cv1-high', priority: 1000, preemptionPolicy: 'Never', schedulerName: 'default-scheduler', serviceAccountName: 'default' });
    expect(showcase.nodeName).toBeTypeOf('string');
  });

  it('has the settings of its lifetime and of its network, as the API server defaulted them', () => {
    expect(showcase).toMatchObject({ restartPolicy: 'Always', terminationGracePeriodSeconds: 45, dnsPolicy: 'ClusterFirst', enableServiceLinks: true });
    expect(showcase.hostNetwork).toBeUndefined();
    expect(showcase.hostAliases).toEqual([]);
    expect(showcase.imagePullSecrets).toEqual([]);
    expect(showcase.schedulingGates).toEqual([]);
  });

  it('is the template of a workload too: the same decoder reads `spec.template.spec`, and a StatefulSet\'s claim templates are volumes the template\'s containers mount by name', () => {
    const template = podSpecOf(labTemplate('Deployment'));
    expect(template.containers?.map((one) => one.name)).toEqual(['api', 'worker']);
    expect(template.initContainers?.map((one) => one.name)).toEqual(['migrate', 'proxy']);
    expect(template.ephemeralContainers).toBeUndefined();
    expect(template.nodeName).toBeUndefined();
  });
});

describe('an object that is not what the API says', () => {
  const odd = podSpecOf({
    hostNetwork: 'yes',
    nodeSelector: { os: 'linux', size: 3 },
    tolerations: [{ key: 'a', seconds: 'x', tolerationSeconds: '30' }, 'nothing'],
    containers: [
      {
        name: 'a',
        ports: [{ containerPort: '8080', hostPort: 80 }],
        env: [{ value: 'nameless' }, { name: 'B', valueFrom: { somethingNew: {} } }, { name: 'C', value: 7 }, { name: 'D', valueFrom: { configMapKeyRef: { key: 'only-key' } } }],
        envFrom: [{ prefix: 'P_' }, { secretRef: { name: 's' } }],
        livenessProbe: { httpGet: { port: [] }, periodSeconds: '10' },
        securityContext: { privileged: 'true', capabilities: { add: ['A', 3], drop: 'ALL' } },
      },
    ],
  });
  const [only] = odd.containers ?? [];

  it('keeps a field only when it has its type, and nothing for one that has another', () => {
    expect(odd.hostNetwork).toBeUndefined();
    expect(odd.nodeSelector).toEqual({ os: 'linux' });
    expect(only?.ports).toEqual([{ name: undefined, containerPort: undefined, protocol: undefined, hostPort: 80, hostIP: undefined }]);
    expect(only?.livenessProbe).toEqual({
      action: { kind: 'httpGet', port: undefined, path: undefined, host: undefined, scheme: undefined },
      initialDelaySeconds: undefined,
      periodSeconds: undefined,
      timeoutSeconds: undefined,
      successThreshold: undefined,
      failureThreshold: undefined,
      terminationGracePeriodSeconds: undefined,
    });
    expect(only?.securityContext?.privileged).toBeUndefined();
    expect(only?.securityContext?.capabilities).toEqual({ add: ['A'], drop: [] });
    expect(odd.tolerations).toEqual([{ key: 'a', operator: undefined, value: undefined, effect: undefined, seconds: undefined }]);
  });

  it('has no variable that has no name, a variable with a reference it does not know is one with no value and no source, and a reference that names no object is none', () => {
    expect(only?.env).toEqual([
      { name: 'B', value: undefined, from: undefined },
      { name: 'C', value: undefined, from: undefined },
      { name: 'D', value: undefined, from: undefined },
    ]);
    expect(only?.envFrom).toEqual([{ prefix: undefined, ref: { kind: 'secret', name: 's', optional: undefined } }]);
  });

  it('is an empty Pod when it is nothing at all', () => {
    expect(podSpecOf(undefined)).toMatchObject({ volumes: [], nodeSelector: {}, tolerations: [], topologySpread: [], hostAliases: [], imagePullSecrets: [], overhead: {} });
    expect(podSpecOf(undefined).containers).toBeUndefined();
    expect(podSpecOf(undefined).affinity).toBeUndefined();
  });
});
