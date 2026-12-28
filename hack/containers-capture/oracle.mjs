// The oracle of the Containers tab's evaluators (CV1-k8s): what a real API server says of Pods that the tab judges. Makes `ui/src/podspec/fixtures/oracle.json`:
//
//   KUBECONFIG=<the cluster's kubeconfig> node hack/containers-capture/oracle.mjs [--context kind-cv1-lab]
//
// Each Pod below is sent to the server as a dry run (nothing is made), in two namespaces that only WARN about the Pod Security Standards, one at `baseline` and one at `restricted`: the warnings are the server's own
// verdict of the Pod for each level, and the returned object is the Pod as the server defaulted it, with the `status.qosClass` it computes. So the fixture holds, for each Pod, the object, its QoS class and the controls
// the server named at each level: the tab's QoS rule and its Pod Security Standards rules are held to those, not to a reading of the documentation.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUTPUT = join(HERE, '../../ui/src/podspec/fixtures/oracle.json');
const IMAGE = 'busybox:1.37.0';
const context = process.argv.includes('--context') ? process.argv[process.argv.indexOf('--context') + 1] : undefined;
const kubectl = (args, input) => {
  const done = spawnSync('kubectl', [...(context === undefined ? [] : ['--context', context]), '--request-timeout=60s', ...args], { input, encoding: 'utf8' });
  return { code: done.status, out: done.stdout, err: done.stderr };
};

const NAMESPACES = { baseline: 'cv1-oracle-baseline', restricted: 'cv1-oracle-restricted' };
for (const [level, name] of Object.entries(NAMESPACES)) {
  const made = kubectl(['create', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'Namespace', metadata: { name, labels: { 'pod-security.kubernetes.io/warn': level, 'pod-security.kubernetes.io/warn-version': 'latest' } } }));
  if (made.code !== 0 && !made.err.includes('AlreadyExists')) throw new Error(made.err);
}

const container = (more = {}) => ({ name: 'c', image: IMAGE, command: ['sleep', '3600'], ...more });
const pod = (name, spec) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name }, spec: { containers: [container()], ...spec } });
const RESTRICTED = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
const resources = (requests, limits) => ({ resources: { ...(requests === undefined ? {} : { requests }), ...(limits === undefined ? {} : { limits }) } });
const BOTH = { cpu: '100m', memory: '64Mi' };

const PODS = [
  // --- Pod Security Standards ---
  pod('pss-restricted-pod-level', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-restricted-container-level', { containers: [container({ securityContext: { ...RESTRICTED, runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' }, capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] } } })] }),
  pod('pss-defaults', {}),
  pod('pss-privileged', { containers: [container({ securityContext: { privileged: true } })] }),
  pod('pss-privileged-false', { containers: [container({ securityContext: { privileged: false } })] }),
  pod('pss-host-network', { hostNetwork: true }),
  pod('pss-host-pid', { hostPID: true }),
  pod('pss-host-ipc', { hostIPC: true }),
  pod('pss-host-path', { containers: [container({ volumeMounts: [{ name: 'host', mountPath: '/host' }] })], volumes: [{ name: 'host', hostPath: { path: '/var/log' } }] }),
  pod('pss-capability-net-admin', { containers: [container({ securityContext: { capabilities: { add: ['NET_ADMIN'] } } })] }),
  pod('pss-capability-chown', { containers: [container({ securityContext: { capabilities: { add: ['CHOWN'] } } })] }),
  pod('pss-capability-sys-admin-with-drop-all', { containers: [container({ securityContext: { ...RESTRICTED, capabilities: { drop: ['ALL'], add: ['SYS_ADMIN'] } } })] }),
  pod('pss-seccomp-unconfined', { containers: [container({ securityContext: { seccompProfile: { type: 'Unconfined' } } })] }),
  pod('pss-seccomp-localhost', { containers: [container({ securityContext: { seccompProfile: { type: 'Localhost', localhostProfile: 'profiles/audit.json' } } })] }),
  pod('pss-apparmor-unconfined', { containers: [container({ securityContext: { appArmorProfile: { type: 'Unconfined' } } })] }),
  pod('pss-selinux-custom-type', { containers: [container({ securityContext: { seLinuxOptions: { type: 'spc_t' } } })] }),
  pod('pss-selinux-user', { containers: [container({ securityContext: { seLinuxOptions: { user: 'system_u' } } })] }),
  pod('pss-host-port', { containers: [container({ ports: [{ containerPort: 8080, hostPort: 8080 }] })] }),
  pod('pss-sysctl-safe', { securityContext: { sysctls: [{ name: 'net.ipv4.ip_unprivileged_port_start', value: '0' }] } }),
  pod('pss-sysctl-unsafe', { securityContext: { sysctls: [{ name: 'kernel.msgmax', value: '65536' }] } }),
  pod('pss-run-as-root-user', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { ...RESTRICTED, runAsUser: 0 } })] }),
  pod('pss-non-root-false', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { ...RESTRICTED, runAsNonRoot: false } })] }),
  pod('pss-escalation-unset', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { capabilities: { drop: ['ALL'] } } })] }),
  pod('pss-drop-not-all', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['NET_RAW'] } } })] }),
  pod('pss-volume-nfs', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED, volumeMounts: [{ name: 'share', mountPath: '/share' }] })], volumes: [{ name: 'share', nfs: { server: 'files.example', path: '/exports' } }] }),
  pod('pss-volume-types-allowed', {
    securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [container({ securityContext: RESTRICTED, volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }, { name: 'meta', mountPath: '/meta' }] })],
    volumes: [{ name: 'tmp', emptyDir: {} }, { name: 'meta', downwardAPI: { items: [{ path: 'name', fieldRef: { fieldPath: 'metadata.name' } }] } }],
  }),
  pod('pss-init-privileged', { initContainers: [{ name: 'init', image: IMAGE, command: ['true'], securityContext: { privileged: true } }] }),
  pod('pss-two-containers', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ name: 'a', securityContext: RESTRICTED }), container({ name: 'b' })] }),
  pod('pss-probe-host', { containers: [container({ livenessProbe: { httpGet: { host: 'example.test', path: '/', port: 8080 } } })] }),
  pod('pss-proc-mount-unmasked', { hostUsers: false, containers: [container({ securityContext: { procMount: 'Unmasked' } })] }),
  pod('pss-selinux-container-t', { containers: [container({ securityContext: { seLinuxOptions: { type: 'container_t' } } })] }),
  pod('pss-apparmor-localhost', { containers: [container({ securityContext: { appArmorProfile: { type: 'Localhost', localhostProfile: 'k8s-apparmor-example' } } })] }),
  pod('pss-seccomp-pod-unconfined', { securityContext: { seccompProfile: { type: 'Unconfined' } } }),
  pod('pss-host-port-zero', { containers: [container({ ports: [{ containerPort: 8080, hostPort: 0 }] })] }),
  pod('pss-lifecycle-host', { containers: [container({ lifecycle: { preStop: { httpGet: { host: 'example.test', path: '/', port: 8080 } } } })] }),
  pod('pss-tcp-probe-host', { containers: [container({ readinessProbe: { tcpSocket: { host: 'example.test', port: 8080 } } })] }),
  pod('pss-run-as-user-pod-zero', { securityContext: { runAsUser: 0, runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-non-root-pod-container-unset', { securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-init-restricted', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, initContainers: [{ name: 'init', image: IMAGE, command: ['true'], securityContext: RESTRICTED }], containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-init-not-restricted', { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } }, initContainers: [{ name: 'init', image: IMAGE, command: ['true'] }], containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-volume-types-more', {
    securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [container({ securityContext: RESTRICTED, volumeMounts: [{ name: 'cm', mountPath: '/cm' }, { name: 'sec', mountPath: '/sec' }, { name: 'proj', mountPath: '/proj' }] })],
    volumes: [{ name: 'cm', configMap: { name: 'x' } }, { name: 'sec', secret: { secretName: 'x' } }, { name: 'proj', projected: { sources: [{ configMap: { name: 'x' } }] } }],
  }),
  pod('pss-windows-defaults', { os: { name: 'windows' }, nodeSelector: { 'kubernetes.io/os': 'windows' }, containers: [container({ image: 'mcr.microsoft.com/windows/nanoserver:ltsc2022', command: ['cmd'] })] }),
  pod('pss-windows-host-process', {
    os: { name: 'windows' },
    nodeSelector: { 'kubernetes.io/os': 'windows' },
    hostNetwork: true,
    securityContext: { windowsOptions: { hostProcess: true, runAsUserName: 'NT AUTHORITY\\SYSTEM' } },
    containers: [container({ image: 'mcr.microsoft.com/windows/nanoserver:ltsc2022', command: ['cmd'] })],
  }),
  pod('pss-windows-container-host-process', {
    os: { name: 'windows' },
    nodeSelector: { 'kubernetes.io/os': 'windows' },
    hostNetwork: true,
    securityContext: { windowsOptions: { hostProcess: true, runAsUserName: 'NT AUTHORITY\\SYSTEM' } },
    containers: [container({ image: 'mcr.microsoft.com/windows/nanoserver:ltsc2022', command: ['cmd'], securityContext: { windowsOptions: { hostProcess: true, runAsUserName: 'NT AUTHORITY\\SYSTEM' } } })],
  }),
  pod('pss-userns-restricted-ok', { hostUsers: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED })] }),
  pod('pss-userns-run-as-user-zero', { hostUsers: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { ...RESTRICTED, runAsUser: 0 } })] }),
  pod('pss-userns-non-root-false', { hostUsers: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: { ...RESTRICTED, runAsNonRoot: false } })] }),
  pod('pss-userns-pod-run-as-user-zero', { hostUsers: false, securityContext: { runAsUser: 0, seccompProfile: { type: 'RuntimeDefault' } }, containers: [container({ securityContext: RESTRICTED })] }),
  // --- QoS ---
  pod('qos-guaranteed', { containers: [container(resources(BOTH, BOTH))] }),
  pod('qos-burstable', { containers: [container(resources(BOTH))] }),
  pod('qos-besteffort', {}),
  pod('qos-limits-only', { containers: [container(resources(undefined, BOTH))] }),
  pod('qos-memory-limit-only', { containers: [container(resources(undefined, { memory: '64Mi' }))] }),
  pod('qos-cpu-limit-only', { containers: [container(resources(undefined, { cpu: '100m' }))] }),
  pod('qos-mixed-containers', { containers: [container({ name: 'a', ...resources(BOTH, BOTH) }), container({ name: 'b' })] }),
  pod('qos-two-guaranteed', { containers: [container({ name: 'a', ...resources(BOTH, BOTH) }), container({ name: 'b', ...resources({ cpu: '1', memory: '1Gi' }, { cpu: '1', memory: '1Gi' }) })] }),
  pod('qos-init-burstable', { initContainers: [{ name: 'init', image: IMAGE, command: ['true'], ...resources(BOTH) }], containers: [container(resources(BOTH, BOTH))] }),
  pod('qos-init-guaranteed', { initContainers: [{ name: 'init', image: IMAGE, command: ['true'], ...resources({ cpu: '200m', memory: '128Mi' }, { cpu: '200m', memory: '128Mi' }) }], containers: [container(resources(BOTH, BOTH))] }),
  pod('qos-sidecar', { initContainers: [{ name: 'side', image: IMAGE, restartPolicy: 'Always', command: ['sleep', '3600'], ...resources(BOTH, BOTH) }], containers: [container(resources(BOTH, BOTH))] }),
  pod('qos-ephemeral-storage-extra', { containers: [container(resources({ ...BOTH, 'ephemeral-storage': '1Gi' }, BOTH))] }),
  pod('qos-requests-below-limits', { containers: [container(resources({ cpu: '50m', memory: '32Mi' }, BOTH))] }),
  pod('qos-pod-level', { resources: { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } } }),
  pod('qos-pod-level-limits-only', { resources: { limits: { cpu: '1', memory: '1Gi' } } }),
  // --- the sidecar and init peak ---
  pod('peak-init-sidecars', {
    initContainers: [
      { name: 'first', image: IMAGE, command: ['true'], ...resources({ cpu: '300m', memory: '100Mi' }) },
      { name: 'side', image: IMAGE, restartPolicy: 'Always', command: ['sleep', '3600'], ...resources({ cpu: '100m', memory: '50Mi' }) },
      { name: 'second', image: IMAGE, command: ['true'], ...resources({ cpu: '500m', memory: '200Mi' }) },
    ],
    containers: [container(resources({ cpu: '200m', memory: '64Mi' }))],
  }),
];

const warnings = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('Warning:'))
    .map((line) => line.slice('Warning:'.length).trim());

const fixtures = [];
for (const entry of PODS) {
  const asked = {};
  let object;
  for (const [level, namespace] of Object.entries(NAMESPACES)) {
    const done = kubectl(['create', '--dry-run=server', '-n', namespace, '-o', 'json', '-f', '-'], JSON.stringify(entry));
    if (done.code !== 0) {
      // The server refused the Pod itself: the fixture says why and holds no object, so a test that needs one is not given a Pod that never existed.
      asked[level] = { refused: done.err.trim() };
      continue;
    }

    asked[level] = { warnings: warnings(done.err) };
    object ??= JSON.parse(done.out);
  }

  fixtures.push({ name: entry.metadata.name, ...(object === undefined ? {} : { object }), warn: asked });
}

const version = JSON.parse(kubectl(['version', '-o', 'json']).out).serverVersion.gitVersion;
writeFileSync(OUTPUT, `${JSON.stringify({ serverVersion: version, pods: fixtures }, null, 2)}\n`);
process.stdout.write(`${fixtures.length} Pods from ${version}; refused: ${fixtures.filter((one) => one.object === undefined).map((one) => one.name).join(', ') || 'none'}\n`);
