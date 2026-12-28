import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { flowSchemaDefinition } from './definition';
import { flowSchemaOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/flowschemas-detail.json'), 'utf8'));
const overviewOf = (name: string) => flowSchemaOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, flowSchemaDefinition.type));

describe('the page of a FlowSchema', () => {
  it('says its level, precedence and whether the level is missing', () => {
    const overview = overviewOf('fixture-dangling');
    expect(rowOf(overview, 'Priority level')).toBe('missing-level');
    expect(rowOf(overview, 'Matching precedence')).toBe('1,000');
    expect(rowOf(overview, 'Missing priority level')).toBe('Yes');
    expect(overview.sections?.map((section) => section.id)).toContain('rules');
    expect(overview.conditions.map((condition) => condition.type)).toContain('Dangling');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => flowSchemaOverview(hostRecord(object, undefined, flowSchemaDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => flowSchemaOverview(hostRecord('not an object', undefined, flowSchemaDefinition.type))).not.toThrow();
  });

  it('is the page `flowschema`', () => {
    expect(flowSchemaDefinition.detail).toMatchObject({ page: 'flowschema', identity: ['name'], overview: flowSchemaOverview });
  });
});
