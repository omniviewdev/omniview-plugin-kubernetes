import type { Block, Bundle, LinkStatus, Name, ProblemCode, PublicKey } from './model';

// The words of the viewer: what a block is called, how a key and a name are written, and how the blocks of one value are laid out as a chain. Pure functions of the model.

/** A block that has a public face to read: a certificate, a request or a public key. */
export type Viewable = Extract<Block, { readonly kind: 'certificate' | 'request' | 'publicKey' }>;

export const isViewable = (block: Block): block is Viewable => block.kind === 'certificate' || block.kind === 'request' || block.kind === 'publicKey';

/** Bytes as the tools of a certificate print them: pairs of hex digits joined by colons. */
export function hexPairs(hex: string): string {
  return hex.match(/.{1,2}/gu)?.join(':') ?? '';
}

/** The first value of the first of these attribute types the name has. */
export function attributeOf(name: Name, ...types: readonly string[]): string | undefined {
  for (const type of types) {
    const found = name.attributes.find((candidate) => candidate.type === type && candidate.value !== '');
    if (found !== undefined) {
      return found.value;
    }
  }

  return undefined;
}

/** What a name is called when it is named in a line: its common name, else its organization, else the whole name as it is written. */
export function nameTitle(name: Name): string {
  return attributeOf(name, 'CN', 'O', 'OU') ?? (name.text === '' ? 'No name' : name.text);
}

/** A key as a person says it: `RSA 2048 bits`, `ECDSA P-256`, `Ed25519`. */
export function keyWords({ algorithm, bits, curve }: Pick<PublicKey, 'algorithm' | 'bits' | 'curve'>): string {
  if (curve !== undefined && curve !== '') {
    return `${algorithm} ${curve}`;
  }

  return bits === undefined || bits === 0 ? algorithm : `${algorithm} ${String(bits)} bits`;
}

/** What a block is, in a few words, and what it is called: the subject's name for what has one. */
export function blockTitle(block: Block): string {
  switch (block.kind) {
    case 'certificate':
      return nameTitle(block.certificate.subject);
    case 'request':
      return nameTitle(block.request.subject);
    case 'publicKey':
      return `${keyWords(block.publicKey)} public key`;
    case 'privateKey': {
      const { algorithm, bits, curve, format } = block.privateKey;
      return algorithm === undefined ? `Private key (${format})` : `${keyWords({ algorithm, bits, curve })} private key`;
    }
    case 'other':
      return block.label === '' ? 'Other data' : block.label;
    case 'invalid':
      return 'Unreadable block';
  }
}

export const BLOCK_KIND_WORDS: Readonly<Record<Block['kind'], string>> = {
  certificate: 'Certificate',
  request: 'Certificate request',
  publicKey: 'Public key',
  privateKey: 'Private key',
  other: 'Other data',
  invalid: 'Unreadable',
};

/** What a link says of how a certificate stands to the one that issued it, from the bundle alone: no trust store is consulted, so none of it says the chain is trusted. */
export const LINK_WORDS: Readonly<Record<LinkStatus, string>> = {
  selfSigned: 'Signs itself',
  signed: 'Signature verified by the next certificate',
  issuerAbsent: 'Its issuer is not in this value',
  badSignature: 'Not signed by the certificate that has its issuer\u2019s name',
  issuerNotCA: 'Signed by a certificate that may not sign certificates',
  unverified: 'Signature could not be checked',
};

export const PROBLEM_WORDS: Readonly<Record<ProblemCode, string>> = {
  outOfOrder: 'The certificates are not in the order a TLS server sends them: leaf first, then each one\u2019s issuer.',
  unrelated: 'Some certificates are not part of the leaf\u2019s chain.',
  duplicate: 'Some certificates are copies of earlier ones.',
  badSignature: 'A certificate was not signed by the one that has its issuer\u2019s name.',
  issuerNotCA: 'A certificate was signed by one that may not sign certificates.',
};

/** One entry of the chain selector: a block, how deep it is in the chain (the leaf is 0) and whether the chain holds it. */
export type ChainEntry = {
  readonly block: Block;
  /** The place in the chain from its leaf, or undefined for a block that is not part of it. */
  readonly depth: number | undefined;
};

/**
 * The blocks of a value in the order they are read: the chain from its leaf up when the certificates make one chain, then the rest in the order they are in. A value whose certificates make no one chain (a bundle of authorities) is in its own order.
 */
export function chainEntries({ blocks, chain }: Bundle): readonly ChainEntry[] {
  const path = chain?.path ?? [];
  const chained = path.flatMap((index) => {
    const block = blocks[index];
    return block === undefined ? [] : [{ block, depth: path.indexOf(index) } satisfies ChainEntry];
  });
  const rest = blocks.filter((block) => !path.includes(block.index)).map((block): ChainEntry => ({ block, depth: undefined }));
  return [...chained, ...rest];
}

/** The PEM of every certificate of a value in the order the selector draws them: what a person exports for a chain. */
export function chainPem(bundle: Bundle): string {
  return chainEntries(bundle)
    .map(({ block }) => (block.kind === 'certificate' ? block.pem : undefined))
    .filter((pem): pem is string => pem !== undefined)
    .join('');
}
