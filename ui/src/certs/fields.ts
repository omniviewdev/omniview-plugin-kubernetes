import { hexPairs } from './describe';
import type { AccessDescription, Block, Certificate, DistributionPoint, Extension, GeneralName, Name, NamedOID, Policy, PrivateKey, PublicKey, Request, SCT } from './model';
import { instantWords } from './validity';

// The Details of a block as a tree of fields, the way the certificate viewers of a browser lay a certificate out: the version and serial, the issuer and subject, the validity, the public key, EVERY extension (the ones the backend reads by name and the
// OIDs it does not, with their critical flag and their value as hex), the signature and the fingerprints. The tree is data: the viewer draws it and copies a field's value, and a field that is not text a person reads (a key, a signature) is hex pairs.

export type Field = {
  /** The path of the field in the tree: what keeps its place while the others change. */
  readonly id: string;
  readonly label: string;
  /** The value, as it is drawn and as it is copied. A field that groups others has none, or a short word that says what the group is (`Critical`). */
  readonly value?: string | undefined;
  /** The value is an identifier or bytes: the code face. */
  readonly mono?: boolean | undefined;
  readonly children?: readonly Field[] | undefined;
};

/** A field before it has its place in the tree. */
type Draft = {
  readonly label: string;
  readonly value?: string | undefined;
  readonly mono?: boolean | undefined;
  readonly children?: readonly Draft[] | undefined;
};

/** Numbers the fields of a level by their place, under the id of their parent. */
function named(parent: string, drafts: ReadonlyArray<Draft | undefined>): readonly Field[] {
  return drafts
    .filter((draft): draft is Draft => draft !== undefined)
    .map((draft, position): Field => {
      const id = `${parent}/${String(position)}`;
      const { children, ...rest } = draft;
      return children === undefined ? { ...rest, id } : { ...rest, id, children: named(id, children) };
    });
}

const field = (label: string, value: string | undefined, mono?: true): Draft | undefined => (value === undefined || value === '' ? undefined : { label, value, ...(mono === true ? { mono } : {}) });
const group = (label: string, children: ReadonlyArray<Draft | undefined>, value?: string): Draft | undefined => {
  const present = children.filter((child): child is Draft => child !== undefined);
  return present.length === 0 && value === undefined ? undefined : { label, ...(value === undefined ? {} : { value }), children: present };
};
const yesNo = (value: boolean): string => (value ? 'Yes' : 'No');
const bytes = (hex: string | undefined): string | undefined => (hex === undefined || hex === '' ? undefined : hexPairs(hex));
const withOID = ({ oid, name }: NamedOID): string => (name === undefined || name === '' ? oid : `${name} (${oid})`);

function nameFields(value: Name): Draft[] {
  const attributes = value.attributes.map((attribute): Draft => ({ label: attribute.label === '' ? attribute.type : attribute.label, value: attribute.value }));
  return attributes.length > 0 ? attributes : [{ label: 'Name', value: value.text === '' ? 'Empty' : value.text }];
}

export const NAME_TYPE_WORDS: Readonly<Record<GeneralName['type'], string>> = {
  dns: 'DNS name',
  email: 'Email',
  uri: 'URI',
  ip: 'IP address',
  directory: 'Directory name',
  other: 'Other name',
  registeredId: 'Registered ID',
  x400: 'X.400 address',
  ediParty: 'EDI party name',
};

/** A general name as a field: its type, and for an `other` name the name of its OID. */
const generalField = (name: GeneralName): Draft => ({ label: name.type === 'other' && name.label !== undefined && name.label !== '' ? name.label : NAME_TYPE_WORDS[name.type], value: name.value, mono: name.type === 'ip' || name.type === 'registeredId' });

const generalFields = (names: readonly GeneralName[] | undefined): Draft[] => (names ?? []).map(generalField);

function pointFields(point: DistributionPoint, position: number): Draft {
  return { label: `Distribution point ${String(position + 1)}`, children: [...generalFields(point.names), ...point.reasons.map((reason): Draft => ({ label: 'Reason', value: reason })), ...(point.issuer.length === 0 ? [] : [{ label: 'CRL issuer', children: generalFields(point.issuer) }])] };
}

const accessField = ({ method, location }: AccessDescription): Draft => ({ label: method.name === undefined || method.name === '' ? method.oid : method.name, value: location.value, mono: true });

function policyFields({ oid, name, qualifiers }: Policy): Draft {
  return { label: 'Policy', value: withOID({ oid, name }), children: qualifiers.map((qualifier): Draft => ({ label: qualifier.kind, value: qualifier.value })) };
}

function sctFields(sct: SCT, position: number): Draft {
  return {
    label: `Signed certificate timestamp ${String(position + 1)}`,
    children: [
      { label: 'Version', value: String(sct.version) },
      { label: 'Log ID', value: hexPairs(sct.logId), mono: true },
      { label: 'Timestamp', value: instantWords(sct.timestamp) },
      field('Hash algorithm', sct.hash),
      field('Signature algorithm', sct.signature),
    ].filter((child): child is Draft => child !== undefined),
  };
}

/** What an extension says, by its kind: a field for each thing it holds. An extension that did not parse says so and holds its value as hex. */
function extensionFields(extension: Extension): Array<Draft | undefined> {
  if (extension.error !== undefined) {
    return [{ label: 'Not read', value: extension.error }, ...rawFields(extension)];
  }

  switch (extension.kind) {
    case 'subjectAltName':
    case 'issuerAltName':
      return [...generalFields(extension.names), extension.omitted === undefined || extension.omitted === 0 ? undefined : { label: 'Not shown', value: `${String(extension.omitted)} more` }];
    case 'keyUsage':
    case 'netscapeCertType':
      return (extension.usages ?? []).map((usage): Draft => ({ label: 'Usage', value: usage }));
    case 'extendedKeyUsage':
      return (extension.purposes ?? []).map((purpose): Draft => ({ label: 'Purpose', value: withOID(purpose) }));
    case 'basicConstraints':
      return [field('Certificate authority', yesNo(extension.ca === true)), extension.pathLen === undefined ? undefined : field('Path length', String(extension.pathLen))];
    case 'subjectKeyId':
      return [field('Key ID', bytes(extension.keyId), true)];
    case 'authorityKeyId':
      return [field('Key ID', bytes(extension.keyId), true), group('Issuer', generalFields(extension.authorityIssuer)), field('Serial number', bytes(extension.authoritySerial), true)];
    case 'crlDistributionPoints':
      return (extension.points ?? []).map(pointFields);
    case 'authorityInfoAccess':
    case 'subjectInfoAccess':
      return (extension.access ?? []).map(accessField);
    case 'certificatePolicies':
      return (extension.policies ?? []).map(policyFields);
    case 'signedCertificateTimestamps':
      return (extension.scts ?? []).map(sctFields);
    case 'nameConstraints':
      return [group('Permitted', generalFields(extension.permitted)), group('Excluded', generalFields(extension.excluded))];
    case 'policyConstraints':
      return [
        extension.requireExplicitPolicy === undefined ? undefined : field('Require explicit policy', String(extension.requireExplicitPolicy)),
        extension.inhibitPolicyMapping === undefined ? undefined : field('Inhibit policy mapping', String(extension.inhibitPolicyMapping)),
      ];
    case 'inhibitAnyPolicy':
      return [extension.skipCerts === undefined ? undefined : field('Skip certificates', String(extension.skipCerts))];
    case 'policyMappings':
      return (extension.mappings ?? []).map((mapping): Draft => ({ label: withOID(mapping.issuer), value: withOID(mapping.subject) }));
    case 'tlsFeature':
      return (extension.features ?? []).map((feature): Draft => ({ label: 'Feature', value: feature }));
    case 'netscapeComment':
      return [field('Comment', extension.text)];
    case 'precertificatePoison':
    case 'ocspNoCheck':
      return [];
    case 'unknown':
      return rawFields(extension);
  }
}

/** The value of an extension the backend does not read, as hex: the first bytes when it cut the value. */
function rawFields({ raw, rawSize }: Extension): Array<Draft | undefined> {
  if (raw === undefined || raw === '') {
    return [];
  }

  const cut = rawSize !== undefined && rawSize * 2 > raw.length;
  return [field(cut ? `Value (first ${String(raw.length / 2)} of ${String(rawSize)} bytes)` : 'Value', bytes(raw), true)];
}

function extensionGroup(extension: Extension): Draft {
  return {
    label: extension.name === undefined || extension.name === '' ? extension.oid : extension.name,
    value: extension.critical ? 'Critical' : undefined,
    children: [{ label: 'Object ID', value: extension.oid, mono: true }, { label: 'Critical', value: yesNo(extension.critical) }, ...extensionFields(extension).filter((child): child is Draft => child !== undefined)],
  };
}

function keyFields(key: PublicKey): Draft[] {
  return [
    { label: 'Algorithm', value: key.algorithm === key.oid ? key.algorithm : `${key.algorithm} (${key.oid})` },
    field('Size', key.bits === undefined || key.bits === 0 ? undefined : `${String(key.bits)} bits`),
    field('Curve', key.curve),
    key.exponent === undefined ? undefined : field('Exponent', String(key.exponent)),
    field('Modulus', bytes(key.modulus), true),
    field('Public key', bytes(key.key), true),
    field('SHA-256 of the key', bytes(key.sha256), true),
  ].filter((child): child is Draft => child !== undefined);
}

function certificateFields(certificate: Certificate): Array<Draft | undefined> {
  return [
    field('Version', String(certificate.version)),
    field('Serial number', bytes(certificate.serial), true),
    { label: 'Signature algorithm', value: certificate.signatureAlgorithm.name === certificate.signatureAlgorithm.oid ? certificate.signatureAlgorithm.name : `${certificate.signatureAlgorithm.name} (${certificate.signatureAlgorithm.oid})` },
    group('Issuer', nameFields(certificate.issuer)),
    group('Validity', [{ label: 'Not before', value: instantWords(certificate.notBefore) }, { label: 'Not after', value: instantWords(certificate.notAfter) }]),
    group('Subject', nameFields(certificate.subject)),
    group('Public key', keyFields(certificate.publicKey)),
    group('Extensions', certificate.extensions.map(extensionGroup)),
    field('Signature value', bytes(certificate.signature), true),
    group('Fingerprints', [{ label: 'SHA-256', value: hexPairs(certificate.fingerprints.sha256), mono: true }, { label: 'SHA-1', value: hexPairs(certificate.fingerprints.sha1), mono: true }]),
  ];
}

function requestFields(request: Request): Array<Draft | undefined> {
  return [
    field('Version', String(request.version)),
    { label: 'Signature algorithm', value: request.signatureAlgorithm.name },
    group('Subject', nameFields(request.subject)),
    group('Public key', keyFields(request.publicKey)),
    group('Requested extensions', request.extensions.map(extensionGroup)),
    { label: 'Signature verifies', value: yesNo(request.signatureValid) },
    field('Signature value', bytes(request.signature), true),
    group('Fingerprints', [{ label: 'SHA-256', value: hexPairs(request.sha256), mono: true }]),
  ];
}

function privateKeyFields(key: PrivateKey): Array<Draft | undefined> {
  return [
    field('Format', key.format),
    { label: 'Passphrase protected', value: yesNo(key.encrypted) },
    field('Algorithm', key.algorithm),
    field('Size', key.bits === undefined || key.bits === 0 ? undefined : `${String(key.bits)} bits`),
    field('Curve', key.curve),
    field('SHA-256 of the public key', bytes(key.sha256), true),
  ];
}

/** The Details of a block. The key itself is never in them: a private key is what identifies it. */
export function fieldsOf(block: Block): readonly Field[] {
  const id = `block-${String(block.index)}`;
  switch (block.kind) {
    case 'certificate':
      return named(id, certificateFields(block.certificate));
    case 'request':
      return named(id, requestFields(block.request));
    case 'publicKey':
      return named(id, [group('Public key', keyFields(block.publicKey))]);
    case 'privateKey':
      return named(id, privateKeyFields(block.privateKey));
    case 'other':
      return named(id, [field('Kind', block.label === '' ? 'Not named' : block.label), field('Size', `${String(block.size)} bytes`)]);
    case 'invalid':
      return named(id, [{ label: 'Not read', value: block.error }, field('Size', `${String(block.size)} bytes`)]);
  }
}

/** The public key a block holds, for the blocks that hold one. */
export function publicKeyOf(block: Block): PublicKey | undefined {
  switch (block.kind) {
    case 'certificate':
      return block.certificate.publicKey;
    case 'request':
      return block.request.publicKey;
    case 'publicKey':
      return block.publicKey;
    default:
      return undefined;
  }
}
