// The lab of the Containers tab (CV1-k8s): the objects of namespace `cv1` that the tab is checked against on a real cluster. Prints one `v1 List` as JSON:
//
//   KUBECONFIG=<the cluster's kubeconfig> node hack/containers-capture/lab.mjs | kubectl apply -f -
//   kubectl -n cv1 debug showcase --image=busybox:1.37.0 --target=api -c debugger -- sleep 100000     # the debug container (an ephemeral container cannot be applied)
//
// It reads and writes no cluster by itself. The images are busybox:1.37.0 only (load it into a kind node with `docker save --platform linux/arm64 busybox:1.37.0`, then `kind load image-archive`).
// The Secrets hold synthetic values that carry the word `sentinel`, so a page that shows one is found by searching its text.

const NAMESPACE = 'cv1';
const IMAGE = 'busybox:1.37.0';

const meta = (name, labels) => ({ name, namespace: NAMESPACE, ...(labels === undefined ? {} : { labels }) });

const objects = [];
const add = (object) => objects.push(object);

add({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAMESPACE } });
add({ apiVersion: 'scheduling.k8s.io/v1', kind: 'PriorityClass', metadata: { name: 'cv1-high' }, value: 1000, preemptionPolicy: 'Never' });
add({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: meta('app-config'),
  data: { LOG_LEVEL: 'info', REGION: 'eu-west-1', DATABASE_URL: 'overridden-by-env' },
});
add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: meta('flags'), data: { 'new-ui': 'true' } });
add({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: meta('app-settings'),
  data: { 'config.yaml': 'server:\n  port: 8080\ncache:\n  ttl: 30s\n  size: 128\nlog:\n  format: json\n' },
});
add({ apiVersion: 'v1', kind: 'Secret', metadata: meta('app-db'), type: 'Opaque', stringData: { username: 'shop-sentinel-user', password: 'sentinel-password-0001' } });
add({ apiVersion: 'v1', kind: 'Secret', metadata: meta('api-tls'), type: 'Opaque', stringData: { 'tls.crt': 'sentinel-certificate-0002', 'tls.key': 'sentinel-private-key-0003' } });
add({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: meta('data-showcase'), spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'standard', resources: { requests: { storage: '1Gi' } } } });

/** The Pod template every workload of the lab shares: two init containers (one of them a sidecar), two containers, every area of the tab. `finite` ends the containers' work, for a Job. */
function podSpec({ finite = false, claim = false } = {}) {
  const serve = finite ? 'echo ok' : 'echo ok > /www/healthz; exec httpd -f -p 8080 -h /www';
  return {
    serviceAccountName: 'default',
    terminationGracePeriodSeconds: 45,
    priorityClassName: 'cv1-high',
    securityContext: { runAsUser: 1000, runAsGroup: 3000, runAsNonRoot: true, fsGroup: 2000, supplementalGroups: [4000], seccompProfile: { type: 'RuntimeDefault' } },
    nodeSelector: { 'kubernetes.io/os': 'linux' },
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/arch', operator: 'In', values: ['arm64', 'amd64'] }] }] },
        preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 80, preference: { matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'Exists' }] } }],
      },
      podAntiAffinity: {
        preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 50, podAffinityTerm: { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app: 'showcase' } } } }],
      },
    },
    tolerations: [
      { key: 'dedicated', operator: 'Equal', value: 'shop', effect: 'NoSchedule' },
      { key: 'spot', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
    ],
    topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { app: 'showcase' } } }],
    initContainers: [
      {
        name: 'migrate',
        image: IMAGE,
        command: ['sh', '-c', 'echo migrating; sleep 3'],
        env: [{ name: 'DATABASE_URL', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }],
        resources: { requests: { cpu: '200m', memory: '128Mi' }, limits: { memory: '256Mi' } },
      },
      {
        name: 'proxy',
        image: IMAGE,
        restartPolicy: 'Always',
        command: ['sh', '-c', 'sleep 100000'],
        resources: { limits: { cpu: '100m', memory: '64Mi' } },
        securityContext: { capabilities: { add: ['NET_ADMIN'] } },
        readinessProbe: { exec: { command: ['true'] }, periodSeconds: 5 },
      },
    ],
    containers: [
      {
        name: 'api',
        image: IMAGE,
        imagePullPolicy: 'IfNotPresent',
        command: ['sh', '-c'],
        args: [serve],
        workingDir: '/',
        ports: [{ name: 'http', containerPort: 8080 }, { name: 'metrics', containerPort: 9090 }],
        env: [
          { name: 'DB_USER', valueFrom: { secretKeyRef: { name: 'app-db', key: 'username' } } },
          { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } },
          { name: 'DATABASE_URL', value: 'postgres://$(DB_USER)@db:5432/shop' },
          { name: 'LOG_LEVEL', value: 'debug' },
          { name: 'LATER', value: '$(DEFINED_AFTER)' },
          { name: 'DEFINED_AFTER', value: 'later' },
          { name: 'ESCAPED', value: '$$(NOT_A_REFERENCE)' },
          { name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
          { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
          { name: 'GOMAXPROCS', valueFrom: { resourceFieldRef: { resource: 'limits.cpu', divisor: '1' } } },
          { name: 'FEATURES', valueFrom: { configMapKeyRef: { name: 'flags', key: 'features', optional: true } } },
          { name: 'SETTINGS', valueFrom: { configMapKeyRef: { name: 'app-settings', key: 'config.yaml' } } },
        ],
        envFrom: [{ configMapRef: { name: 'app-config' } }, { prefix: 'FLAG_', configMapRef: { name: 'flags' } }, { secretRef: { name: 'absent-secret', optional: true } }],
        resources: { requests: { cpu: '100m', memory: '64Mi', 'ephemeral-storage': '100Mi' }, limits: { cpu: '500m', memory: '128Mi' } },
        resizePolicy: [{ resourceName: 'cpu', restartPolicy: 'NotRequired' }, { resourceName: 'memory', restartPolicy: 'RestartContainer' }],
        startupProbe: { httpGet: { path: '/healthz', port: 'http' }, initialDelaySeconds: 1, periodSeconds: 2, failureThreshold: 30 },
        livenessProbe: { httpGet: { path: '/healthz', port: 8080 }, initialDelaySeconds: 5, periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 2 },
        readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 5, failureThreshold: 2 },
        lifecycle: { postStart: { exec: { command: ['sh', '-c', 'echo started > /www/started'] } }, preStop: { sleep: { seconds: 5 } } },
        securityContext: { runAsUser: 1001, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] } },
        volumeMounts: [
          { name: 'config', mountPath: '/etc/app', readOnly: true },
          { name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt', readOnly: true },
          { name: 'www', mountPath: '/www' },
          { name: 'scratch', mountPath: '/tmp' },
          { name: 'logs', mountPath: '/var/log/node', readOnly: true },
          { name: 'data', mountPath: '/var/lib/data' },
        ],
      },
      {
        name: 'worker',
        image: IMAGE,
        command: ['sh', '-c', finite ? 'echo work' : 'while true; do sleep 5; done'],
        env: [{ name: 'QUEUE', value: 'jobs' }, { name: 'API_URL', value: 'http://localhost:8080' }],
        resources: { requests: { cpu: '50m', memory: '32Mi' }, limits: { memory: '64Mi' } },
        readinessProbe: { exec: { command: ['sh', '-c', 'test -d /tmp'] }, periodSeconds: 5 },
        volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'data', mountPath: '/var/lib/data' }],
      },
    ],
    volumes: [
      { name: 'config', configMap: { name: 'app-config' } },
      { name: 'tls', secret: { secretName: 'api-tls' } },
      { name: 'www', emptyDir: {} },
      { name: 'scratch', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } },
      { name: 'logs', hostPath: { path: '/var/log', type: 'Directory' } },
      ...(claim ? [] : [{ name: 'data', persistentVolumeClaim: { claimName: 'data-showcase' } }]),
    ],
  };
}

// A selector of a workload names that workload alone: two controllers whose selectors overlap adopt each other's Pods.
const labelsOf = (workload) => ({ app: 'showcase', workload });
const template = (workload, options) => ({ metadata: { labels: labelsOf(workload), annotations: { 'cv1/owner': 'shop', 'cv1/api-token': 'sentinel-annotation-0004' } }, spec: podSpec(options) });
const selectorOf = (workload) => ({ matchLabels: { workload } });

add({ apiVersion: 'v1', kind: 'Pod', metadata: meta('showcase', labelsOf('pod')), spec: podSpec() });
add({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta('showcase-deploy', labelsOf('deployment')), spec: { replicas: 1, selector: selectorOf('deployment'), template: template('deployment') } });
add({
  apiVersion: 'apps/v1',
  kind: 'StatefulSet',
  metadata: meta('showcase-sts', labelsOf('statefulset')),
  spec: {
    replicas: 1,
    serviceName: 'showcase-sts',
    selector: selectorOf('statefulset'),
    template: template('statefulset', { claim: true }),
    volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'standard', resources: { requests: { storage: '1Gi' } } } }],
  },
});
add({ apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: meta('showcase-ds', labelsOf('daemonset')), spec: { selector: selectorOf('daemonset'), template: template('daemonset') } });
add({ apiVersion: 'apps/v1', kind: 'ReplicaSet', metadata: meta('showcase-rs', labelsOf('replicaset')), spec: { replicas: 1, selector: selectorOf('replicaset'), template: template('replicaset') } });
add({
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: meta('showcase-job', labelsOf('job')),
  spec: { template: { metadata: { labels: labelsOf('job') }, spec: { ...podSpec({ finite: true }), restartPolicy: 'OnFailure' } }, backoffLimit: 0 },
});
add({
  apiVersion: 'batch/v1',
  kind: 'CronJob',
  metadata: meta('showcase-cron', labelsOf('cronjob')),
  spec: { schedule: '0 3 * * *', suspend: true, jobTemplate: { spec: { template: { metadata: { labels: labelsOf('cronjob') }, spec: { ...podSpec({ finite: true }), restartPolicy: 'OnFailure' } } } } },
});

// Pods in a state that fails: the tab opens on the first failing container.
const small = (name, spec, extra = {}) => ({ apiVersion: 'v1', kind: 'Pod', metadata: meta(name), spec: { terminationGracePeriodSeconds: 1, ...spec }, ...extra });
add(small('crashloop', { containers: [{ name: 'ok', image: IMAGE, command: ['sleep', '100000'] }, { name: 'boom', image: IMAGE, command: ['sh', '-c', 'echo failing; exit 3'] }] }));
add(small('oomkilled', { containers: [{ name: 'hog', image: IMAGE, command: ['sh', '-c', 'x=$(head -c 200000000 /dev/zero | tr "\\0" a); sleep 100000'], resources: { requests: { memory: '16Mi' }, limits: { memory: '16Mi' } } }] }));
add(small('imagepull', { containers: [{ name: 'app', image: 'busybox:no-such-tag-cv1', command: ['sleep', '100000'] }] }));
add(
  small('config-missing', {
    containers: [
      {
        name: 'app',
        image: IMAGE,
        command: ['sleep', '100000'],
        env: [{ name: 'MODE', valueFrom: { configMapKeyRef: { name: 'flags', key: 'mode' } } }, { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'absent-secret', key: 'token' } } }],
      },
    ],
  }),
);
add(
  small('probes-all', {
    containers: [
      {
        name: 'app',
        image: IMAGE,
        command: ['sleep', '100000'],
        ports: [{ name: 'grpc', containerPort: 9000 }],
        startupProbe: { exec: { command: ['cat', '/tmp/started'] }, failureThreshold: 5, periodSeconds: 2 },
        livenessProbe: { grpc: { port: 9000, service: 'health' }, initialDelaySeconds: 10, periodSeconds: 10 },
        readinessProbe: { tcpSocket: { port: 'grpc' }, periodSeconds: 5 },
        lifecycle: { preStop: { exec: { command: ['sh', '-c', 'sleep 1'] } } },
      },
    ],
  }),
);

process.stdout.write(`${JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }, null, 2)}\n`);
