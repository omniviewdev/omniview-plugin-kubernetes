// An image reference split as a person reads it: the registry (muted), the repository, the tag and the digest. The parts are the container runtime's: a name with no registry is one the runtime pulls from its default.

export type ImageReference = {
  /** The host the image is pulled from: the first part of the name when it looks like one (it has a dot or a port, or is `localhost`). Absent when the name has none. */
  readonly registry: string | undefined;
  readonly repository: string;
  readonly tag: string | undefined;
  /** The digest after an `@`: `sha256:…`. */
  readonly digest: string | undefined;
};

/** The reference an image name says, or undefined when there is no name. */
export function imageReference(text: string | undefined): ImageReference | undefined {
  if (text === undefined || text === '') {
    return undefined;
  }

  let rest = text;
  let digest: string | undefined;
  const at = rest.indexOf('@');
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }

  let registry: string | undefined;
  const slash = rest.indexOf('/');
  if (slash > 0) {
    const first = rest.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost') {
      registry = first;
      rest = rest.slice(slash + 1);
    }
  }

  // The tag is after the last colon of the last part of the path: a colon before it is a registry's port.
  const colon = rest.indexOf(':', rest.lastIndexOf('/') + 1);
  const tag = colon < 0 ? undefined : rest.slice(colon + 1);
  return { registry, repository: colon < 0 ? rest : rest.slice(0, colon), tag: tag === '' ? undefined : tag, digest: digest === '' ? undefined : digest };
}

/** The pull policy the API server gives a container that names none: `Always` for the tag `latest` and for no tag at all, `IfNotPresent` for any other tag and for a digest alone. */
export function defaultPullPolicy(image: ImageReference | undefined): 'Always' | 'IfNotPresent' {
  if (image === undefined) {
    return 'IfNotPresent';
  }

  const tag = image.tag ?? (image.digest === undefined ? 'latest' : '');
  return tag === 'latest' ? 'Always' : 'IfNotPresent';
}

const DIGEST = /sha(?:256|384|512):[0-9a-f]{64,128}/;

/** The digest an image is known by, and whether its spec pins it. */
export type ImageDigest = {
  readonly digest: string;
  readonly pinned: boolean;
};

/**
 * The digest an image is known by: the one its spec pins, and then the image is pinned; else the one the runtime resolved the tag to, which a status says as `sha256:…` or as `repository@sha256:…`, and then it is not. None
 * when neither says one.
 */
export function digestOf(reference: ImageReference | undefined, imageID: string | undefined): ImageDigest | undefined {
  if (reference?.digest !== undefined) {
    return { digest: reference.digest, pinned: true };
  }

  const found = DIGEST.exec(imageID ?? '');
  return found === null ? undefined : { digest: found[0], pinned: false };
}
