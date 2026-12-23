// The lab of the Containers tab (CV1-k8s): the objects of namespace `cv1` that the tab is checked against on a real cluster. Prints one `v1 List` as JSON:
//
//   KUBECONFIG=<the cluster's kubeconfig> node hack/containers-capture/lab.mjs | kubectl apply -f -
//   kubectl -n cv1 debug showcase --image=busybox:1.37.0 --target=api -c debugger -- sleep 100000     # the debug container (an ephemeral container cannot be applied)
//
// It reads and writes no cluster by itself. The images are busybox:1.37.0 only (load it into a kind node with `docker save --platform linux/arm64 busybox:1.37.0`, then `kind load image-archive`); the release of the chart at the end of
// the lab (CV3) runs it under the names of its images: `docker tag busybox:1.37.0 docker.io/grafana/grafana:13.3.0-distroless`, the same for `quay.io/kiwigrid/k8s-sidecar:2.14.3`, and save the three names in one archive.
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

// A release of a Helm chart as a person installs one (CV3): the Deployment `omniview-metrics-grafana` of an application and two sidecars, each image a project the visual packs know or one they do not, ConfigMaps and a Secret that
// are mounted by key and whole, a downward API volume, and the references that a page resolves (a field of the Pod, a limit of the container, a `$(NAME)` of an earlier variable). The images are busybox under the names of the charts' (see
// the header): the containers run `httpd` and `sleep`.
const RELEASE = 'omniview-metrics-grafana';
const releaseLabels = { 'app.kubernetes.io/instance': 'omniview-metrics', 'app.kubernetes.io/name': 'grafana' };

add({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(RELEASE, { ...releaseLabels, 'app.kubernetes.io/version': '13.3.0', 'helm.sh/chart': 'grafana-14.3.1' }) });
add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: meta(RELEASE, releaseLabels), data: { 'grafana.ini': '[analytics]\ncheck_for_updates = true\n[server]\ndomain = \'\'\n[paths]\ndata = /var/lib/grafana/\nlogs = /var/log/grafana\n' } });
add({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: meta(`${RELEASE}-config-dashboards`, releaseLabels),
  data: { 'provider.yaml': 'apiVersion: 1\nproviders:\n- name: sidecarProvider\n  orgId: 1\n  type: file\n  options:\n    path: /tmp/dashboards\n' },
});
add({ apiVersion: 'v1', kind: 'Secret', metadata: meta(RELEASE, releaseLabels), type: 'Opaque', stringData: { 'admin-user': 'admin', 'admin-password': 'sentinel-grafana-password-0005', 'ldap-toml': 'sentinel-ldap-0006' } });

const sidecar = (name, folder, volume, extra = []) => ({
  name,
  image: 'quay.io/kiwigrid/k8s-sidecar:2.14.3',
  imagePullPolicy: 'IfNotPresent',
  command: ['sh', '-c', 'sleep 100000'],
  env: [{ name: 'METHOD', value: 'WATCH' }, { name: 'LABEL', value: 'grafana_dashboard' }, { name: 'FOLDER', value: folder }, { name: 'RESOURCE', value: 'both' }, { name: 'NAMESPACE', value: 'ALL' }, ...extra],
  resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '100m', memory: '128Mi' } },
  securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
  volumeMounts: [{ name: volume, mountPath: folder }],
});

add({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: meta(RELEASE, { ...releaseLabels, 'app.kubernetes.io/version': '13.3.0', 'helm.sh/chart': 'grafana-14.3.1' }),
  spec: {
    replicas: 1,
    revisionHistoryLimit: 10,
    selector: { matchLabels: releaseLabels },
    strategy: { type: 'RollingUpdate' },
    template: {
      metadata: {
        labels: { ...releaseLabels, 'app.kubernetes.io/version': '13.3.0', 'helm.sh/chart': 'grafana-14.3.1' },
        annotations: { 'checksum/config': 'adf8963b7cf258f850535cfcbb663717b9aba328a48955dd800658a957c06ea0', 'checksum/secret': 'sentinel-checksum-0007', 'kubectl.kubernetes.io/default-container': 'grafana' },
      },
      spec: {
        serviceAccountName: RELEASE,
        automountServiceAccountToken: true,
        securityContext: { fsGroup: 472, runAsGroup: 472, runAsNonRoot: true, runAsUser: 472 },
        enableServiceLinks: true,
        containers: [
          sidecar('grafana-sc-dashboard', '/tmp/dashboards', 'sc-dashboard-volume', [{ name: 'REQ_USERNAME', valueFrom: { secretKeyRef: { name: RELEASE, key: 'admin-user' } } }]),
          sidecar('grafana-sc-datasources', '/etc/grafana/provisioning/datasources', 'sc-datasources-volume'),
          {
            name: 'grafana',
            image: 'docker.io/grafana/grafana:13.3.0-distroless',
            imagePullPolicy: 'IfNotPresent',
            command: ['sh', '-c', 'mkdir -p /tmp/www/api; echo ok > /tmp/www/api/health; exec httpd -f -p 3000 -h /tmp/www'],
            args: ['--config=$(GF_PATHS_CONFIG)'],
            ports: [{ name: 'grafana', containerPort: 3000, protocol: 'TCP' }, { name: 'gossip-tcp', containerPort: 9094, protocol: 'TCP' }, { name: 'gossip-udp', containerPort: 9094, protocol: 'UDP' }, { name: 'profiling', containerPort: 6060, protocol: 'TCP' }],
            env: [
              { name: 'GF_SECURITY_ADMIN_USER', valueFrom: { secretKeyRef: { name: RELEASE, key: 'admin-user' } } },
              { name: 'GF_SECURITY_ADMIN_PASSWORD', valueFrom: { secretKeyRef: { name: RELEASE, key: 'admin-password' } } },
              { name: 'GF_PATHS_DATA', value: '/var/lib/grafana/' },
              { name: 'GF_PATHS_LOGS', value: '/var/log/grafana' },
              { name: 'GF_PATHS_PLUGINS', value: '/var/lib/grafana/plugins' },
              { name: 'GF_PATHS_PROVISIONING', value: '/etc/grafana/provisioning' },
              { name: 'GF_PATHS_CONFIG', value: '/etc/grafana/grafana.ini' },
              { name: 'GF_UNIFIED_STORAGE_INDEX_PATH', value: '/var/lib/grafana-search/bleve' },
              { name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
              { name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
              { name: 'GF_SERVER_ROOT_URL', value: 'http://$(POD_IP):3000/' },
              { name: 'GF_PATHS_DASHBOARDS', value: '$(GF_PATHS_PROVISIONING)/dashboards' },
              { name: 'GOMEMLIMIT', valueFrom: { resourceFieldRef: { resource: 'limits.memory', divisor: '1Mi' } } },
              { name: 'GOMAXPROCS', valueFrom: { resourceFieldRef: { resource: 'limits.cpu', divisor: '1' } } },
            ],
            resources: { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } },
            livenessProbe: { httpGet: { path: '/api/health', port: 'grafana' }, initialDelaySeconds: 3, timeoutSeconds: 30, failureThreshold: 10 },
            readinessProbe: { httpGet: { path: '/api/health', port: 'grafana' }, periodSeconds: 5 },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' }, readOnlyRootFilesystem: true },
            volumeMounts: [
              { name: 'config', mountPath: '/etc/grafana/grafana.ini', subPath: 'grafana.ini' },
              { name: 'storage', mountPath: '/var/lib/grafana' },
              { name: 'search', mountPath: '/var/lib/grafana-search' },
              { name: 'sc-dashboard-volume', mountPath: '/tmp/dashboards' },
              { name: 'sc-dashboard-provider', mountPath: '/etc/grafana/provisioning/dashboards/sc-dashboardproviders.yaml', subPath: 'provider.yaml' },
              { name: 'sc-datasources-volume', mountPath: '/etc/grafana/provisioning/datasources' },
              { name: 'credentials', mountPath: '/etc/grafana/credentials', readOnly: true },
              { name: 'podinfo', mountPath: '/etc/podinfo', readOnly: true },
              { name: 'tmp', mountPath: '/tmp' },
            ],
          },
        ],
        volumes: [
          { name: 'config', configMap: { name: RELEASE } },
          { name: 'sc-dashboard-volume', emptyDir: {} },
          { name: 'sc-dashboard-provider', configMap: { name: `${RELEASE}-config-dashboards` } },
          { name: 'sc-datasources-volume', emptyDir: {} },
          { name: 'credentials', secret: { secretName: RELEASE, items: [{ key: 'admin-user', path: 'user' }, { key: 'admin-password', path: 'password' }] } },
          { name: 'podinfo', downwardAPI: { items: [{ path: 'labels', fieldRef: { fieldPath: 'metadata.labels' } }, { path: 'cpu_limit', resourceFieldRef: { containerName: 'grafana', resource: 'limits.cpu', divisor: '1m' } }] } },
          { name: 'storage', emptyDir: {} },
          { name: 'search', emptyDir: {} },
          { name: 'tmp', emptyDir: {} },
        ],
      },
    },
  },
});

process.stdout.write(`${JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }, null, 2)}\n`);
