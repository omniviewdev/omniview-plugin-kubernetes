import {
  EXTENSION_KINDS,
  type AccessDescription,
  type Algorithm,
  type Attribute,
  type Block,
  type Bundle,
  type BundleNote,
  type Certificate,
  type Chain,
  type ChainOrder,
  type DistributionPoint,
  type Extension,
  type ExtensionKind,
  type Fingerprints,
  type GeneralName,
  type GeneralNameType,
  type Inspection,
  type Link,
  type LinkStatus,
  type Name,
  type NamedOID,
  type Policy,
  type PolicyMapping,
  type PrivateKey,
  type Problem,
  type ProblemCode,
  type PublicKey,
  type PullSecret,
  type Qualifier,
  type Ref,
  type Registry,
  type RegistryCredential,
  type Request,
  type SCT,
  type Source,
  type TokenClaims,
} from './model';

// How the page reads the answer of the backend's `kubernetes.data-inspect.v1`: each member is kept only when it has the shape the backend gives it, and an answer in which one does not is no answer at all (`undefined`), never a partial truth
// drawn as a whole. The members that are read are the ones `model.ts` names; anything else the wire carries is not copied, so nothing the page does not name reaches a component. What the blocks say of each other (the chain, a key's matches) is
// checked against the blocks it names, so a reference to a block that is not there is a refusal and not a link that goes nowhere.

class Malformed extends Error {}

type Wire = Readonly<Record<string, unknown>>;

const isWire = (value: unknown): value is Wire => typeof value === 'object' && value !== null && !Array.isArray(value);

function wire(value: unknown): Wire {
  if (!isWire(value)) {
    throw new Malformed('not an object');
  }

  return value;
}

/** The wire carries an integer as a number or as its decimal text, as the host's value reader gives them: one that is not a whole number of the safe range is no number. */
function whole(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : undefined;
  }

  if (typeof value === 'string' && /^-?\d{1,16}$/u.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  return undefined;
}

const text = (from: Wire, key: string): string => {
  const value = from[key];
  if (typeof value !== 'string') {
    throw new Malformed(key);
  }

  return value;
};

const textOrNone = (from: Wire, key: string): string | undefined => {
  const value = from[key];
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new Malformed(key);
  }

  return value;
};

const integer = (from: Wire, key: string): number => {
  const value = whole(from[key]);
  if (value === undefined) {
    throw new Malformed(key);
  }

  return value;
};

const integerOrNone = (from: Wire, key: string): number | undefined => {
  if (from[key] === undefined) {
    return undefined;
  }

  return integer(from, key);
};

/** A count or a size: a whole number that is not negative. */
const count = (from: Wire, key: string): number => {
  const value = integer(from, key);
  if (value < 0) {
    throw new Malformed(key);
  }

  return value;
};

const countOrZero = (from: Wire, key: string): number => (from[key] === undefined ? 0 : count(from, key));

const countOrNone = (from: Wire, key: string): number | undefined => (from[key] === undefined ? undefined : count(from, key));

const flag = (from: Wire, key: string): boolean => {
  const value = from[key];
  if (typeof value !== 'boolean') {
    throw new Malformed(key);
  }

  return value;
};

const flagOrNone = (from: Wire, key: string): boolean | undefined => (from[key] === undefined ? undefined : flag(from, key));

function items<T>(from: Wire, key: string, read: (item: unknown, position: number) => T): readonly T[] {
  const value = from[key];
  if (!Array.isArray(value)) {
    throw new Malformed(key);
  }

  return value.map((item: unknown, position) => read(item, position));
}

const itemsOrNone = <T>(from: Wire, key: string, read: (item: unknown, position: number) => T): readonly T[] | undefined => (from[key] === undefined ? undefined : items(from, key, read));

function choice<T extends string>(from: Wire, key: string, allowed: readonly T[]): T {
  const value = text(from, key);
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) {
    throw new Malformed(key);
  }

  return found;
}

const choiceOrNone = <T extends string>(from: Wire, key: string, allowed: readonly T[]): T | undefined => (from[key] === undefined ? undefined : choice(from, key, allowed));

const stringOf = (item: unknown): string => {
  if (typeof item !== 'string') {
    throw new Malformed('text');
  }

  return item;
};

// --- names, keys, extensions ---------------------------------------------------------------------------------------------------------------------------------------

function attribute(item: unknown): Attribute {
  const from = wire(item);
  return { type: text(from, 'type'), oid: text(from, 'oid'), label: text(from, 'label'), value: text(from, 'value') };
}

function name(item: unknown): Name {
  const from = wire(item);
  return { text: text(from, 'text'), attributes: items(from, 'attributes', attribute) };
}

function algorithm(item: unknown): Algorithm {
  const from = wire(item);
  return { name: text(from, 'name'), oid: text(from, 'oid') };
}

function publicKey(item: unknown): PublicKey {
  const from = wire(item);
  return {
    algorithm: text(from, 'algorithm'),
    oid: text(from, 'oid'),
    bits: countOrNone(from, 'bits'),
    curve: textOrNone(from, 'curve'),
    exponent: countOrNone(from, 'exponent'),
    modulus: textOrNone(from, 'modulus'),
    key: textOrNone(from, 'key'),
    sha256: text(from, 'sha256'),
  };
}

const GENERAL_NAMES: readonly GeneralNameType[] = ['dns', 'email', 'uri', 'ip', 'directory', 'other', 'registeredId', 'x400', 'ediParty'];

function generalName(item: unknown): GeneralName {
  const from = wire(item);
  return { type: choice(from, 'type', GENERAL_NAMES), value: text(from, 'value'), oid: textOrNone(from, 'oid'), label: textOrNone(from, 'label') };
}

function namedOID(item: unknown): NamedOID {
  const from = wire(item);
  return { oid: text(from, 'oid'), name: textOrNone(from, 'name') };
}

const generalNames = (from: Wire, key: string): readonly GeneralName[] => (from[key] === undefined ? [] : items(from, key, generalName));
const texts = (from: Wire, key: string): readonly string[] => (from[key] === undefined ? [] : items(from, key, stringOf));

function distributionPoint(item: unknown): DistributionPoint {
  const from = wire(item);
  return { names: generalNames(from, 'names'), reasons: texts(from, 'reasons'), issuer: generalNames(from, 'issuer') };
}

function access(item: unknown): AccessDescription {
  const from = wire(item);
  return { method: namedOID(from.method), location: generalName(from.location) };
}

function qualifier(item: unknown): Qualifier {
  const from = wire(item);
  return { kind: text(from, 'kind'), value: text(from, 'value') };
}

function policy(item: unknown): Policy {
  const from = wire(item);
  return { oid: text(from, 'oid'), name: textOrNone(from, 'name'), qualifiers: from.qualifiers === undefined ? [] : items(from, 'qualifiers', qualifier) };
}

function mapping(item: unknown): PolicyMapping {
  const from = wire(item);
  return { issuer: namedOID(from.issuer), subject: namedOID(from.subject) };
}

function timestamp(item: unknown): SCT {
  const from = wire(item);
  return { version: count(from, 'version'), logId: text(from, 'logId'), timestamp: integer(from, 'timestamp'), hash: textOrNone(from, 'hash'), signature: textOrNone(from, 'signature') };
}

function extension(item: unknown): Extension {
  const from = wire(item);
  const kind: ExtensionKind = choice(from, 'kind', EXTENSION_KINDS);
  return {
    oid: text(from, 'oid'),
    name: textOrNone(from, 'name'),
    critical: flag(from, 'critical'),
    kind,
    error: textOrNone(from, 'error'),
    raw: textOrNone(from, 'raw'),
    rawSize: countOrNone(from, 'rawSize'),
    names: itemsOrNone(from, 'names', generalName),
    omitted: countOrNone(from, 'omitted'),
    usages: itemsOrNone(from, 'usages', stringOf),
    purposes: itemsOrNone(from, 'purposes', namedOID),
    ca: flagOrNone(from, 'ca'),
    pathLen: countOrNone(from, 'pathLen'),
    keyId: textOrNone(from, 'keyId'),
    authorityIssuer: itemsOrNone(from, 'authorityIssuer', generalName),
    authoritySerial: textOrNone(from, 'authoritySerial'),
    points: itemsOrNone(from, 'points', distributionPoint),
    access: itemsOrNone(from, 'access', access),
    policies: itemsOrNone(from, 'policies', policy),
    scts: itemsOrNone(from, 'scts', timestamp),
    permitted: itemsOrNone(from, 'permitted', generalName),
    excluded: itemsOrNone(from, 'excluded', generalName),
    requireExplicitPolicy: countOrNone(from, 'requireExplicitPolicy'),
    inhibitPolicyMapping: countOrNone(from, 'inhibitPolicyMapping'),
    skipCerts: countOrNone(from, 'skipCerts'),
    mappings: itemsOrNone(from, 'mappings', mapping),
    features: itemsOrNone(from, 'features', stringOf),
    text: textOrNone(from, 'text'),
  };
}

const extensions = (from: Wire): readonly Extension[] => (from.extensions === undefined ? [] : items(from, 'extensions', extension));

function fingerprints(item: unknown): Fingerprints {
  const from = wire(item);
  return { sha1: text(from, 'sha1'), sha256: text(from, 'sha256') };
}

function certificate(item: unknown): Certificate {
  const from = wire(item);
  return {
    version: count(from, 'version'),
    serial: text(from, 'serial'),
    signatureAlgorithm: algorithm(from.signatureAlgorithm),
    issuer: name(from.issuer),
    subject: name(from.subject),
    notBefore: integer(from, 'notBefore'),
    notAfter: integer(from, 'notAfter'),
    publicKey: publicKey(from.publicKey),
    extensions: extensions(from),
    signature: text(from, 'signature'),
    fingerprints: fingerprints(from.fingerprints),
    selfSigned: flag(from, 'selfSigned'),
    ca: flag(from, 'ca'),
  };
}

function request(item: unknown): Request {
  const from = wire(item);
  return {
    version: count(from, 'version'),
    subject: name(from.subject),
    signatureAlgorithm: algorithm(from.signatureAlgorithm),
    publicKey: publicKey(from.publicKey),
    extensions: extensions(from),
    signature: text(from, 'signature'),
    signatureValid: flag(from, 'signatureValid'),
    sha256: text(from, 'sha256'),
  };
}

function reference(item: unknown): Ref {
  const from = wire(item);
  return { key: textOrNone(from, 'key'), block: count(from, 'block') };
}

function privateKey(item: unknown): PrivateKey {
  const from = wire(item);
  return {
    format: text(from, 'format'),
    encrypted: flag(from, 'encrypted'),
    algorithm: textOrNone(from, 'algorithm'),
    bits: countOrNone(from, 'bits'),
    curve: textOrNone(from, 'curve'),
    sha256: textOrNone(from, 'sha256'),
    matches: from.matches === undefined ? [] : items(from, 'matches', reference),
  };
}

// --- blocks and chains ---------------------------------------------------------------------------------------------------------------------------------------------

function block(item: unknown, position: number): Block {
  const from = wire(item);
  const index = count(from, 'index');
  if (index !== position) {
    throw new Malformed('index');
  }

  const base = { index, label: textOrNone(from, 'label') ?? '', encoding: choice(from, 'encoding', ['pem', 'der']), size: count(from, 'size') };
  switch (text(from, 'kind')) {
    case 'certificate':
      return { ...base, kind: 'certificate', certificate: certificate(from.certificate), pem: text(from, 'pem') };
    case 'request':
      return { ...base, kind: 'request', request: request(from.request), pem: text(from, 'pem') };
    case 'publicKey':
      return { ...base, kind: 'publicKey', publicKey: publicKey(from.publicKey), pem: text(from, 'pem') };
    case 'privateKey':
      return { ...base, kind: 'privateKey', privateKey: privateKey(from.privateKey) };
    case 'other':
      return { ...base, kind: 'other' };
    case 'invalid':
      return { ...base, kind: 'invalid', error: text(from, 'error') };
    default:
      throw new Malformed('kind');
  }
}

const LINK_STATUSES: readonly LinkStatus[] = ['selfSigned', 'signed', 'issuerAbsent', 'badSignature', 'issuerNotCA', 'unverified'];
const ORDERS: readonly ChainOrder[] = ['single', 'leaf-first', 'root-first', 'scrambled', 'set'];
const PROBLEM_CODES: readonly ProblemCode[] = ['outOfOrder', 'unrelated', 'duplicate', 'badSignature', 'issuerNotCA'];

function chain(item: unknown, blocks: readonly Block[]): Chain {
  const from = wire(item);
  // What the chain is made of is the blocks of the bundle that hold a certificate.
  const certificates = (value: unknown): number => {
    const found = whole(value);
    if (found === undefined || blocks[found]?.kind !== 'certificate') {
      throw new Malformed('chain');
    }

    return found;
  };
  const links = items(from, 'links', (entry): Link => {
    const link = wire(entry);
    return { block: certificates(link.block), status: choice(link, 'status', LINK_STATUSES), issuer: link.issuer === undefined ? undefined : certificates(link.issuer) };
  });
  const problems = (entry: unknown): Problem => {
    const problem = wire(entry);
    return { code: choice(problem, 'code', PROBLEM_CODES), blocks: items(problem, 'blocks', certificates) };
  };
  return {
    links,
    leaves: items(from, 'leaves', certificates),
    path: from.path === undefined ? [] : items(from, 'path', certificates),
    order: choice(from, 'order', ORDERS),
    problems: from.problems === undefined ? [] : items(from, 'problems', problems),
  };
}

const NOTES: readonly BundleNote[] = ['base64-pem', 'base64-der'];

function bundle(item: unknown): Bundle {
  const from = wire(item);
  const blocks = items(from, 'blocks', block);
  return {
    blocks,
    chain: from.chain === undefined ? undefined : chain(from.chain, blocks),
    skipped: countOrZero(from, 'skipped'),
    truncated: countOrZero(from, 'truncated'),
    notes: from.notes === undefined ? [] : items(from, 'notes', (entry) => choice({ note: entry }, 'note', NOTES)),
  };
}

function source(item: unknown): Source {
  const from = wire(item);
  return { key: text(from, 'key'), size: count(from, 'size'), bundle: bundle(from.bundle) };
}

/** A key's matches name blocks that the answer holds: of the value they are in, or of the one that was read with it. */
function checkMatches(sources: readonly Source[]): void {
  for (const { key, bundle: held } of sources) {
    for (const found of held.blocks) {
      if (found.kind !== 'privateKey') {
        continue;
      }

      for (const match of found.privateKey.matches) {
        const target = sources.find((candidate) => candidate.key === (match.key ?? key));
        if (target?.bundle.blocks[match.block] === undefined) {
          throw new Malformed('matches');
        }
      }
    }
  }
}

// --- pull Secrets and tokens --------------------------------------------------------------------------------------------------------------------------------------

const CREDENTIALS: readonly RegistryCredential[] = ['password', 'token', 'none'];

function registry(item: unknown): Registry {
  const from = wire(item);
  return {
    server: text(from, 'server'),
    host: text(from, 'host'),
    username: textOrNone(from, 'username'),
    credential: choice(from, 'credential', CREDENTIALS),
    problem: choiceOrNone(from, 'problem', ['bad-auth']),
  };
}

function pullSecret(item: unknown): PullSecret {
  const from = wire(item);
  return {
    registries: items(from, 'registries', registry),
    omitted: countOrZero(from, 'omitted'),
    problem: choiceOrNone(from, 'problem', ['empty', 'invalid-json', 'no-registries']),
  };
}

function token(item: unknown): TokenClaims {
  const from = wire(item);
  return {
    algorithm: textOrNone(from, 'algorithm'),
    issuer: textOrNone(from, 'issuer'),
    subject: textOrNone(from, 'subject'),
    audience: from.audience === undefined ? [] : items(from, 'audience', stringOf),
    namespace: textOrNone(from, 'namespace'),
    serviceAccount: textOrNone(from, 'serviceAccount'),
    serviceAccountUid: textOrNone(from, 'serviceAccountUid'),
    secretName: textOrNone(from, 'secretName'),
    issuedAt: integerOrNone(from, 'issuedAt'),
    notBefore: integerOrNone(from, 'notBefore'),
    expiresAt: integerOrNone(from, 'expiresAt'),
    problem: choiceOrNone(from, 'problem', ['empty', 'not-a-token']),
  };
}

/** The answer of the backend, or undefined when any part of it is not what the backend says it is. */
export function decodeInspection(answer: unknown): Inspection | undefined {
  try {
    const from = wire(answer);
    const sources = items(from, 'sources', source);
    checkMatches(sources);
    return {
      resourceVersion: text(from, 'resourceVersion'),
      type: textOrNone(from, 'type'),
      sources,
      omittedKeys: countOrZero(from, 'omittedKeys'),
      pullSecret: from.pullSecret === undefined ? undefined : pullSecret(from.pullSecret),
      token: from.token === undefined ? undefined : token(from.token),
    };
  } catch (error: unknown) {
    if (error instanceof Malformed) {
      return undefined;
    }

    throw error;
  }
}
