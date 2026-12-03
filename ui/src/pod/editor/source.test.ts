import { jsonToValue } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import { hostRecord } from '../../kinds/testing';

import { canDraftPod, checkPodSource, parseSource, podSourceBody, printSource } from './source';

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

it.each([{ kind: 'Deployment' }, { apiVersion: 'v2' }])('does not rewrite conflicting TypeMeta %j', (conflict) => {
  const body = jsonToValue({ ...object, ...conflict });
  const observed = { ...pod, body };
  expect(canDraftPod(observed)).toBe(false);
  expect(printSource(podSourceBody(observed))).toEqual(printSource(body));
  expect(checkPodSource(printSource(body), observed)).toMatchObject({ kind: 'invalid' });
});

it('does not turn a projected Pod body into an editable manifest', () => {
  const projected = {
    ...pod,
    body: jsonToValue({ metadata: object.metadata, spec: object.spec }),
    representation: { id: 'kubernetes.model.v1/v1', revision: '1' },
    coverage: { kind: 'partial', paths: ['/metadata/managedFields'] },
  };
  expect(canDraftPod(projected)).toBe(false);
  expect(printSource(podSourceBody(projected))).not.toMatch(/^(?:apiVersion|kind):/m);
});

describe('checking an edited Pod source', () => {
  const text = printSource(pod.body);

  it('checks local changes against the frozen Pod identity without a write', () => {
    expect(checkPodSource(text.replace('busybox:1', 'busybox:2'), pod)).toEqual({ kind: 'valid' });
    for (const edited of [
      text.replace('cart-api', 'someone-else'),
      text.replace('checkout', 'another-namespace'),
      text.replace('kind: Pod', 'kind: Service'),
      text.replace('apiVersion: v1', 'apiVersion: v2'),
      text.replace('pod-1', 'replacement'),
      text.replace(/^ {2}resourceVersion:.*\n/m, ''),
    ]) {
      expect(checkPodSource(edited, pod)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('identity') });
    }
  });

  it('distinguishes formatting-only changes and server-owned fields from an edited Pod', () => {
    expect(checkPodSource(`# Local note\n${text}`, pod)).toEqual({ kind: 'unchanged' });
    expect(checkPodSource(text.replace('phase: Running', 'phase: Failed'), pod)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('status') });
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
    expect(checkPodSource(edited, pod)).toMatchObject({ kind: 'invalid' });
  });
});
