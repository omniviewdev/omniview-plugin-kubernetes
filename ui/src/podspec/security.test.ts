import { describe, expect, it } from 'vitest';

import { templateSpecOf } from '../kinds/detail/object';

import { podSpecOf } from './object';
import { podSecurity, type Check, type Level } from './security';
import { failedChecks, labPod, ORACLE, oracleSpec } from './testing';

// The Pod Security Standards applied to a Pod's spec, held to what a real API server says of it. The server's own warnings are the oracle: for each of 60 Pods, the checks it names at baseline and at restricted, so that the verdict of each
// level and the name of each check that fails are the server's, not a reading of the documentation. Then the parts the server does not say: what each container's tiles show, and what it inherits from the Pod.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const spec = (value: Record<string, unknown>) => podSpecOf(value);
const checkOf = (checks: readonly Check[], id: string) => checks.find((check) => check.id === id);

describe('the verdict of the standards on a Pod, against the API server\'s own', () => {
  it.each(ORACLE.map((pod) => [pod.name, pod] as const))('names the checks of baseline and of restricted that the server names for %s', (_name, pod) => {
    const security = podSecurity(podSpecOf(oracleSpec(pod)));
    expect([...security.failed.baseline].sort()).toEqual(failedChecks(pod, 'baseline'));
    expect([...security.failed.restricted].sort()).toEqual(failedChecks(pod, 'restricted'));
  });

  it.each(ORACLE.map((pod) => [pod.name, pod] as const))('puts %s at the level the server\'s warnings say: Privileged if baseline fails, Baseline if only restricted does, else Restricted', (_name, pod) => {
    const expected: Level = failedChecks(pod, 'baseline').length > 0 ? 'privileged' : failedChecks(pod, 'restricted').length > 0 ? 'baseline' : 'restricted';
    expect(podSecurity(podSpecOf(oracleSpec(pod))).level).toBe(expected);
  });
});

describe('the lab\'s Pod, container by container', () => {
  const security = podSecurity(SHOWCASE);
  const level = (id: string) => security.containers.get(id)?.level;

  it('is judged at its worst: a sidecar that adds a capability, and a volume from the node\'s own disk, make the Pod Privileged', () => {
    expect(security.level).toBe('privileged');
    expect([...security.failed.baseline].sort()).toEqual(['hostPath volumes', 'non-default capabilities']);
  });

  it('puts each container at its own level: the one that sets everything is Restricted, the one that sets nothing of its own is Baseline, the ones that add a capability are Privileged', () => {
    expect(level('regular:api')).toBe('restricted');
    expect(level('regular:worker')).toBe('baseline');
    expect(level('init:migrate')).toBe('baseline');
    expect(level('init:proxy')).toBe('privileged');
    expect(level('ephemeral:debugger')).toBe('privileged');
  });

  it('has the same containers in the same order for the tiles as for the spec: init containers, containers, debug containers', () => {
    expect([...security.containers.keys()]).toEqual(['init:migrate', 'init:proxy', 'regular:api', 'regular:worker', 'ephemeral:debugger']);
  });
});

describe('the tiles of a container', () => {
  const api = podSecurity(SHOWCASE).containers.get('regular:api');
  const worker = podSecurity(SHOWCASE).containers.get('regular:worker');

  it('are two rows, the checks of baseline and those of restricted, each with the noun it is drawn with and whether the container passes it', () => {
    expect(api?.baseline.map((check) => [check.id, check.word, check.passed])).toEqual([
      ['privileged', 'Privileged', true],
      ['capabilities-baseline', 'Capabilities', true],
      ['host-port', 'Host port', true],
      ['apparmor', 'AppArmor', true],
      ['selinux', 'SELinux', true],
      ['proc-mount-baseline', '/proc', true],
      ['seccomp-baseline', 'Seccomp', true],
      ['probe-host', 'Probe host', true],
    ]);
    expect(api?.restricted.map((check) => [check.id, check.word, check.passed])).toEqual([
      ['non-root', 'Non-root', true],
      ['user', 'Non-zero UID', true],
      ['escalation', 'Escalation', true],
      ['capabilities-restricted', 'Drop ALL', true],
      ['seccomp-restricted', 'Seccomp', true],
      ['proc-mount-restricted', '/proc', true],
    ]);
  });

  it('fails the checks of the container that sets nothing of its own, and only those of restricted', () => {
    expect(worker?.baseline.every((check) => check.passed)).toBe(true);
    expect(worker?.restricted.filter((check) => !check.passed).map((check) => check.id)).toEqual(['escalation', 'capabilities-restricted']);
  });

  it('says in each tile the value it was judged on, so that a tile\'s tip carries it: the effective value, and not the word of the verdict', () => {
    expect(checkOf(api?.restricted ?? [], 'escalation')).toMatchObject({ value: 'false', inherited: false });
    expect(checkOf(api?.restricted ?? [], 'capabilities-restricted')).toMatchObject({ value: 'drop ALL, add NET_BIND_SERVICE' });
    expect(checkOf(worker?.restricted ?? [], 'escalation')).toMatchObject({ value: 'Unset', passed: false });
    expect(checkOf(api?.baseline ?? [], 'privileged')?.value).toBe('Off');
  });

  it('takes a value from the Pod when the container sets none, and says it did', () => {
    expect(checkOf(api?.restricted ?? [], 'non-root')).toMatchObject({ value: 'true', inherited: true, passed: true });
    expect(checkOf(api?.restricted ?? [], 'seccomp-restricted')).toMatchObject({ value: 'RuntimeDefault', inherited: true, passed: true });
    expect(checkOf(api?.restricted ?? [], 'user')).toMatchObject({ value: '1001', inherited: false });
    expect(checkOf(worker?.restricted ?? [], 'user')).toMatchObject({ value: '1000', inherited: true, passed: true });
  });

  it('prefers the container\'s own value to the Pod\'s, even when it is the worse one', () => {
    const container = podSecurity(spec({ securityContext: { runAsNonRoot: true }, containers: [{ name: 'c', securityContext: { runAsNonRoot: false } }] })).containers.get('regular:c');
    expect(checkOf(container?.restricted ?? [], 'non-root')).toMatchObject({ passed: false, inherited: false, value: 'false' });
  });
});

describe('what a container shows of its security besides its tiles', () => {
  const security = podSecurity(SHOWCASE);

  it('has the capabilities it adds and drops', () => {
    expect(security.containers.get('regular:api')?.capabilities).toEqual({ add: ['NET_BIND_SERVICE'], drop: ['ALL'] });
    expect(security.containers.get('init:proxy')?.capabilities).toEqual({ add: ['NET_ADMIN'], drop: [] });
    expect(security.containers.get('regular:worker')?.capabilities).toEqual({ add: [], drop: [] });
  });

  it('says whether its root file system can be written', () => {
    expect(security.containers.get('regular:api')?.rootFilesystem).toBe('read-only');
    expect(security.containers.get('regular:worker')?.rootFilesystem).toBe('writable');
  });

  it('has the identity it runs as: the user, the group, the groups it belongs to and the group of its volumes, each marked when the Pod set it', () => {
    expect(security.containers.get('regular:api')?.identity).toEqual([
      { id: 'uid', label: 'UID', value: '1001', inherited: false },
      { id: 'gid', label: 'GID', value: '3000', inherited: true },
      { id: 'groups', label: 'Groups', value: '4000', inherited: true },
      { id: 'fsGroup', label: 'fsGroup', value: '2000', inherited: true },
    ]);
    expect(podSecurity(spec({ containers: [{ name: 'c' }] })).containers.get('regular:c')?.identity).toEqual([]);
  });
});

describe('what the Pod answers for itself', () => {
  it('has the checks of the Pod as a whole: its namespaces, the volumes it mounts from the node, its sysctls and its volume types, and the values the Pod sets for its containers, each in a tile of its own', () => {
    const { pod } = podSecurity(spec({ hostNetwork: true, volumes: [{ name: 'v', hostPath: { path: '/x' } }], containers: [{ name: 'c' }] }));
    expect(pod.map((check) => [check.id, check.level, check.passed])).toEqual([
      ['host-namespaces', 'baseline', false],
      ['host-path', 'baseline', false],
      ['sysctls', 'baseline', true],
      ['volume-types', 'restricted', false],
    ]);
    expect(checkOf(pod, 'host-namespaces')?.value).toBe('hostNetwork');
  });

  it('passes every check of a Pod that shares nothing with its node and mounts only the volumes the standards allow', () => {
    const { pod } = podSecurity(spec({ volumes: [{ name: 'a', emptyDir: {} }, { name: 'b', configMap: { name: 'x' } }, { name: 'c', persistentVolumeClaim: { claimName: 'y' } }], containers: [{ name: 'c' }] }));
    expect(pod.every((check) => check.passed)).toBe(true);
  });

  it('says which sysctl is not one of the safe ones', () => {
    const { pod } = podSecurity(spec({ securityContext: { sysctls: [{ name: 'net.ipv4.ip_unprivileged_port_start', value: '0' }, { name: 'kernel.msgmax', value: '1' }] }, containers: [{ name: 'c' }] }));
    expect(checkOf(pod, 'sysctls')).toMatchObject({ passed: false, value: 'kernel.msgmax' });
  });

  it('counts the claims a StatefulSet makes as the volumes of a Pod, which the standards allow', () => {
    const claims = templateSpecOf({ template: { spec: { containers: [{ name: 'c' }] } }, volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: {} }] });
    expect(checkOf(podSecurity(claims).pod, 'volume-types')?.passed).toBe(true);
  });

  it('has a tile for each value that the Pod sets for all its containers, and none for a value it does not set', () => {
    expect(podSecurity(SHOWCASE).pod.map((check) => check.id)).toEqual(['host-namespaces', 'host-path', 'sysctls', 'volume-types', 'non-root-pod', 'user-pod', 'seccomp-pod']);
    expect(checkOf(podSecurity(SHOWCASE).pod, 'seccomp-pod')).toMatchObject({ value: 'RuntimeDefault', passed: true });
    const unconfined = podSecurity(spec({ securityContext: { seccompProfile: { type: 'Unconfined' } }, containers: [{ name: 'c', securityContext: { seccompProfile: { type: 'RuntimeDefault' } } }] }));
    expect(checkOf(unconfined.pod, 'seccomp-pod')).toMatchObject({ passed: false, value: 'Unconfined' });
    expect(unconfined.containers.get('regular:c')?.level).toBe('baseline');
    expect(unconfined.level).toBe('privileged');
  });
});

describe('a Pod that runs on Windows', () => {
  it('is exempt from the checks that are of Linux: escalation, the profile of seccomp, the capabilities; and is not from the one of the root user', () => {
    const { containers, failed } = podSecurity(spec({ os: { name: 'windows' }, containers: [{ name: 'c' }] }));
    expect(failed.restricted).toEqual(['runAsNonRoot != true']);
    expect(containers.get('regular:c')?.level).toBe('baseline');
  });
});

describe('a container that runs as a HostProcess', () => {
  const hostProcess = (value: boolean, rest: Record<string, unknown> = {}) => podSecurity(spec({ hostNetwork: true, ...rest, containers: [{ name: 'c', securityContext: { windowsOptions: { hostProcess: value } } }] }));

  it('fails the check of Baseline whatever the Pod says of its OS, as the server\'s admission visits every container and the OS of a Pod is optional', () => {
    const { containers, failed } = hostProcess(true);
    const found = containers.get('regular:c');
    expect(checkOf(found?.baseline ?? [], 'host-process')).toMatchObject({ passed: false, value: 'true', level: 'baseline' });
    expect(found?.level).toBe('privileged');
    expect(failed.baseline).toContain('hostProcess');
  });

  it('has the tile of the check, passed, for a container that says it is not one, and none for a Linux container that says nothing of it', () => {
    expect(checkOf(hostProcess(false).containers.get('regular:c')?.baseline ?? [], 'host-process')).toMatchObject({ passed: true, value: 'false' });
    expect(checkOf(podSecurity(spec({ containers: [{ name: 'c' }] })).containers.get('regular:c')?.baseline ?? [], 'host-process')).toBeUndefined();
  });
});

describe('what the Pod\'s own tiles say of the values it sets', () => {
  it('is that they are the Pod\'s own: a value is inherited only where a container takes it, and the Pod takes it from nobody', () => {
    const { pod } = podSecurity(SHOWCASE);
    expect(pod.filter((check) => ['non-root-pod', 'user-pod', 'seccomp-pod'].includes(check.id)).map((check) => [check.id, check.inherited])).toEqual([['non-root-pod', false], ['user-pod', false], ['seccomp-pod', false]]);
    expect(podSecurity(SHOWCASE).containers.get('regular:api')?.restricted.find((check) => check.id === 'non-root')?.inherited).toBe(true);
  });

  it('names each container beside its level, so that a Pod that is Privileged says which container makes it so', () => {
    const { containers } = podSecurity(SHOWCASE);
    expect([...containers.values()].map((one) => [one.name, one.level])).toEqual([['migrate', 'baseline'], ['proxy', 'privileged'], ['api', 'restricted'], ['worker', 'baseline'], ['debugger', 'privileged']]);
  });
});

describe('the standards of a spec', () => {
  it('are worked out once for a spec: the panel of each container asks for them, and a spec that is the same has the answer that is the same', () => {
    expect(podSecurity(SHOWCASE)).toBe(podSecurity(SHOWCASE));
    expect(podSecurity(spec({ containers: [{ name: 'c' }] }))).not.toBe(podSecurity(spec({ containers: [{ name: 'c' }] })));
  });
});
