// What the backend says of the keys of a ConfigMap or of a Secret (`kubernetes.data-inspect.v1`, `pkg/plugin/resource/editor_data_inspect.go`), as plain data the page draws. The model is the Go model's (`pkg/certinfo/model.go`,
// `pkg/secretinfo`) as the page needs it: every member is read from the wire by `decode.ts`, which keeps a member only when it has the shape the backend gives it, so nothing of the answer that the page does not name can reach a component.
//
// A byte string is upper case hex with no separators. An instant is milliseconds since the epoch: what it means NOW is for the page's own clock (`validity.ts`), never the backend's. Nothing here is secret: a private key is its kind, size and the
// digest of its public half, and a pull Secret is its registries and users, never a password.

/** An attribute of a distinguished name: the short name (`CN`, or the OID for one that has none), the OID, the long name and the value. */
export type Attribute = {
  readonly type: string;
  readonly oid: string;
  readonly label: string;
  readonly value: string;
};

export type Name = {
  /** The name as RFC 4514 writes it: the most specific attribute first. */
  readonly text: string;
  /** In the order the certificate has them: the least specific first. */
  readonly attributes: readonly Attribute[];
};

export type Algorithm = { readonly name: string; readonly oid: string };

export type PublicKey = {
  readonly algorithm: string;
  readonly oid: string;
  readonly bits?: number | undefined;
  readonly curve?: string | undefined;
  readonly exponent?: number | undefined;
  readonly modulus?: string | undefined;
  /** The key's bytes for an algorithm that is not RSA: the point of an elliptic key. */
  readonly key?: string | undefined;
  /** The digest of the key's DER SubjectPublicKeyInfo: what ties a private key to a certificate. */
  readonly sha256: string;
};

export type GeneralNameType = 'dns' | 'email' | 'uri' | 'ip' | 'directory' | 'other' | 'registeredId' | 'x400' | 'ediParty';

export type GeneralName = {
  readonly type: GeneralNameType;
  readonly value: string;
  /** The OID and the name of the type of an `other` name (a user principal name). */
  readonly oid?: string | undefined;
  readonly label?: string | undefined;
};

export type NamedOID = { readonly oid: string; readonly name?: string | undefined };

export type DistributionPoint = {
  readonly names: readonly GeneralName[];
  readonly reasons: readonly string[];
  readonly issuer: readonly GeneralName[];
};

export type AccessDescription = { readonly method: NamedOID; readonly location: GeneralName };

export type Qualifier = { readonly kind: string; readonly value: string };

export type Policy = { readonly oid: string; readonly name?: string | undefined; readonly qualifiers: readonly Qualifier[] };

export type PolicyMapping = { readonly issuer: NamedOID; readonly subject: NamedOID };

export type SCT = {
  readonly version: number;
  readonly logId: string;
  readonly timestamp: number;
  readonly hash?: string | undefined;
  readonly signature?: string | undefined;
};

/** The extensions the backend reads by name; every other OID is `unknown`, with its value as hex. */
export const EXTENSION_KINDS = [
  'subjectAltName',
  'issuerAltName',
  'keyUsage',
  'extendedKeyUsage',
  'basicConstraints',
  'subjectKeyId',
  'authorityKeyId',
  'crlDistributionPoints',
  'authorityInfoAccess',
  'subjectInfoAccess',
  'certificatePolicies',
  'signedCertificateTimestamps',
  'nameConstraints',
  'policyConstraints',
  'inhibitAnyPolicy',
  'policyMappings',
  'tlsFeature',
  'precertificatePoison',
  'netscapeCertType',
  'netscapeComment',
  'ocspNoCheck',
  'unknown',
] as const;

export type ExtensionKind = (typeof EXTENSION_KINDS)[number];

/** One extension, in the order the certificate has it. Which members it has follows from its kind; an extension whose value did not parse as its OID says has `error`, and its value as `raw`. */
export type Extension = {
  readonly oid: string;
  readonly name?: string | undefined;
  readonly critical: boolean;
  readonly kind: ExtensionKind;
  readonly error?: string | undefined;
  /** The DER value as hex, for an extension the backend does not read and for one that does not parse (cut at 1,024 bytes: `rawSize` is the whole length). */
  readonly raw?: string | undefined;
  readonly rawSize?: number | undefined;
  readonly names?: readonly GeneralName[] | undefined;
  /** How many names the backend left out beyond its limit. */
  readonly omitted?: number | undefined;
  readonly usages?: readonly string[] | undefined;
  readonly purposes?: readonly NamedOID[] | undefined;
  readonly ca?: boolean | undefined;
  readonly pathLen?: number | undefined;
  readonly keyId?: string | undefined;
  readonly authorityIssuer?: readonly GeneralName[] | undefined;
  readonly authoritySerial?: string | undefined;
  readonly points?: readonly DistributionPoint[] | undefined;
  readonly access?: readonly AccessDescription[] | undefined;
  readonly policies?: readonly Policy[] | undefined;
  readonly scts?: readonly SCT[] | undefined;
  readonly permitted?: readonly GeneralName[] | undefined;
  readonly excluded?: readonly GeneralName[] | undefined;
  readonly requireExplicitPolicy?: number | undefined;
  readonly inhibitPolicyMapping?: number | undefined;
  readonly skipCerts?: number | undefined;
  readonly mappings?: readonly PolicyMapping[] | undefined;
  readonly features?: readonly string[] | undefined;
  readonly text?: string | undefined;
};

export type Fingerprints = { readonly sha1: string; readonly sha256: string };

export type Certificate = {
  readonly version: number;
  readonly serial: string;
  readonly signatureAlgorithm: Algorithm;
  readonly issuer: Name;
  readonly subject: Name;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly publicKey: PublicKey;
  readonly extensions: readonly Extension[];
  readonly signature: string;
  readonly fingerprints: Fingerprints;
  /** The issuer is the subject and the signature verifies with the certificate's own key. */
  readonly selfSigned: boolean;
  /** Its basic constraints say it is a certificate authority. */
  readonly ca: boolean;
};

export type Request = {
  readonly version: number;
  readonly subject: Name;
  readonly signatureAlgorithm: Algorithm;
  readonly publicKey: PublicKey;
  readonly extensions: readonly Extension[];
  readonly signature: string;
  /** The request's signature verifies with the public key it carries. */
  readonly signatureValid: boolean;
  readonly sha256: string;
};

/** A block of a bundle that names another: of the value it is read in (`key`, when several values were read together) and its index there. */
export type Ref = { readonly key?: string | undefined; readonly block: number };

export type PrivateKey = {
  /** `PKCS#1`, `SEC1`, `PKCS#8`, `OpenSSH`, `legacy` or `unknown`. */
  readonly format: string;
  /** A passphrase protects it, so only what its armour says of it is known. */
  readonly encrypted: boolean;
  readonly algorithm?: string | undefined;
  readonly bits?: number | undefined;
  readonly curve?: string | undefined;
  /** The digest of the public key this is the private half of. Never a byte of the key. */
  readonly sha256?: string | undefined;
  /** The certificates (and requests and public keys) this key belongs to. */
  readonly matches: readonly Ref[];
};

type BlockBase = {
  /** The block's place in its bundle, from 0: the chain and the key matches name blocks by it. */
  readonly index: number;
  /** What the PEM armour calls the block (`CERTIFICATE`); empty for DER. */
  readonly label: string;
  readonly encoding: 'pem' | 'der';
  /** The length of the block's body in bytes, decoded. */
  readonly size: number;
};

export type Block =
  | (BlockBase & { readonly kind: 'certificate'; readonly certificate: Certificate; readonly pem: string })
  | (BlockBase & { readonly kind: 'request'; readonly request: Request; readonly pem: string })
  | (BlockBase & { readonly kind: 'publicKey'; readonly publicKey: PublicKey; readonly pem: string })
  | (BlockBase & { readonly kind: 'privateKey'; readonly privateKey: PrivateKey })
  /** A PEM block that is none of these (a CRL, a PKCS#7 bundle, DH parameters). */
  | (BlockBase & { readonly kind: 'other' })
  /** A block of a kind the backend reads whose body does not parse: `error` says why, in fixed words. */
  | (BlockBase & { readonly kind: 'invalid'; readonly error: string });

export type LinkStatus = 'selfSigned' | 'signed' | 'issuerAbsent' | 'badSignature' | 'issuerNotCA' | 'unverified';

export type Link = {
  readonly block: number;
  readonly status: LinkStatus;
  /** The block of the certificate that issued it, for every status but `selfSigned` and `issuerAbsent`. */
  readonly issuer?: number | undefined;
};

export type ChainOrder = 'single' | 'leaf-first' | 'root-first' | 'scrambled' | 'set';

export type ProblemCode = 'outOfOrder' | 'unrelated' | 'duplicate' | 'badSignature' | 'issuerNotCA';

export type Problem = { readonly code: ProblemCode; readonly blocks: readonly number[] };

/** How the certificates of a bundle relate: a statement about the bundle alone (no trust store, no clock, no network). */
export type Chain = {
  readonly links: readonly Link[];
  /** The certificates that issue no other certificate of the bundle. */
  readonly leaves: readonly number[];
  /** The chain from its one leaf upward. Empty for a set of certificates that is no one chain. */
  readonly path: readonly number[];
  readonly order: ChainOrder;
  readonly problems: readonly Problem[];
};

export type BundleNote = 'base64-pem' | 'base64-der';

export type Bundle = {
  readonly blocks: readonly Block[];
  readonly chain?: Chain | undefined;
  /** How many PEM blocks could not be read (truncated or damaged): told, never dropped silently. */
  readonly skipped: number;
  /** How many blocks beyond the limit were counted and not described. */
  readonly truncated: number;
  readonly notes: readonly BundleNote[];
};

/** A key of the object that holds certificates, requests or keys, or is expected to (the certificate of a TLS Secret). */
export type Source = {
  readonly key: string;
  readonly size: number;
  readonly bundle: Bundle;
};

export type RegistryCredential = 'password' | 'token' | 'none';

export type Registry = {
  /** The entry's key as it is written (`https://index.docker.io/v1/`, `ghcr.io`). */
  readonly server: string;
  /** The host and port of `server`, lower case. */
  readonly host: string;
  readonly username?: string | undefined;
  /** What the entry holds to sign in with: never the credential itself. */
  readonly credential: RegistryCredential;
  readonly problem?: 'bad-auth' | undefined;
};

export type PullSecret = {
  readonly registries: readonly Registry[];
  readonly omitted: number;
  readonly problem?: 'empty' | 'invalid-json' | 'no-registries' | undefined;
};

/** What a service account token claims of itself. The token, its signature and any part of them are never here; the signature is not checked. */
export type TokenClaims = {
  readonly algorithm?: string | undefined;
  readonly issuer?: string | undefined;
  readonly subject?: string | undefined;
  readonly audience: readonly string[];
  readonly namespace?: string | undefined;
  readonly serviceAccount?: string | undefined;
  readonly serviceAccountUid?: string | undefined;
  readonly secretName?: string | undefined;
  readonly issuedAt?: number | undefined;
  readonly notBefore?: number | undefined;
  /** Absent for a token that never ends: the long-lived token of a Secret. */
  readonly expiresAt?: number | undefined;
  readonly problem?: 'empty' | 'not-a-token' | undefined;
};

export type Inspection = {
  /** The version of the object that was read. */
  readonly resourceVersion: string;
  /** The type of a Secret; absent for a ConfigMap. */
  readonly type?: string | undefined;
  readonly sources: readonly Source[];
  /** How many keys were not looked into, beyond the backend's limit. */
  readonly omittedKeys: number;
  readonly pullSecret?: PullSecret | undefined;
  readonly token?: TokenClaims | undefined;
};

/** The action of the backend that describes what the keys of an object hold (`pkg/plugin/resource/editor_data_inspect.go`). */
export const INSPECT_ACTION = 'kubernetes.data-inspect.v1';
