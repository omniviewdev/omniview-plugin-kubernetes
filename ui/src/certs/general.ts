import { attributeOf, blockTitle, hexPairs, keyWords, LINK_WORDS } from './describe';
import type { Block, Bundle, Extension, Name, Source } from './model';
import { instantWords } from './validity';

// The General tab of a block: the facts a person looks for first, as the certificate viewers of a browser put them: who it was issued to and by, when it is valid, its fingerprints, and what its key is. Plain rows of text; the viewer draws them, and draws
// the validity (a state that needs the clock) and the alternative names (a list that may be long) itself.

export type GeneralRow = {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  /** An identifier or bytes: the code face. */
  readonly mono?: true;
};

export type GeneralSection = {
  readonly id: string;
  readonly title: string;
  readonly rows: readonly GeneralRow[];
};

/** Where a block is read: its value, the key of the object it is in and the values read with it. */
export type GeneralContext = {
  readonly key: string;
  readonly bundle: Bundle;
  readonly sources: readonly Source[];
};

const row = (id: string, label: string, value: string | undefined, mono?: true): GeneralRow | undefined => (value === undefined || value === '' ? undefined : { id, label, value, ...(mono === true ? { mono } : {}) });

const section = (id: string, title: string, rows: ReadonlyArray<GeneralRow | undefined>): GeneralSection | undefined => {
  const present = rows.filter((entry): entry is GeneralRow => entry !== undefined);
  return present.length === 0 ? undefined : { id, title, rows: present };
};

/** The rows of a name that a person asks for: the attributes the viewers of a browser list, and a name that has none of them as it is written. */
function nameRows(name: Name, prefix: string): Array<GeneralRow | undefined> {
  const rows = [
    row(`${prefix}-cn`, 'Common name', attributeOf(name, 'CN')),
    row(`${prefix}-o`, 'Organization', attributeOf(name, 'O')),
    row(`${prefix}-ou`, 'Organizational unit', attributeOf(name, 'OU')),
    row(`${prefix}-c`, 'Country', attributeOf(name, 'C')),
    row(`${prefix}-st`, 'State or province', attributeOf(name, 'ST')),
    row(`${prefix}-l`, 'Locality', attributeOf(name, 'L')),
  ];
  return rows.some((entry) => entry !== undefined) ? rows : [row(`${prefix}-name`, 'Name', name.text === '' ? 'Empty' : name.text)];
}

/** The alternative names of a certificate: what a TLS client checks a host name against. */
export function alternativeNames(extensions: readonly Extension[]): Extension | undefined {
  return extensions.find((extension) => extension.kind === 'subjectAltName' && extension.error === undefined);
}

/** What the certificate is, as the chain it is in says: the authority that issued it, when the value holds it. */
function chainRows(block: Block, { bundle }: GeneralContext): Array<GeneralRow | undefined> {
  const link = bundle.chain?.links.find((candidate) => candidate.block === block.index);
  if (link === undefined) {
    return [];
  }

  const issuer = link.issuer === undefined ? undefined : bundle.blocks[link.issuer];
  return [row('link', 'In this value', LINK_WORDS[link.status]), issuer === undefined ? undefined : row('issuer', 'Issuer in this value', blockTitle(issuer))];
}

/** Which certificates, requests and keys read with a private key it belongs to, by name. */
function belongsTo(block: Extract<Block, { readonly kind: 'privateKey' }>, { key, sources }: GeneralContext): string {
  const names = block.privateKey.matches.flatMap((match) => {
    const where = sources.find((source) => source.key === (match.key ?? key));
    const found = where?.bundle.blocks[match.block];
    return found === undefined || where === undefined ? [] : [`${blockTitle(found)} (${where.key})`];
  });
  return names.length === 0 ? 'Nothing read with it has this public key' : names.join(', ');
}

function sectionsOf(block: Block, context: GeneralContext): ReadonlyArray<GeneralSection | undefined> {
  switch (block.kind) {
      case 'certificate': {
        const { certificate } = block;
        return [
          section('issued-to', 'Issued to', [...nameRows(certificate.subject, 'to'), row('serial', 'Serial number', hexPairs(certificate.serial), true)]),
          section('issued-by', 'Issued by', nameRows(certificate.issuer, 'by')),
          section('validity', 'Validity', [row('not-before', 'Issued on', instantWords(certificate.notBefore)), row('not-after', 'Expires on', instantWords(certificate.notAfter))]),
          section('fingerprints', 'Fingerprints', [row('sha256', 'SHA-256', hexPairs(certificate.fingerprints.sha256), true), row('sha1', 'SHA-1', hexPairs(certificate.fingerprints.sha1), true)]),
          section('key', 'Public key', [
            row('algorithm', 'Algorithm', keyWords(certificate.publicKey)),
            row('signature', 'Signature', certificate.signatureAlgorithm.name),
            row('role', 'Role', certificate.ca ? 'Certificate authority' : certificate.selfSigned ? 'Self-signed end-entity certificate' : 'End-entity certificate'),
          ]),
          section('chain', 'Chain', chainRows(block, context)),
        ];
      }
      case 'request':
        return [
          section('subject', 'Subject', nameRows(block.request.subject, 'subject')),
          section('key', 'Public key', [row('algorithm', 'Algorithm', keyWords(block.request.publicKey)), row('signature', 'Signature', block.request.signatureAlgorithm.name), row('valid', 'Signature verifies', block.request.signatureValid ? 'Yes' : 'No')]),
          section('fingerprints', 'Fingerprints', [row('sha256', 'SHA-256', hexPairs(block.request.sha256), true)]),
        ];
      case 'publicKey':
        return [section('key', 'Public key', [row('algorithm', 'Algorithm', keyWords(block.publicKey)), row('sha256', 'SHA-256 of the key', hexPairs(block.publicKey.sha256), true)])];
      case 'privateKey': {
        const { privateKey } = block;
        return [
          section('key', 'Private key', [
            row('format', 'Format', privateKey.format),
            row('algorithm', 'Algorithm', privateKey.algorithm === undefined ? undefined : keyWords({ algorithm: privateKey.algorithm, bits: privateKey.bits, curve: privateKey.curve })),
            row('encrypted', 'Passphrase protected', privateKey.encrypted ? 'Yes' : 'No'),
            row('public', 'SHA-256 of its public key', privateKey.sha256 === undefined ? undefined : hexPairs(privateKey.sha256), true),
          ]),
          section('match', 'Belongs to', [row('belongs', 'Matches', belongsTo(block, context))]),
        ];
      }
      case 'other':
        return [section('block', 'Block', [row('label', 'Kind', block.label === '' ? 'Not named' : block.label), row('size', 'Size', `${String(block.size)} bytes`)])];
      case 'invalid':
        return [section('block', 'Block', [row('error', 'Not read', block.error), row('size', 'Size', `${String(block.size)} bytes`)])];
  }
}

export function generalOf(block: Block, context: GeneralContext): readonly GeneralSection[] {
  return sectionsOf(block, context).filter((entry): entry is GeneralSection => entry !== undefined);
}
