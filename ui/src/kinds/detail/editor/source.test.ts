import { jsonToValue } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';
import { isMap, parse, parseDocument } from 'yaml';

import { hostRecord } from '../../testing';

import { canDraftSource, checkResourceSource, parseSource, resourceSourceBody, printSource } from './source';

const object = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '17',
    managedFields: [{ manager: 'test', fieldsV1: {} }],
  },
  spec: { activeDeadlineSeconds: 9223372036854775807n, containers: [{ name: 'app', image: 'busybox:1' }] },
  status: { phase: 'Running', message: null },
};
const host = hostRecord(object);
const pod = { ...host.record, reference: { ...host.record.reference, incarnation: 'pod-1' }, sourceRevision: '17' };
const podIdentity = { kind: 'Pod', type: host.record.reference.address.type, name: 'cart-api', namespace: 'checkout' };

it('round-trips exact signed 64-bit fields and numeric-looking string values in block YAML', () => {
  const body = jsonToValue({ ...object, exact: [-9223372036854775808n, 9223372036854775807n], decimal: -0 });
  const text = printSource(body);
  expect(text).toContain('\n  activeDeadlineSeconds: 9223372036854775807\n');
  expect(parseSource(text)).toEqual(body);
});

it('keeps the exact integer carried by a large floating-point field', () => {
  const value = { kind: 'double', value: 2 ** 60 } as const;
  const text = printSource(value);
  expect(text).toContain('1152921504606846976.0');
  expect(parseSource(text)).toEqual(value);
  expect(() => parseSource('1152921504606847000.0')).toThrow(/losing precision/);
});

it('keeps Kubernetes YAML 1.1 spellings as strings in workload keys and values', () => {
  const env = ['yes', 'NO', 'on', 'Off', 'Y', '2026-12-03', '012', '0b100'].map((value, i) => ({ name: `FLAG_${i}`, value }));
  const manifest = {
    apiVersion: 'v1', kind: 'Pod',
    metadata: { name: 'test', annotations: { yes: 'on', NO: 'Off' } },
    spec: { containers: [{ name: 'app', image: 'busybox:1', env }] },
  };
  const body = jsonToValue(manifest);
  const text = printSource(body);
  expect(parse(text, { version: '1.1' })).toEqual(manifest);
  expect(parseSource(text)).toEqual(body);
});

it('quotes strings that Go parses as numbers even beyond the YAML 1.1 schema', () => {
  const body = jsonToValue({ '0B10': '1e1_0', '+_0_x_10': '0XCAFE', '0b-10': '0b+10' });
  const text = printSource(body);
  expect(parseSource(text)).toEqual(body);
  const document = parseDocument(text);
  if (!isMap(document.contents)) throw new Error('Expected annotations to remain a mapping.');
  // Go's decoder resolves these particular plain scalars as numbers.
  for (const { key, value } of document.contents.items) {
    expect(key).toMatchObject({ type: expect.stringMatching(/^QUOTE_/) });
    expect(value).toMatchObject({ type: expect.stringMatching(/^QUOTE_/) });
  }
});

it('requires ambiguous plain keys and legacy octal numbers to be disambiguated', () => {
  expect(() => parseSource('yes: value\n')).toThrow(/Ambiguous YAML scalar at line 1, column 1/);
  expect(() => parseSource('replicas: 012\n')).toThrow(/Ambiguous YAML scalar at line 1, column 11/);
  expect(parseSource(`"yes": !!str 0b-10\nreplicas: 12\n`)).toEqual(jsonToValue({ yes: '0b-10', replicas: 12n }));
});

it.each([{ kind: 'Deployment' }, { apiVersion: 'v2' }])('does not rewrite conflicting TypeMeta %j', (conflict) => {
  const body = jsonToValue({ ...object, ...conflict });
  const observed = { ...pod, body };
  expect(canDraftSource(observed, podIdentity)).toBe(false);
  expect(printSource(resourceSourceBody(observed, podIdentity))).toEqual(printSource(body));
  expect(checkResourceSource(printSource(body), observed, podIdentity)).toMatchObject({ kind: 'invalid' });
});

it('does not turn a projected Pod body into an editable manifest', () => {
  const projected = {
    ...pod,
    body: jsonToValue({ metadata: object.metadata, spec: object.spec }),
    representation: { id: 'kubernetes.model.v1/v1', revision: '1' },
    coverage: { kind: 'partial', paths: ['/metadata/managedFields'] },
  };
  expect(canDraftSource(projected, podIdentity)).toBe(false);
  expect(printSource(resourceSourceBody(projected, podIdentity))).not.toMatch(/^(?:apiVersion|kind):/m);
});

it('masks the existing annotation policy throughout an embedded manifest without changing its raw receipt', () => {
  const body = jsonToValue({
    ...object,
    metadata: { ...object.metadata, annotations: { owner: 'platform', 'kubectl.kubernetes.io/last-applied-configuration': 'old-manifest-value' } },
    spec: { ...object.spec, embedded: [{ metadata: { annotations: { 'example.io/DB_PWD': 'nested-password-value' } } }] },
  });
  const observed = { ...pod, body };
  expect(canDraftSource(observed, podIdentity)).toBe(false);
  const visible = printSource(resourceSourceBody(observed, podIdentity));
  expect(visible).toContain('owner: platform');
  expect(visible).toContain('example.io/DB_PWD: ••••••••');
  expect(visible).not.toContain('old-manifest-value');
  expect(visible).not.toContain('nested-password-value');
  expect(printSource(body)).toContain('nested-password-value');
});

it('does not admit an authored protected annotation as a checked change', () => {
  const edited = printSource(jsonToValue({
    ...object,
    metadata: { ...object.metadata, annotations: { 'example.io/DOCKER_AUTH_CONFIG': 'auth-fixture-value' } },
  }));
  expect(checkResourceSource(edited, pod, podIdentity)).toEqual({ kind: 'invalid', message: 'Protected annotations cannot be changed in the editor.' });
});

it('describes unsupported YAML features without naming a workload kind', () => {
  expect(() => parseSource('extra: &owned [*owned]')).toThrow(/^(?!.*\bPod\b).*aliases.*not supported/i);
  expect(() => parseSource('%YAML 1.1\n---\nspec: {}\n')).toThrow(/^(?!.*\bPod\b).*YAML 1\.2/i);
});

it('uses the exact served group and version rather than assuming v1', () => {
  const identity = { ...podIdentity, kind: 'CronJob', type: 'k8s:batch/cronjobs' };
  const body = jsonToValue({ metadata: object.metadata, spec: { schedule: '0 * * * *' } });
  const id = 'kubernetes.object.v1/batch/v1beta1';
  const observed = { ...pod, body, reference: { ...pod.reference, address: { ...pod.reference.address, type: identity.type } }, representation: { id, revision: id } };
  const text = printSource(resourceSourceBody(observed, identity));
  expect(text).toContain('apiVersion: batch/v1beta1\nkind: CronJob\n');
  expect(checkResourceSource(text.replace('v1beta1', 'v1'), observed, identity)).toMatchObject({ kind: 'invalid' });
  expect(canDraftSource({ ...observed, representation: { ...observed.representation, id: 'kubernetes.object.v1/apps/v1beta1' } }, identity)).toBe(false);
});

it('restores TypeMeta for a complete CRD source with a nonstandard version name', () => {
  const identity = { ...podIdentity, kind: 'Widget', type: 'k8s:example.com/widgets' };
  const id = 'kubernetes.object.v1/example.com/preview-2';
  const { kind: _kind, apiVersion: _version, ...value } = object;
  const observed = {
    ...pod, body: jsonToValue(value), representation: { id, revision: id },
    reference: { ...pod.reference, address: { ...pod.reference.address, type: identity.type } },
  };
  const text = printSource(resourceSourceBody(observed, identity));
  expect(text).toContain('apiVersion: example.com/preview-2\nkind: Widget\n');
  expect(checkResourceSource(text, observed, identity)).toEqual({ kind: 'unchanged' });
});

it('requires the route, native address, metadata, UID and revision to name the same workload', () => {
  expect(canDraftSource(pod, podIdentity)).toBe(true);
  expect(canDraftSource(pod, { ...podIdentity, namespace: 'other' })).toBe(false);
  expect(canDraftSource(pod, { ...podIdentity, name: 'other' })).toBe(false);
  expect(canDraftSource({ ...pod, sourceRevision: '18' }, podIdentity)).toBe(false);
  expect(canDraftSource({ ...pod, reference: { ...pod.reference, incarnation: 'replaced' } }, podIdentity)).toBe(false);
  expect(canDraftSource({
    ...pod,
    reference: { ...pod.reference, address: { ...pod.reference.address, scope: [{ dimension: 'other', value: podIdentity.namespace }] } },
  }, podIdentity)).toBe(false);
});

describe('checking an edited Pod source', () => {
  const text = printSource(pod.body);

  it('checks local changes against the frozen Pod identity without a write', () => {
    expect(checkResourceSource(text.replace('busybox:1', 'busybox:2'), pod, podIdentity)).toMatchObject({ kind: 'valid', input: { kind: 'map' } });
    for (const edited of [
      text.replace('cart-api', 'someone-else'),
      text.replace('checkout', 'another-namespace'),
      text.replace('kind: Pod', 'kind: Service'),
      text.replace('apiVersion: v1', 'apiVersion: v2'),
      text.replace('pod-1', 'replacement'),
      text.replace(/^ {2}resourceVersion:.*\n/m, ''),
    ]) {
      expect(checkResourceSource(edited, pod, podIdentity)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('identity') });
    }
  });

  it('distinguishes formatting-only changes and server-owned fields from an edited Pod', () => {
    expect(checkResourceSource(`# Local note\n${text}`, pod, podIdentity)).toEqual({ kind: 'unchanged' });
    expect(checkResourceSource(text.replace('phase: Running', 'phase: Failed'), pod, podIdentity)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('status') });
  });

  it.each(['yes', '2026-12-03', '1e1_0', '0b-10'])('rejects removing quotes from environment value %s', (value) => {
    const body = jsonToValue({
      ...object,
      spec: { ...object.spec, containers: [{ ...object.spec.containers[0], env: [{ name: 'FLAG', value }] }] },
    });
    const baseline = { ...pod, body };
    const saved = printSource(body);
    expect(checkResourceSource(saved, baseline, podIdentity)).toEqual({ kind: 'unchanged' });
    const edited = saved.replace(/^( +value: ).+$/m, (_match, prefix: string) => `${prefix}${value}`);
    expect(checkResourceSource(edited, baseline, podIdentity)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('Ambiguous YAML scalar') });
  });

  it('rejects adding, changing, or removing a server-managed selfLink', () => {
    const link = '/api/v1/namespaces/checkout/pods/cart-api';
    const baseline = { ...pod, body: jsonToValue({ ...object, metadata: { ...object.metadata, selfLink: link } }) };
    const withLink = printSource(baseline.body);
    expect(checkResourceSource(withLink, baseline, podIdentity)).toEqual({ kind: 'unchanged' });
    const removed = withLink.replace(/^ {2}selfLink:.*\n/m, '');
    for (const [edited, saved] of [[withLink, pod], [withLink.replace(link, `${link}-other`), baseline], [removed, baseline]] as const) {
      expect(checkResourceSource(edited, saved, podIdentity)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('selfLink') });
    }
  });

  it.each([
    ['another document', `${text}---\n${text}`],
    ['a duplicate mapping key', `${text}kind: Pod\n`],
    ['an alias', `${text}extra: &owned [*owned]\n`],
    ['a numerical key', `${text}123: name\n`],
    ['a malformed Unicode key', `${text}"\\uD800": local\n`],
    ['a tagged set in protected metadata', text.replace('fieldsV1: {}', 'fieldsV1: !!set {}')],
    ['an out-of-range integer', text.replace('9223372036854775807', '9223372036854775808')],
    ['a rounded decimal integer', text.replace('9223372036854775807', '9007199254740993.0')],
  ])('rejects %s', (_, edited) => {
    expect(checkResourceSource(edited, pod, podIdentity)).toMatchObject({ kind: 'invalid' });
  });
});
