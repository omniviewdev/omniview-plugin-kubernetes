import { entryIdOf, type ContainerKind } from './containers';
import { perSpec } from './memo';
import { CLAIM_TEMPLATE, type ContainerSpec, type PodSpecDetail, type Probe, type ProbeAction, type SecurityContext } from './object';

// The Pod Security Standards (https://kubernetes.io/docs/concepts/security/pod-security-standards/) applied to a Pod's spec, as the API server's own admission applies them: a check is named as the server's warning names it, so a Pod is
// held to the server's verdict, which the tests do for 60 Pods of a real cluster. A container is judged by what it runs with: its own value, else the Pod's, which is what the kubelet does. Pure and time-free.

export type Level = 'privileged' | 'baseline' | 'restricted';

/** The profile a check belongs to: Baseline's are the ones a Pod must pass to be Baseline, Restricted's the ones it must pass beside them to be Restricted. */
export type CheckLevel = 'baseline' | 'restricted';

/** One check, with what a tile of it says. */
export type Check = {
  /** What names the tile in its row. */
  readonly id: string;
  /** The name the API server's warning gives the check at its level. */
  readonly name: string;
  readonly level: CheckLevel;
  /** The noun a tile is drawn with. */
  readonly word: string;
  readonly passed: boolean;
  /** The value the check was judged on, for the tile's tip: the effective value, and not the word of the verdict. */
  readonly value: string;
  /** The value is the Pod's, not the container's. */
  readonly inherited: boolean;
};

export type IdentityFact = {
  readonly id: 'uid' | 'gid' | 'groups' | 'fsGroup';
  readonly label: string;
  readonly value: string;
  readonly inherited: boolean;
};

export type ContainerSecurity = {
  readonly name: string;
  readonly level: Level;
  /** The tiles of the Baseline row, and of the Restricted row. */
  readonly baseline: readonly Check[];
  readonly restricted: readonly Check[];
  readonly capabilities: { readonly add: readonly string[]; readonly drop: readonly string[] };
  readonly rootFilesystem: 'read-only' | 'writable';
  readonly identity: readonly IdentityFact[];
};

export type PodSecurity = {
  /** The Pod's level: the worst of its containers' and its own. */
  readonly level: Level;
  /** The names of the checks the Pod fails at each level, as the API server says them, sorted. */
  readonly failed: { readonly baseline: readonly string[]; readonly restricted: readonly string[] };
  /** The checks of the Pod as a whole, and the values it sets for its containers. */
  readonly pod: readonly Check[];
  /** By the id of the container's entry in the tab: init containers, containers, debug containers. */
  readonly containers: ReadonlyMap<string, ContainerSecurity>;
};

// --- what the standards allow ---------------------------------------------------------------------------------------------------------------------------------------

const BASELINE_CAPABILITIES: readonly string[] = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];
const RESTRICTED_CAPABILITIES: readonly string[] = ['NET_BIND_SERVICE'];

const SAFE_SYSCTLS: readonly string[] = [
  'kernel.shm_rmid_forced',
  'net.ipv4.ip_local_port_range',
  'net.ipv4.ip_unprivileged_port_start',
  'net.ipv4.tcp_syncookies',
  'net.ipv4.ping_group_range',
  'net.ipv4.ip_local_reserved_ports',
  'net.ipv4.tcp_keepalive_time',
  'net.ipv4.tcp_fin_timeout',
  'net.ipv4.tcp_keepalive_intvl',
  'net.ipv4.tcp_keepalive_probes',
];

/** The types of SELinux that a Pod may set at baseline; the user and the role it may not set at all. */
const SELINUX_TYPES: readonly string[] = ['container_t', 'container_init_t', 'container_kvm_t', 'container_engine_t'];

const VOLUME_TYPES: readonly string[] = ['configMap', 'csi', 'downwardAPI', 'emptyDir', 'ephemeral', 'persistentVolumeClaim', 'projected', 'secret'];

/** The profiles of seccomp and of AppArmor that a Pod may name. */
const PROFILES: readonly string[] = ['RuntimeDefault', 'Localhost'];

// A Pod that has a user namespace of its own (`hostUsers: false`) is root in its container and nobody on the node: the standards let it set the /proc mount (at Baseline) and do not ask it to run as a user that is not root.

/** The checks of Baseline that Restricted replaces with a stricter one of its own name: the volumes of the node, and the capabilities. */
const REPLACED = new Set(['host-path', 'capabilities-baseline']);

// --- one check ---------------------------------------------------------------------------------------------------------------------------------------------------------

type Spec = { readonly id: string; readonly name: string; readonly level: CheckLevel; readonly word: string };

const make = ({ id, name, level, word }: Spec, passed: boolean, value: string, inherited = false): Check => ({ id, name, level, word, passed, value, inherited });

/** What a container runs with: its own value, else the Pod's. */
function effective<T>(own: T | undefined, pods: T | undefined): { readonly value: T | undefined; readonly inherited: boolean } {
  return own === undefined ? { value: pods, inherited: pods !== undefined } : { value: own, inherited: false };
}

const text = (value: string | number | boolean | undefined): string => (value === undefined ? 'Unset' : String(value));

/** The hosts a probe or a hook asks of: the platform only allows the Pod's own address at Baseline. */
function hostOf(action: ProbeAction | undefined): string | undefined {
  return action !== undefined && (action.kind === 'httpGet' || action.kind === 'tcpSocket') && action.host !== undefined && action.host !== '' ? action.host : undefined;
}

function probeHosts(container: ContainerSpec): readonly string[] {
  const probes: ReadonlyArray<Probe | undefined> = [container.startupProbe, container.livenessProbe, container.readinessProbe];
  return [...probes.map((probe) => hostOf(probe?.action)), hostOf(container.lifecycle?.postStart), hostOf(container.lifecycle?.preStop)].filter((host): host is string => host !== undefined);
}

function selinuxValue(options: SecurityContext['seLinuxOptions']): { readonly passed: boolean; readonly value: string } {
  if (options === undefined) {
    return { passed: true, value: 'Unset' };
  }

  const { type, user, role, level } = options;
  const set = Object.entries({ type, user, role, level }).flatMap(([key, value]) => (value === undefined || value === '' ? [] : [`${key} ${value}`]));
  const passed = (type === undefined || type === '' || SELINUX_TYPES.includes(type)) && (user === undefined || user === '') && (role === undefined || role === '');
  return { passed, value: set.length === 0 ? 'Unset' : set.join(', ') };
}

const capabilitiesText = (add: readonly string[], drop: readonly string[]): string => {
  const parts = [...(drop.length === 0 ? [] : [`drop ${drop.join(', ')}`]), ...(add.length === 0 ? [] : [`add ${add.join(', ')}`])];
  return parts.length === 0 ? 'None' : parts.join(', ');
};

// --- a container ------------------------------------------------------------------------------------------------------------------------------------------------------

function baselineChecks(container: ContainerSpec, spec: PodSpecDetail, windows: boolean): readonly Check[] {
  const own = container.securityContext;
  const pod = spec.securityContext;
  const add = own?.capabilities?.add ?? [];
  const ports = container.ports.flatMap((port) => (port.hostPort !== undefined && port.hostPort > 0 ? [String(port.hostPort)] : []));
  const appArmor = effective(own?.appArmorProfile?.type, pod?.appArmorProfile?.type);
  const seccomp = effective(own?.seccompProfile?.type, pod?.seccompProfile?.type);
  const selinux = selinuxValue(own?.seLinuxOptions);
  const proc = own?.procMount;
  const hosts = probeHosts(container);
  const hostProcess = effective(own?.windowsOptions?.hostProcess, pod?.windowsOptions?.hostProcess);
  return [
    make({ id: 'privileged', name: 'privileged', level: 'baseline', word: 'Privileged' }, own?.privileged !== true, own?.privileged === true ? 'On' : 'Off'),
    make({ id: 'capabilities-baseline', name: 'non-default capabilities', level: 'baseline', word: 'Capabilities' }, add.every((name) => BASELINE_CAPABILITIES.includes(name)), add.length === 0 ? 'Default' : `add ${add.join(', ')}`),
    make({ id: 'host-port', name: 'hostPort', level: 'baseline', word: 'Host port' }, ports.length === 0, ports.length === 0 ? 'None' : ports.join(', ')),
    make({ id: 'apparmor', name: 'forbidden AppArmor profile', level: 'baseline', word: 'AppArmor' }, appArmor.value === undefined || PROFILES.includes(appArmor.value), text(appArmor.value), appArmor.inherited),
    make({ id: 'selinux', name: 'seLinuxOptions', level: 'baseline', word: 'SELinux' }, selinux.passed, selinux.value),
    make({ id: 'proc-mount-baseline', name: 'procMount', level: 'baseline', word: '/proc' }, proc === undefined || proc === 'Default' || spec.hostUsers === false, proc ?? 'Default'),
    make({ id: 'seccomp-baseline', name: 'seccompProfile', level: 'baseline', word: 'Seccomp' }, seccomp.value !== 'Unconfined', text(seccomp.value), seccomp.inherited),
    make({ id: 'probe-host', name: 'probe or lifecycle host', level: 'baseline', word: 'Probe host' }, hosts.length === 0, hosts[0] ?? 'None'),
    // The server's check of HostProcess visits every container, whatever the OS the Pod names (it is optional): a container that says it is one has the tile on Linux too.
    ...(windows || hostProcess.value !== undefined ? [make({ id: 'host-process', name: 'hostProcess', level: 'baseline', word: 'Host process' }, hostProcess.value !== true, text(hostProcess.value), hostProcess.inherited)] : []),
  ];
}

function restrictedChecks(container: ContainerSpec, spec: PodSpecDetail, windows: boolean): readonly Check[] {
  const own = container.securityContext;
  const pod = spec.securityContext;
  const nonRoot = effective(own?.runAsNonRoot, pod?.runAsNonRoot);
  const user = effective(own?.runAsUser, pod?.runAsUser);
  const seccomp = effective(own?.seccompProfile?.type, pod?.seccompProfile?.type);
  const add = own?.capabilities?.add ?? [];
  const drop = own?.capabilities?.drop ?? [];
  const proc = own?.procMount;
  const namespaced = spec.hostUsers === false;
  return [
    make({ id: 'non-root', name: 'runAsNonRoot != true', level: 'restricted', word: 'Non-root' }, namespaced || nonRoot.value === true, text(nonRoot.value), nonRoot.inherited),
    make({ id: 'user', name: 'runAsUser=0', level: 'restricted', word: 'Non-zero UID' }, namespaced || user.value !== 0, text(user.value), user.inherited),
    // The checks of Linux are not asked of a Pod that runs on Windows.
    ...(windows ? [] : [make({ id: 'escalation', name: 'allowPrivilegeEscalation != false', level: 'restricted', word: 'Escalation' }, own?.allowPrivilegeEscalation === false, text(own?.allowPrivilegeEscalation))]),
    ...(windows
      ? []
      : [make({ id: 'capabilities-restricted', name: 'unrestricted capabilities', level: 'restricted', word: 'Drop ALL' }, drop.includes('ALL') && add.every((name) => RESTRICTED_CAPABILITIES.includes(name)), capabilitiesText(add, drop))]),
    ...(windows ? [] : [make({ id: 'seccomp-restricted', name: 'seccompProfile', level: 'restricted', word: 'Seccomp' }, seccomp.value !== undefined && PROFILES.includes(seccomp.value), text(seccomp.value), seccomp.inherited)]),
    make({ id: 'proc-mount-restricted', name: 'procMount', level: 'restricted', word: '/proc' }, proc === undefined || proc === 'Default', proc ?? 'Default'),
  ];
}

const levelOf = (checks: readonly Check[]): Level => {
  const failing = checks.filter((check) => !check.passed);
  return failing.some((check) => check.level === 'baseline') ? 'privileged' : failing.length > 0 ? 'baseline' : 'restricted';
};

function identityOf(container: ContainerSpec, spec: PodSpecDetail): readonly IdentityFact[] {
  const own = container.securityContext;
  const pod = spec.securityContext;
  const uid = effective(own?.runAsUser, pod?.runAsUser);
  const gid = effective(own?.runAsGroup, pod?.runAsGroup);
  const facts: ReadonlyArray<IdentityFact | undefined> = [
    uid.value === undefined ? undefined : { id: 'uid', label: 'UID', value: String(uid.value), inherited: uid.inherited },
    gid.value === undefined ? undefined : { id: 'gid', label: 'GID', value: String(gid.value), inherited: gid.inherited },
    pod?.supplementalGroups === undefined || pod.supplementalGroups.length === 0 ? undefined : { id: 'groups', label: 'Groups', value: pod.supplementalGroups.join(', '), inherited: true },
    pod?.fsGroup === undefined ? undefined : { id: 'fsGroup', label: 'fsGroup', value: String(pod.fsGroup), inherited: true },
  ];
  return facts.filter((fact): fact is IdentityFact => fact !== undefined);
}

// --- the Pod ------------------------------------------------------------------------------------------------------------------------------------------------------------

function podChecks(spec: PodSpecDetail, windows: boolean): readonly Check[] {
  const pod = spec.securityContext;
  const namespaces = [spec.hostNetwork === true ? 'hostNetwork' : undefined, spec.hostPID === true ? 'hostPID' : undefined, spec.hostIPC === true ? 'hostIPC' : undefined].filter((name): name is string => name !== undefined);
  const hostPaths = spec.volumes.filter((volume) => volume.kind === 'hostPath').map((volume) => volume.name);
  const unsafe = (pod?.sysctls ?? []).map((sysctl) => sysctl.name).filter((name) => !SAFE_SYSCTLS.includes(name));
  const restrictedKinds = [...new Set(spec.volumes.flatMap((volume) => (volume.kind === undefined || volume.kind === CLAIM_TEMPLATE || VOLUME_TYPES.includes(volume.kind) ? [] : [volume.kind])))];
  const seccomp = pod?.seccompProfile?.type;
  const apparmor = pod?.appArmorProfile?.type;
  const selinux = pod?.seLinuxOptions === undefined ? undefined : selinuxValue(pod.seLinuxOptions);
  return [
    make({ id: 'host-namespaces', name: 'host namespaces', level: 'baseline', word: 'Host namespaces' }, namespaces.length === 0, namespaces.length === 0 ? 'None' : namespaces.join(', ')),
    make({ id: 'host-path', name: 'hostPath volumes', level: 'baseline', word: 'Host path' }, hostPaths.length === 0, hostPaths.length === 0 ? 'None' : hostPaths.join(', ')),
    make({ id: 'sysctls', name: 'forbidden sysctls', level: 'baseline', word: 'Sysctls' }, unsafe.length === 0, unsafe.length > 0 ? unsafe.join(', ') : (pod?.sysctls ?? []).length === 0 ? 'None' : (pod?.sysctls ?? []).map((sysctl) => sysctl.name).join(', ')),
    make({ id: 'volume-types', name: 'restricted volume types', level: 'restricted', word: 'Volume types' }, restrictedKinds.length === 0, restrictedKinds.length === 0 ? 'Allowed' : restrictedKinds.join(', ')),
    // The values the Pod sets for all its containers, each in a tile of its own once it is set.
    ...(pod?.runAsNonRoot === undefined ? [] : [make({ id: 'non-root-pod', name: 'runAsNonRoot != true', level: 'restricted', word: 'Non-root' }, spec.hostUsers === false || pod.runAsNonRoot, String(pod.runAsNonRoot))]),
    ...(pod?.runAsUser === undefined ? [] : [make({ id: 'user-pod', name: 'runAsUser=0', level: 'restricted', word: 'Non-zero UID' }, spec.hostUsers === false || pod.runAsUser !== 0, String(pod.runAsUser))]),
    ...(seccomp === undefined
      ? []
      : [make({ id: 'seccomp-pod', name: 'seccompProfile', level: seccomp === 'Unconfined' ? 'baseline' : 'restricted', word: 'Seccomp' }, !windows && PROFILES.includes(seccomp), seccomp)]),
    ...(apparmor === undefined ? [] : [make({ id: 'apparmor-pod', name: 'forbidden AppArmor profile', level: 'baseline', word: 'AppArmor' }, PROFILES.includes(apparmor), apparmor)]),
    ...(selinux === undefined ? [] : [make({ id: 'selinux-pod', name: 'seLinuxOptions', level: 'baseline', word: 'SELinux' }, selinux.passed, selinux.value)]),
    ...(pod?.windowsOptions?.hostProcess === undefined ? [] : [make({ id: 'host-process-pod', name: 'hostProcess', level: 'baseline', word: 'Host process' }, !pod.windowsOptions.hostProcess, String(pod.windowsOptions.hostProcess))]),
  ];
}

const sorted = (names: Iterable<string>): readonly string[] => [...new Set(names)].sort();

function securityOf(spec: PodSpecDetail): PodSecurity {
  const windows = spec.osName === 'windows';
  const listed: ReadonlyArray<readonly [ContainerKind, readonly ContainerSpec[]]> = [['init', spec.initContainers ?? []], ['regular', spec.containers ?? []], ['ephemeral', spec.ephemeralContainers ?? []]];
  const containers = new Map<string, ContainerSecurity>();
  const all: Check[] = [...podChecks(spec, windows)];
  const pod = [...all];
  for (const [kind, specs] of listed) {
    for (const container of specs) {
      const baseline = baselineChecks(container, spec, windows);
      const restricted = restrictedChecks(container, spec, windows);
      all.push(...baseline, ...restricted);
      containers.set(entryIdOf(kind, container.name), {
        name: container.name,
        level: levelOf([...baseline, ...restricted]),
        baseline,
        restricted,
        capabilities: { add: container.securityContext?.capabilities?.add ?? [], drop: container.securityContext?.capabilities?.drop ?? [] },
        rootFilesystem: container.securityContext?.readOnlyRootFilesystem === true ? 'read-only' : 'writable',
        identity: identityOf(container, spec),
      });
    }
  }

  const failing = all.filter((check) => !check.passed);
  return {
    level: levelOf(all),
    failed: {
      baseline: sorted(failing.filter((check) => check.level === 'baseline').map((check) => check.name)),
      restricted: sorted(failing.filter((check) => check.level === 'restricted' || !REPLACED.has(check.id)).map((check) => check.name)),
    },
    pod,
    containers,
  };
}

/** The standards applied to a spec: the checks of each container and of the Pod, the level of each, and the names the API server would give the Pod's failures at each profile. Worked out once for a spec. */
export const podSecurity = perSpec(securityOf);
