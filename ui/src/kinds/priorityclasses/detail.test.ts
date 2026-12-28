import { describe, expect, it } from 'vitest';

import { rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { priorityClassDefinition } from './definition';
import { priorityClassOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, priorityClassDefinition.type);
const metadata = { name: 'interactive', creationTimestamp: '2026-11-17T20:00:00Z', labels: { team: 'web' } };

describe('the page of a PriorityClass', () => {
  it('says the priority, whether the class is the default one, what its Pods may do to others and the words its author gave it', () => {
    const overview = priorityClassOverview(record({ metadata, value: 1_000_000, globalDefault: true, preemptionPolicy: 'Never', description: 'Pods people wait on.' }));
    expect(overview.state).toBeUndefined();
    expect(rowsOf(overview)).toEqual([['Value', '1,000,000'], ['Global default', 'Yes'], ['Preemption policy', 'Never'], ['Description', 'Pods people wait on.']]);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['team']);
  });

  it('says No for a class whose object leaves out globalDefault, which the API does when it is false, and a negative value as it is', () => {
    expect(rowsOf(priorityClassOverview(record({ metadata, value: -10 })))).toEqual([['Value', '-10'], ['Global default', 'No']]);
  });

  it('states no value it was not told: no Value for a value that is not a whole number, and no Description for an empty one', () => {
    expect(rowsOf(priorityClassOverview(record({ metadata, value: 1.5, description: '' })))).toEqual([['Global default', 'No']]);
  });

  it('reads an object of another shape as an empty class, never an error', () => {
    expect(() => priorityClassOverview(record('not an object'))).not.toThrow();
  });

  it('is the page `priorityclass` by name alone, with the card of what uses it: the Pods and workloads, in every namespace, three steps up', () => {
    expect(priorityClassDefinition.detail).toMatchObject({ page: 'priorityclass', identity: ['name'], overview: priorityClassOverview, usedBy: true });
  });
});
