import { describe, expect, it } from 'vitest';

import { defaultPullPolicy, digestOf, imageReference } from './image';

// An image reference split as a person reads it: the registry (muted), the repository, the tag and the digest. The parts are the container runtime's: a name with no registry is the one the runtime pulls from by default.

describe('an image reference', () => {
  it.each([
    ['busybox:1.37.0', { registry: undefined, repository: 'busybox', tag: '1.37.0', digest: undefined }],
    ['busybox', { registry: undefined, repository: 'busybox', tag: undefined, digest: undefined }],
    ['docker.io/library/busybox:1.37.0', { registry: 'docker.io', repository: 'library/busybox', tag: '1.37.0', digest: undefined }],
    ['ghcr.io/acme/api:1.42.0', { registry: 'ghcr.io', repository: 'acme/api', tag: '1.42.0', digest: undefined }],
    ['acme/api:v2', { registry: undefined, repository: 'acme/api', tag: 'v2', digest: undefined }],
    ['localhost:5000/app', { registry: 'localhost:5000', repository: 'app', tag: undefined, digest: undefined }],
    ['registry.example.io:5000/team/app:1', { registry: 'registry.example.io:5000', repository: 'team/app', tag: '1', digest: undefined }],
    ['localhost/app:dev', { registry: 'localhost', repository: 'app', tag: 'dev', digest: undefined }],
  ])('is read as %s', (reference, parts) => {
    expect(imageReference(reference)).toEqual(parts);
  });

  it('names its digest after an @, with or without a tag before it', () => {
    const digest = `sha256:${'4f3a'.repeat(16)}`;
    expect(imageReference(`ghcr.io/acme/api@${digest}`)).toEqual({ registry: 'ghcr.io', repository: 'acme/api', tag: undefined, digest });
    expect(imageReference(`ghcr.io/acme/api:1.42.0@${digest}`)).toEqual({ registry: 'ghcr.io', repository: 'acme/api', tag: '1.42.0', digest });
  });

  it('is nothing when there is no text to read', () => {
    expect(imageReference(undefined)).toBeUndefined();
    expect(imageReference('')).toBeUndefined();
  });
});

describe('the pull policy of a container that names none', () => {
  it('is Always for the latest tag and for no tag, and IfNotPresent for any other tag or a digest', () => {
    expect(defaultPullPolicy(imageReference('busybox'))).toBe('Always');
    expect(defaultPullPolicy(imageReference('busybox:latest'))).toBe('Always');
    expect(defaultPullPolicy(imageReference('busybox:1.37.0'))).toBe('IfNotPresent');
    expect(defaultPullPolicy(imageReference(`busybox@sha256:${'a'.repeat(64)}`))).toBe('IfNotPresent');
    expect(defaultPullPolicy(undefined)).toBe('IfNotPresent');
  });
});

describe('the digest an image is known by', () => {
  const spec = `sha256:${'a'.repeat(64)}`;
  const running = `sha256:${'b'.repeat(64)}`;

  it('is the spec\'s when the spec pins one, and then the image is pinned', () => {
    expect(digestOf(imageReference(`busybox@${spec}`), `docker.io/library/busybox@${running}`)).toEqual({ digest: spec, pinned: true });
  });

  it('is the one the runtime resolved when the spec names a tag, in either form its imageID takes, and then the image is not pinned', () => {
    expect(digestOf(imageReference('busybox:1.37.0'), `docker.io/library/busybox@${running}`)).toEqual({ digest: running, pinned: false });
    expect(digestOf(imageReference('busybox:1.37.0'), running)).toEqual({ digest: running, pinned: false });
  });

  it('is none when neither the spec nor the runtime says one', () => {
    expect(digestOf(imageReference('busybox:1.37.0'), undefined)).toBeUndefined();
    expect(digestOf(imageReference('busybox:1.37.0'), 'not-a-digest')).toBeUndefined();
  });
});
