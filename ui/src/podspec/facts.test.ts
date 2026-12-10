import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { podFacts, runtimeFacts, templateTags } from './facts';
import { podSpecOf } from './object';
import type { PodSpecSubject } from './subject';
import { containerNamed, labPod, labTemplate } from './testing';

// What the Pod entry says in words and numbers that no chart says: addresses, the account the Pod runs as, the settings of its network and of its lifetime that are not the defaults, and, for a workload's template, the labels and annotations
// its Pods are made with. And what a container says of how it runs that is not the default.

const POD = toPodDetail(labPod('showcase'));
const podSubject: PodSpecSubject = { mode: 'pod', pod: POD, addressKey: undefined };
const templateSubject = (spec: Record<string, unknown>, more: Partial<Extract<PodSpecSubject, { mode: 'template' }>> = {}): PodSpecSubject => ({
  mode: 'template',
  spec: podSpecOf(spec),
  labels: {},
  annotations: {},
  namespace: 'shop',
  addressKey: undefined,
  selector: undefined,
  ...more,
});
const factOf = (subject: PodSpecSubject, id: string) => podFacts(subject).find((fact) => fact.id === id);

describe('the facts of the lab\'s Pod', () => {
  it('are the addresses it was given, the account it runs as and the settings that are not the defaults, and no more', () => {
    expect(podFacts(podSubject).map((fact) => fact.id)).toEqual(['podIPs', 'hostIPs', 'serviceAccount', 'gracePeriod']);
  });

  it('have the addresses of the Pod and of its node as text in the code face, one for each family', () => {
    expect(factOf(podSubject, 'podIPs')).toEqual({ id: 'podIPs', label: 'Pod IPs', value: { kind: 'chips', chips: [expect.stringMatching(/^10\./) as unknown], mono: true } });
    expect(factOf(podSubject, 'hostIPs')?.value).toMatchObject({ kind: 'chips', mono: true });
  });

  it('have the service account as a reference to the object, in the namespace of the Pod', () => {
    expect(factOf(podSubject, 'serviceAccount')?.value).toEqual({ kind: 'ref', ref: { group: '', kind: 'ServiceAccount', name: 'default', namespace: 'cv1' }, text: 'default' });
  });

  it('say the grace period that is not 30 seconds, in words', () => {
    expect(factOf(podSubject, 'gracePeriod')).toMatchObject({ label: 'Grace period', value: { kind: 'text', text: '45 s' } });
  });
});

describe('the facts of a template', () => {
  it('have no address, since it has no Pod, and take the service account and the namespace from the template', () => {
    const subject = templateSubject({ serviceAccountName: 'deployer', containers: [{ name: 'c' }] });
    expect(podFacts(subject).map((fact) => fact.id)).toEqual(['serviceAccount']);
    expect(factOf(subject, 'serviceAccount')?.value).toEqual({ kind: 'ref', ref: { group: '', kind: 'ServiceAccount', name: 'deployer', namespace: 'shop' }, text: 'deployer' });
  });

  it('are none for a template that sets nothing that is not a default', () => {
    expect(podFacts(templateSubject({ containers: [{ name: 'c' }] }))).toEqual([]);
  });
});

describe('the settings that are said when they are not the defaults', () => {
  const facts = (spec: Record<string, unknown>) => podFacts(templateSubject(spec)).map((fact) => [fact.id, fact.value]);

  it('are the DNS policy and the configuration of the resolver, with the aliases of hosts and the names the Pod gives itself', () => {
    expect(
      facts({
        dnsPolicy: 'None',
        dnsConfig: { nameservers: ['1.1.1.1'], searches: ['svc.local'], options: [{ name: 'ndots', value: '2' }, { name: 'edns0' }] },
        hostAliases: [{ ip: '10.0.0.5', hostnames: ['legacy.local', 'old.local'] }],
        hostname: 'api-0',
        subdomain: 'shop',
        setHostnameAsFQDN: true,
        hostnameOverride: 'override',
      }),
    ).toEqual([
      ['dnsPolicy', { kind: 'text', text: 'None' }],
      ['nameservers', { kind: 'chips', chips: ['1.1.1.1'], mono: true }],
      ['searches', { kind: 'chips', chips: ['svc.local'], mono: true }],
      ['resolverOptions', { kind: 'chips', chips: ['ndots:2', 'edns0'], mono: true }],
      ['hostAliases', { kind: 'chips', chips: ['10.0.0.5 → legacy.local, old.local'], mono: true }],
      ['hostname', { kind: 'text', text: 'api-0', mono: true }],
      ['subdomain', { kind: 'text', text: 'shop', mono: true }],
      ['fqdn', { kind: 'text', text: 'On' }],
      ['hostnameOverride', { kind: 'text', text: 'override', mono: true }],
    ]);
  });

  it('are the account\'s token when it is not mounted, the links to the Services when they are off, and the namespaces the Pod shares', () => {
    expect(facts({ automountServiceAccountToken: false, enableServiceLinks: false, hostUsers: false, shareProcessNamespace: true })).toEqual([
      ['token', { kind: 'text', text: 'Not mounted' }],
      ['serviceLinks', { kind: 'text', text: 'Off' }],
      ['userNamespace', { kind: 'text', text: 'Own' }],
      ['processNamespace', { kind: 'text', text: 'Shared' }],
    ]);
  });

  it('are the restart policy that is not Always, the deadline, the operating system and the secrets the images are pulled with', () => {
    expect(facts({ restartPolicy: 'OnFailure', activeDeadlineSeconds: 600, os: { name: 'linux' }, imagePullSecrets: [{ name: 'registry' }] })).toEqual([
      ['restartPolicy', { kind: 'text', text: 'OnFailure' }],
      ['deadline', { kind: 'text', text: '10 min' }],
      ['os', { kind: 'text', text: 'linux' }],
      ['pullSecrets', { kind: 'refs', refs: [{ ref: { group: '', kind: 'Secret', name: 'registry', namespace: 'shop' }, text: 'registry' }] }],
    ]);
  });

  it('are the gates that hold the Pod, with what the Pod says of each as a condition, the claims of devices and the overhead of its runtime', () => {
    const subject: PodSpecSubject = {
      mode: 'pod',
      addressKey: undefined,
      pod: toPodDetail({
        metadata: { namespace: 'ns' },
        spec: { containers: [], readinessGates: [{ conditionType: 'example.io/ready' }, { conditionType: 'example.io/other' }], resourceClaims: [{ name: 'gpu' }], overhead: { cpu: '250m', memory: '120Mi' } },
        status: { conditions: [{ type: 'example.io/ready', status: 'True' }] },
      }),
    };
    expect(podFacts(subject).map((fact) => [fact.id, fact.value])).toEqual([
      ['readinessGates', { kind: 'chips', chips: ['example.io/ready · True', 'example.io/other'] }],
      ['resourceClaims', { kind: 'chips', chips: ['gpu'] }],
      ['overhead', { kind: 'chips', chips: ['CPU 250 mCPU', 'Memory 120 MiB'] }],
    ]);
  });
});

describe('the labels and annotations of a template', () => {
  it('are the ones its Pods are made with, the keys sorted, the annotations that can hold a credential masked, and those of the controller itself are not here', () => {
    const subject = templateSubject({ containers: [] }, { labels: { b: '2', a: '1' }, annotations: { 'cv1/owner': 'shop', 'cv1/api-token': 'sentinel-annotation-0004' } });
    const tags = templateTags(subject);
    expect(tags.labels.map((tag) => [tag.key, tag.value])).toEqual([['a', '1'], ['b', '2']]);
    expect(tags.annotations).toEqual([
      { key: 'cv1/api-token', value: undefined, protected: true },
      { key: 'cv1/owner', value: 'shop', protected: false },
    ]);
    expect(JSON.stringify(tags)).not.toContain('sentinel');
  });

  it('are none for a Pod, whose own labels and annotations the Overview says', () => {
    expect(templateTags(podSubject)).toEqual({ labels: [], annotations: [] });
  });
});

describe('how a container runs, when it is not the default', () => {
  const api = containerNamed(POD.spec, 'api');
  const status = POD.status.containerStatuses?.find((candidate) => candidate.name === 'api');

  it('is the user and the groups the runtime started it with', () => {
    expect(runtimeFacts(api, status)).toEqual([{ id: 'runsAs', label: 'Runs as', value: { kind: 'text', text: 'UID 1001 · GID 3000 · groups 2000, 3000, 4000', mono: true } }]);
  });

  it('is the terminal and the standard input it is given, the file its last words are read from, and the policy that reads them', () => {
    const container = containerNamed(podSpecOf({ containers: [{ name: 'c', tty: true, stdin: true, stdinOnce: true, terminationMessagePath: '/tmp/why', terminationMessagePolicy: 'FallbackToLogsOnError' }] }), 'c');
    expect(runtimeFacts(container, undefined).map((fact) => [fact.id, fact.value])).toEqual([
      ['tty', { kind: 'text', text: 'On' }],
      ['stdin', { kind: 'text', text: 'On' }],
      ['stdinOnce', { kind: 'text', text: 'On' }],
      ['terminationMessage', { kind: 'text', text: '/tmp/why', mono: true }],
      ['terminationPolicy', { kind: 'text', text: 'FallbackToLogsOnError' }],
    ]);
  });

  it('is the restart a container asks for when it exits with a code, and the claims it makes of devices', () => {
    const container = containerNamed(
      podSpecOf({ containers: [{ name: 'c', restartPolicy: 'Never', restartPolicyRules: [{ action: 'Restart', exitCodes: { operator: 'In', values: [42, 43] } }], resources: { claims: [{ name: 'gpu', request: 'one' }] } }] }),
      'c',
    );
    expect(runtimeFacts(container, undefined).map((fact) => [fact.id, fact.value])).toEqual([
      ['restartPolicy', { kind: 'text', text: 'Never' }],
      ['restartRules', { kind: 'chips', chips: ['exit 42, 43 → Restart'] }],
      ['claims', { kind: 'chips', chips: ['gpu · one'] }],
    ]);
  });

  it('is nothing for a container that runs as every container does and whose runtime has said nothing of its user', () => {
    expect(runtimeFacts(containerNamed(podSpecOf(labTemplate('Deployment')), 'worker'), undefined)).toEqual([]);
  });
});
