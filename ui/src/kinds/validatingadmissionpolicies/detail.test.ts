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
    expect(rowOf(overview, 'Match constraints')).toBe('CREATE, UPDATE example.test/widgets');
    expect(overview.sections?.find((section) => section.id === 'validations')).toMatchObject({ kind: 'list', count: 2 });
  });

  it('says what narrows a policy: the operations, the names, the excluded rules, the selectors and the match conditions', () => {
    const overview = validatingAdmissionPolicyOverview(hostRecord({
      metadata: { name: 'narrow' },
      spec: {
        matchConstraints: {
          resourceRules: [{ operations: ['UPDATE'], apiGroups: [''], resources: ['pods'], resourceNames: ['cart'] }],
          excludeResourceRules: [{ operations: ['DELETE'], apiGroups: ['apps'], resources: ['deployments'] }],
          namespaceSelector: { matchLabels: { gate: 'on' } },
          objectSelector: { matchLabels: { tier: 'web' } },
        },
        matchConditions: [{ name: 'small', expression: 'object.spec.replicas < 3' }],
      },
    }, undefined, validatingAdmissionPolicyDefinition.type));
    expect([
      rowOf(overview, 'Match constraints'), rowOf(overview, 'Excluded rules'), rowOf(overview, 'Namespace selector'), rowOf(overview, 'Object selector'), rowOf(overview, 'Match conditions'),
    ]).toEqual(['UPDATE pods named cart', 'DELETE apps/deployments', 'gate=on', 'tier=web', 'small: object.spec.replicas < 3']);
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
