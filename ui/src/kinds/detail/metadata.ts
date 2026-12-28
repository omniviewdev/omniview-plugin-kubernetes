// What every kind's page says of the labels and annotations of its object, as chips (the mock's `tagSections`; K59 "Every resource"): the Pod page's rules (`pod/overview/model.ts`), and
// `metadata.test.ts` holds the two to the same answers. A value that can hold a credential is never in the data: the key says it exists and the value is not there to leak.

export type TagModel = {
  readonly key: string;
  /** Undefined for a protected annotation: its value is never in the data. */
  readonly value: string | undefined;
  readonly protected: boolean;
};

/** What a protected annotation shows in place of its value: the mock's mask. The value itself is never in the data. */
export const MASK = '••••••••';

/**
 * A name that says what it holds is a credential: a secret, a token, a password or a passphrase, a credential or a key (K19.2, K59). The words of a name are separated by a hyphen, an underscore, a dot or nothing (`api-key`, `api_key`, `api.key`, `apikey`),
 * so each spelling says it, and a key is one of an API, a private one, an access one, an encryption one, a signing one, a token's (`jwt`), an ssh one or a master one. Two words are told only by where they stand, because each is also a part of other words: a
 * bare `pass` or `pwd` is a word of a name between separators or at an end of it (`DB_PASS`, `MYSQL_PWD`, `smtp-pass`, never `COMPASS`, `BYPASS` or `OLDPWD`), and a name that ends in `auth config` holds the credentials of a registry (`DOCKER_AUTH_CONFIG`, never
 * `AUTH_CONFIG_FILE`, a path). A slash is a separator too, since the key of an annotation is a prefix and a name. The one rule of what a key or a name protects: an annotation's value, and an inline variable's value (the Containers tab covers it until a person
 * asks for it). `pod/overview/model.ts` holds the same rule for the Pod page, and `metadata.test.ts` holds the two to the same answers.
 */
const CREDENTIAL_NAME = /secret|token|pass(?:word|wd|phrase)|(?:^|[-_./])(?:pass|pwd)(?:$|[-_./])|credential|(?:api|private|access|encryption|signing|jwt|ssh|master)[-_.]?key|(?:^|[-_./])auth[-_.]?config$/i;

/** A value that can hold a credential is protected: the last applied configuration of any object, and a key that names one. */
const PROTECTED_ANNOTATION = new RegExp(`^kubectl\\.kubernetes\\.io/last-applied-configuration$|${CREDENTIAL_NAME.source}`, 'i');

/** Whether the value of the annotation of this key is protected: it is never in the data of a page that shows annotations, nor in a variable that reads one. */
export const isProtectedAnnotation = (key: string): boolean => PROTECTED_ANNOTATION.test(key);

/** Whether a name says that what it holds is a credential, which a page covers until a person asks for it. */
export const looksLikeCredential = (name: string): boolean => CREDENTIAL_NAME.test(name);

/** Annotations the cluster keeps for itself: bookkeeping of controllers, the last applied configuration. They sort last, so a short list shows everything and a long one reaches them behind "Show all". */
const NOISY_ANNOTATION: readonly RegExp[] = [
  /^kubectl\.kubernetes\.io\/last-applied-configuration$/,
  /^deployment\.kubernetes\.io\/(?:desired-replicas|max-replicas)$/,
  /^(?:volume|volumes|pv)\.(?:beta\.)?kubernetes\.io\//,
  /^(?:node\.)?alpha\.kubernetes\.io\//,
  /^csi\.volume\.kubernetes\.io\//,
  /^endpoints\.kubernetes\.io\//,
  /^control-plane\.alpha\.kubernetes\.io\//,
  /^kubernetes\.io\/(?:config\.|limit-ranger|psp|created-by)/,
  /^autoscaling\.alpha\.kubernetes\.io\//,
  /^batch\.kubernetes\.io\/cronjob-scheduled-timestamp$/,
  /^(?:k8s\.v1\.cni\.cncf\.io|cni\.projectcalico\.org)\//,
  /^rbac\.authorization\.kubernetes\.io\/autoupdate$/,
];

/** Labels the cluster or the cloud keeps for itself (the deprecated beta and failure-domain keys, image and launch template ids on a Node). */
const NOISY_LABEL: readonly RegExp[] = [/^(?:failure-domain\.)?beta\.kubernetes\.io\//, /^eks\.amazonaws\.com\/(?:nodegroup-image|sourceLaunchTemplateId)$/, /^k8s\.io\/cloud-provider-aws$/, /^topology\.(?:k8s\.aws\/zone-id|ebs\.csi\.aws\.com\/zone)$/];

/** Keys in the order a person reads them: ordinary ones alphabetically, the cluster's own last. */
function sorted<T extends { readonly key: string }>(items: readonly T[], noisy: readonly RegExp[]): readonly T[] {
  const rank = (item: T): number => (noisy.some((pattern) => pattern.test(item.key)) ? 1 : 0);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key, 'en'));
}

export function labelModels(labels: Readonly<Record<string, string>>): readonly TagModel[] {
  return sorted(Object.entries(labels).map(([key, value]) => ({ key, value, protected: false })), NOISY_LABEL);
}

/** Annotations are shown with plain values; one that can hold a credential is protected, and its value is not in the data at all. */
export function annotationModels(annotations: Readonly<Record<string, string>>): readonly TagModel[] {
  return sorted(
    Object.entries(annotations).map(([key, value]): TagModel => (isProtectedAnnotation(key) ? { key, value: undefined, protected: true } : { key, value, protected: false })),
    NOISY_ANNOTATION,
  );
}
