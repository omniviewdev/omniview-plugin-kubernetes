import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { validatingAdmissionPolicyDefinition } from './definition';
import { validatingAdmissionPolicyOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/validatingadmissionpolicies-detail.json'), 'utf8'));
const overviewOf = (name: string) => validatingAdmissionPolicyOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, validatingAdmissionPolicyDefinition.type));

describe('the page of a ValidatingAdmissionPolicy', () => {
  it('says what it takes and lists each validation', () => {
    const overview = overviewOf('fixture-replicas.example.test');
    expect(rowOf(overview, 'Validations')).toBe('2');
    expect(rowOf(overview, 'Param kind')).toBe('v1/ConfigMap');
    expect(rowOf(overview, 'Failure policy')).toBe('Fail');
    expect(rowOf(overview, 'Match constraints')).toBe('example.test/widgets');
    expect(overview.sections?.find((section) => section.id === 'validations')).toMatchObject({ kind: 'list', count: 2 });
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => validatingAdmissionPolicyOverview(hostRecord(object, undefined, validatingAdmissionPolicyDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => validatingAdmissionPolicyOverview(hostRecord('not an object', undefined, validatingAdmissionPolicyDefinition.type))).not.toThrow();
  });

  it('is the page `validatingadmissionpolicy`', () => {
    expect(validatingAdmissionPolicyDefinition.detail).toMatchObject({ page: 'validatingadmissionpolicy', identity: ['name'], overview: validatingAdmissionPolicyOverview });
  });
});
