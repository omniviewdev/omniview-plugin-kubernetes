import { describe, expect, it } from 'vitest';

import { sourceLabel } from '../charts/model';
import { pickWords } from '../charts/picks';

import { hostOf, placeOf, type Choice } from './choice';

// What a page says of where a chart is from. An address can bring a login, and a link can bring any text: neither is said.
describe('the words for a source', () => {
  it.each([
    ['https://charts.test/stable', 'charts.test'], ['oci://ghcr.test:5000/org', 'ghcr.test:5000'], ['https://ann:secret@charts.test/stable', 'charts.test'], ['https://secret@charts.test', 'charts.test'],
    ['git+https://git.test/org/charts', 'git.test'], ['s3://bucket.test/charts', 'bucket.test'], ['git+https://ann:secret@git.test/org', 'git.test'],
    // Nobody can say where a login with a sign of an address in it ends.
    ['https://ann:sec/ret@charts.test', undefined], ['https://ann:sec?ret@charts.test', undefined], ['https://ann:sec@ret@charts.test', undefined], ['lab', undefined],
  ])('say of %s the host %s', (address, host) => {
    expect(hostOf(address)).toBe(host);
  });

  it.each([
    ['repo:lab', 'lab'], ['repo:a@b', 'a@b'], ['oci:ghcr.test/org', 'ghcr.test/org'], ['oci:ghcr.test/***~0123456789ab', 'ghcr.test/***'],
    ['oci:ann:secret@ghcr.test/org', 'ghcr.test/org'], ['oci:ghcr.test/org?token=secret', 'ghcr.test/org'], ['repo:https://ann:secret@charts.test/x#secret', 'charts.test/x'], ['repo:https://ann:sec/ret@charts.test', '***'],
    // No name of a repository has a slash.
    ['repo:ann:secret@charts.test/x', '***'], ['repo:secret@charts.test/x', '***'], ['repo:ann:secret@charts.test', '***'], ['repo:git+https://ann:secret@git.test/org', 'git.test/org'],
  ])('call the source %s of a link %s', (source, label) => {
    expect(sourceLabel(source)).toBe(label);
    expect(pickWords({ source, name: 'web' })).toBe(`web · ${label}`);
  });

  it('keep the login of a link to Artifact Hub to themselves too', () => {
    expect(pickWords({ source: 'hub:org', name: 'web' })).toBe('web · org');
    expect(pickWords({ source: 'hub:https://ann:secret@hub.test/org', name: 'web' })).toBe('web · hub.test/org');
  });

  it('say of what a person types, or a link names, no login and nothing after the path', () => {
    const typed = (reference: string) => placeOf({ source: 'oci', repository: '', reference } as Choice, []);
    expect(typed('oci://ghcr.test/org/web')).toBe('ghcr.test/org');
    for (const reference of ['oci://ghcr.test/org?token=secret/web', 'oci://ghcr.test/org#secret/web', 'oci://ghcr.test/org/web?token=secret', 'oci://ann:secret@ghcr.test/org/web']) expect(typed(reference)).toBeUndefined();
    expect(placeOf({ source: 'repository', repository: 'https://ann:secret@charts.test', reference: '' } as Choice, [])).toBe('charts.test');
  });
});
