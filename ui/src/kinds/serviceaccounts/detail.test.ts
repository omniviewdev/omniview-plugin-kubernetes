import { describe, expect, it } from 'vitest';

import type { KindOverview } from '../detail/overview';
import { rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { serviceAccountDefinition } from './definition';
import { serviceAccountOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, serviceAccountDefinition.type);
const metadata = { name: 'builder', namespace: 'ci', creationTimestamp: '2026-11-17T20:00:00Z', labels: { team: 'infra' } };

/** The rows of a list the page adds, by its id: the text of each title. */
const listRows = (overview: KindOverview, id: string) => {
  const section = overview.sections?.find((candidate) => candidate.id === id);
  return section?.kind === 'list' ? section.rows.map((row) => (row.title.kind === 'ref' ? row.title.text : '')) : undefined;
};

describe('the page of a ServiceAccount', () => {
  const account = { metadata, automountServiceAccountToken: false, secrets: [{ name: 'builder-token' }], imagePullSecrets: [{ name: 'registry' }, { name: 'second' }, { name: 'registry' }] };

  it('says whether the token is mounted, and the Secrets it names as two lists: the ones its Pods pull images with and the ones it lists as its tokens', () => {
    const overview = serviceAccountOverview(record(account));
    expect(overview.state).toBeUndefined();
    expect(rowsOf(overview)).toEqual([['Automount token', 'No']]);
    expect(listRows(overview, 'imagePullSecrets')).toEqual(['registry', 'second']);
    expect(listRows(overview, 'tokenSecrets')).toEqual(['builder-token']);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['team']);
  });

  it('refers to each Secret in the namespace of the account, which is a link: a Secret has a page', () => {
    const refs: Array<{ readonly kind: string; readonly name: string; readonly namespace?: string | undefined }> = [];
    serviceAccountOverview(record(account), (ref) => { refs.push(ref); return undefined; });
    expect(refs).toEqual([{ kind: 'Secret', name: 'registry', namespace: 'ci' }, { kind: 'Secret', name: 'second', namespace: 'ci' }, { kind: 'Secret', name: 'builder-token', namespace: 'ci' }]);
  });

  it('says that the token is mounted when the account does not say, and says that it is the platform\'s word', () => {
    const [fact] = serviceAccountOverview(record({ metadata })).details;
    expect(fact).toMatchObject({ label: 'Automount token', cell: { kind: 'text', text: 'Yes', tip: expect.stringContaining('Kubernetes default') } });
    expect(serviceAccountOverview(record({ metadata, automountServiceAccountToken: true })).details[0]?.cell).toEqual({ kind: 'text', text: 'Yes' });
  });

  it('adds no list for what the account does not name', () => {
    expect(serviceAccountOverview(record({ metadata })).sections).toEqual([]);
  });

  it('says who made it and keeps it: the tool that manages it, its Helm release and its owner', () => {
    const overview = serviceAccountOverview(
      record({ metadata: { ...metadata, labels: { 'app.kubernetes.io/managed-by': 'Helm', 'helm.sh/chart': 'ci-1.0.0' }, annotations: { 'meta.helm.sh/release-name': 'ci', 'meta.helm.sh/release-namespace': 'ci' }, ownerReferences: [{ kind: 'Deployment', name: 'operator', controller: true }] } }),
    );
    expect(rowsOf(overview)).toEqual([['Automount token', 'Yes'], ['Managed by', 'Helm'], ['Helm release', 'ci'], ['Owner', 'Deployment operator']]);
    expect(overview.details.find((fact) => fact.id === 'helmRelease')?.cell).toMatchObject({ tip: 'Chart ci-1.0.0 · Release namespace ci' });
  });

  it('reads an object of another shape as an empty account, never an error and never a made up setting', () => {
    expect(() => serviceAccountOverview(record('not an object'))).not.toThrow();
    expect(serviceAccountOverview(record(null)).details).toEqual([]);
    expect(serviceAccountOverview(record(null)).sections).toEqual([]);
  });

  it('is the page `serviceaccount`, by namespace and name', () => {
    expect(serviceAccountDefinition.detail).toMatchObject({ page: 'serviceaccount', identity: ['namespace', 'name'], overview: serviceAccountOverview });
  });
});
