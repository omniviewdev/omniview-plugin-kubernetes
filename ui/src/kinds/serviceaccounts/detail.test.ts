import { describe, expect, it } from 'vitest';

import { rowsOf, summaryText } from '../detail/testing';
import { hostRecord } from '../testing';

import { serviceAccountDefinition } from './definition';
import { serviceAccountCommands, serviceAccountOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, serviceAccountDefinition.type);
const metadata = { name: 'builder', namespace: 'ci', creationTimestamp: '2026-11-17T20:00:00Z', labels: { team: 'infra' } };

describe('the page of a ServiceAccount', () => {
  const account = { metadata, automountServiceAccountToken: false, secrets: [{ name: 'builder-token' }], imagePullSecrets: [{ name: 'registry' }] };

  it('says the Secrets it lists on the summary line, and whether the token is mounted', () => {
    const overview = serviceAccountOverview(record(account));
    expect(overview.state).toBeUndefined();
    expect(summaryText(overview.summary)).toEqual(['1 secret']);
    expect(rowsOf(overview)).toEqual([['Automount token', 'No'], ['Secret', 'builder-token'], ['Image pull secret', 'registry']]);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['team']);
  });

  it('refers to each Secret in the namespace of the account, which is a link: a Secret has a page', () => {
    const refs = serviceAccountOverview(record(account)).details.flatMap((fact) => (fact.value.kind === 'ref' ? [fact.value.ref] : []));
    expect(refs).toEqual([{ group: '', kind: 'Secret', name: 'builder-token', namespace: 'ci' }, { group: '', kind: 'Secret', name: 'registry', namespace: 'ci' }]);
  });

  it('says no row for what the account does not state', () => {
    const overview = serviceAccountOverview(record({ metadata }));
    expect(overview.details).toEqual([]);
    expect(summaryText(overview.summary)).toEqual(['0 secrets']);
  });

  it('reads an object of another shape as an empty account, never an error', () => {
    expect(() => serviceAccountOverview(record('not an object'))).not.toThrow();
    expect(serviceAccountOverview(record(null)).details).toEqual([]);
  });

  it('is the page `serviceaccount`, by namespace and name', () => {
    expect(serviceAccountDefinition.detail).toMatchObject({ page: 'serviceaccount', identity: ['namespace', 'name'], overview: serviceAccountOverview, commands: serviceAccountCommands });
  });
});
