import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { priorityLevelConfigurationDefinition } from './definition';
import { priorityLevelConfigurationOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/prioritylevelconfigurations-detail.json'), 'utf8'));
const overviewOf = (name: string) => priorityLevelConfigurationOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, priorityLevelConfigurationDefinition.type));

describe('the page of a PriorityLevelConfiguration', () => {
  it('says how a Limited level queues', () => {
    const overview = overviewOf('global-default');
    expect(rowOf(overview, 'Type')).toBe('Limited');
    expect(rowOf(overview, 'Shares')).toBe('20');
    expect(rowOf(overview, 'Queues')).toBe('128');
    expect(rowOf(overview, 'Hand size')).toBe('6');
    expect(rowOf(overview, 'Queue length limit')).toBe('50');
    expect(rowOf(overview, 'Limit response')).toBe('Queue');
  });
  it('says no queue of an Exempt level', () => {
    const overview = overviewOf('exempt');
    expect(rowOf(overview, 'Type')).toBe('Exempt');
    expect(rowOf(overview, 'Queues')).toBeUndefined();
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => priorityLevelConfigurationOverview(hostRecord(object, undefined, priorityLevelConfigurationDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => priorityLevelConfigurationOverview(hostRecord('not an object', undefined, priorityLevelConfigurationDefinition.type))).not.toThrow();
  });

  it('is the page `prioritylevelconfiguration`', () => {
    expect(priorityLevelConfigurationDefinition.detail).toMatchObject({ page: 'prioritylevelconfiguration', identity: ['name'], overview: priorityLevelConfigurationOverview });
  });
});
