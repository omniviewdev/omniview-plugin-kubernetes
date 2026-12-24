import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { validatingAdmissionPolicyBindingDefinition } from './definition';
import { validatingAdmissionPolicyBindingOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/validatingadmissionpolicybindings-detail.json'), 'utf8'));
const overviewOf = (name: string) => validatingAdmissionPolicyBindingOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, validatingAdmissionPolicyBindingDefinition.type));

describe('the page of a ValidatingAdmissionPolicyBinding', () => {
  it('names the policy, the parameters and the actions', () => {
    const overview = overviewOf('fixture-replicas-binding.example.test');
    expect(rowOf(overview, 'Policy')).toBe('fixture-replicas.example.test');
    expect(rowOf(overview, 'Param ref')).toBe('lists/limits');
    expect(rowOf(overview, 'When not found')).toBe('Deny');
    expect(rowOf(overview, 'Actions')).toBe('Deny, Audit');
    expect(rowOf(overview, 'Match resources')).toBe('By namespace selector');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => validatingAdmissionPolicyBindingOverview(hostRecord(object, undefined, validatingAdmissionPolicyBindingDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => validatingAdmissionPolicyBindingOverview(hostRecord('not an object', undefined, validatingAdmissionPolicyBindingDefinition.type))).not.toThrow();
  });

  it('is the page `validatingadmissionpolicybinding`', () => {
    expect(validatingAdmissionPolicyBindingDefinition.detail).toMatchObject({ page: 'validatingadmissionpolicybinding', identity: ['name'], overview: validatingAdmissionPolicyBindingOverview });
  });
});
