import type { ReactNode } from 'react';

import { card, listOf, textFact, type DetailFact, type OverviewCard, type OverviewListRow, type OverviewSection } from '../kinds/detail/overview';

import { chainEntries, keyWords, nameTitle } from './describe';
import type { CertificateFacts } from './facts';
import { alternativeNames } from './general';
import type { Block, Certificate, Inspection, PullSecret, Registry, Source, TokenClaims } from './model';
import { instantWords, validityLine, validityOf, VALIDITY_ROLES, VALIDITY_WORDS, worstState, type ValidityState } from './validity';

// What the Overview of a Secret or a ConfigMap says of the certificates, the registries and the token it holds: sections of plain data from the backend's answer (`model.ts`) and the page's clock, drawn by the one generic page. They say what the answer
// holds and nothing of which kind of object it is; the kind that asks decides which objects ask (`../kinds/secrets/sections.ts`). A private key is only ever its kind and whether it belongs to the certificate; a registry is its host and user; a
// token is its claims. Nothing secret is in the answer, so nothing is held back here.

/** What a card that opens the viewer is given: the control that opens it, and the sheet it opens. */
export type Viewer = { readonly open: () => void; readonly layer: ReactNode };

const plural = (count: number, one: string): string => `${String(count)} ${one}${count === 1 ? '' : 's'}`;

const stateFact = (id: string, label: string, state: ValidityState, tip: string): DetailFact => ({ id, label, value: { kind: 'status', word: VALIDITY_WORDS[state], role: VALIDITY_ROLES[state], tip } });

/** The certificates of every source, for the clock: what has to be looked at again when a validity turns. */
export function periodsOf(inspection: Inspection | undefined): ReadonlyArray<{ readonly notBefore: number; readonly notAfter: number }> {
  if (inspection === undefined) {
    return [];
  }

  const certificates = inspection.sources.flatMap(({ bundle }) => bundle.blocks.flatMap((block) => (block.kind === 'certificate' ? [block.certificate] : [])));
  const token = inspection.token;
  return [...certificates, ...(token?.expiresAt === undefined ? [] : [{ notBefore: token.notBefore ?? token.issuedAt ?? Number.NEGATIVE_INFINITY, notAfter: token.expiresAt }])];
}

/** The certificates of a source, in the order the viewer draws them. */
function certificatesOf(source: Source): ReadonlyArray<{ readonly block: Block; readonly certificate: Certificate }> {
  return chainEntries(source.bundle).flatMap(({ block }) => (block.kind === 'certificate' ? [{ block, certificate: block.certificate }] : []));
}

/** The source the card is about: the one the caller names, else the first that holds a certificate. */
function primaryOf(inspection: Inspection, primaryKey: string | undefined): Source | undefined {
  const holding = inspection.sources.filter((source) => certificatesOf(source).length > 0);
  return holding.find((source) => source.key === primaryKey) ?? holding[0];
}

/** What the person is shown a key by: the names a certificate is valid for, the first few of them, and all of them in the tip. */
function namesFact(certificate: Certificate): DetailFact | undefined {
  const names = alternativeNames(certificate.extensions)?.names ?? [];
  if (names.length === 0) {
    return undefined;
  }

  const shown = names.slice(0, 3).map(({ value }) => value);
  const more = names.length - shown.length;
  const tip = names.length > 3 ? names.slice(0, 20).map(({ value }) => value).join(', ') + (names.length > 20 ? `, and ${String(names.length - 20)} more` : '') : undefined;
  return textFact('names', 'Names', more > 0 ? `${shown.join(', ')} +${String(more)}` : shown.join(', '), tip === undefined ? undefined : { tip });
}

/** Whether the private key read with the certificate belongs to it, as a state: nothing when the answer holds no private key. */
function keyFact(inspection: Inspection, source: Source, leaf: Block): DetailFact | undefined {
  for (const where of inspection.sources) {
    for (const block of where.bundle.blocks) {
      if (block.kind !== 'privateKey') {
        continue;
      }

      const { privateKey } = block;
      if (privateKey.matches.some((match) => (match.key ?? where.key) === source.key && match.block === leaf.index)) {
        return { id: 'key', label: 'Private key', value: { kind: 'status', word: 'Matches', role: 'healthy', tip: `${where.key} holds the private key of this certificate.` } };
      }

      if (privateKey.sha256 === undefined) {
        return { id: 'key', label: 'Private key', value: { kind: 'status', word: 'Not checked', role: 'attention', tip: `${where.key} is protected by a passphrase: whose key it is cannot be told.` } };
      }

      return { id: 'key', label: 'Private key', value: { kind: 'status', word: 'Does not match', role: 'error', tip: `${where.key} is not the private key of this certificate.` } };
    }
  }

  return undefined;
}

/** The first certificate of the chain from its leaf up: the one the card says first. */
const leafOf = (source: Source): { readonly block: Block; readonly certificate: Certificate } | undefined => certificatesOf(source)[0];

/** The certificate a Secret holds (TLS, or any key that holds one): who it was issued to and by, whether it is valid, the names it is valid for, and whether the private key belongs to it. */
export function certificateSection(inspection: Inspection, now: number, viewer: Viewer, primaryKey?: string): OverviewCard | undefined {
  const source = primaryOf(inspection, primaryKey);
  const leaf = source === undefined ? undefined : leafOf(source);
  if (source === undefined || leaf === undefined) {
    // The key that should hold the certificate holds none that can be read: a person is told so, and the viewer says why.
    const named = inspection.sources.find((candidate) => candidate.key === primaryKey);
    return named === undefined
      ? undefined
      : card('certificate', 'Certificate', [textFact('unread', 'Certificate', named.bundle.skipped > 0 || named.bundle.blocks.length > 0 ? `${named.key} could not be read as a certificate` : `${named.key} holds no certificate`)], {
          placement: 'main',
          priority: 15,
          ...(named.bundle.blocks.length > 0 || named.bundle.skipped > 0 ? { action: { label: 'View details', onSelect: viewer.open }, layer: viewer.layer } : {}),
        });
  }

  const { certificate } = leaf;
  const validity = validityOf(certificate.notBefore, certificate.notAfter, now);
  const chain = certificatesOf(source);
  return card(
    'certificate',
    chain.length > 1 ? 'Certificate chain' : 'Certificate',
    [
      textFact('issued-to', 'Issued to', nameTitle(certificate.subject)),
      textFact('issued-by', 'Issued by', nameTitle(certificate.issuer)),
      stateFact('status', 'Status', validity.state, validityLine(validity, certificate.notBefore, now)),
      textFact('expires', 'Valid until', instantWords(certificate.notAfter)),
      namesFact(certificate),
      textFact('public-key', 'Public key', keyWords(certificate.publicKey)),
      chain.length > 1 ? textFact('chain', 'Chain', `${plural(chain.length, 'certificate')} in ${source.key}`) : undefined,
      keyFact(inspection, source, leaf.block),
    ],
    { columns: 2, placement: 'main', priority: 15, action: { label: 'View certificate', onSelect: viewer.open }, layer: viewer.layer },
  );
}

/** The key of a TLS Secret that holds its certificate and the key that holds its private key: the card says which it read. */
const TLS_CERTIFICATE = 'tls.crt';
const TLS_PRIVATE_KEY = 'tls.key';

const KEY_WORDS = {
  matches: { word: 'Matches', role: 'healthy', tip: `${TLS_PRIVATE_KEY} holds the private key of this certificate.` },
  differs: { word: 'Does not match', role: 'error', tip: `${TLS_PRIVATE_KEY} is not the private key of this certificate.` },
  // The plugin says nothing of why it could not tell (no key, a passphrase, a key it could not read), and neither does the card.
  unchecked: { word: 'Not checked', role: 'attention', tip: 'Whether the private key belongs to this certificate could not be checked.' },
} as const;

/**
 * The certificate of a TLS Secret as its record's facts say it (`facts.ts`): who it was issued to and by, whether it is valid and until when, how many certificates the key holds, and whether the private key belongs to it. The names it is valid for and
 * its public key are the viewer's. `certificate` is absent for a Secret whose record holds no certificate that could be summarized (none that could be read, one over a bound, or no one certificate that is clearly the leaf), and the card says so, with
 * the control that opens the viewer, which shows what the key holds.
 */
export function certificateFactsSection(certificate: CertificateFacts | undefined, now: number, viewer: Viewer): OverviewCard | undefined {
  if (certificate === undefined) {
    return card('certificate', 'Certificate', [textFact('unread', 'Certificate', `${TLS_CERTIFICATE} holds no certificate that could be summarized`)], {
      placement: 'main',
      priority: 15,
      action: { label: 'View details', onSelect: viewer.open },
      layer: viewer.layer,
    });
  }

  const validity = validityOf(certificate.notBefore, certificate.notAfter, now);
  const key = KEY_WORDS[certificate.keyMatch === undefined ? 'unchecked' : certificate.keyMatch ? 'matches' : 'differs'];
  const chain = certificate.chainLength ?? 1;
  return card(
    'certificate',
    chain > 1 ? 'Certificate chain' : 'Certificate',
    [
      textFact('issued-to', 'Issued to', certificate.subject),
      textFact('issued-by', 'Issued by', certificate.issuer),
      stateFact('status', 'Status', validity.state, validityLine(validity, certificate.notBefore, now)),
      textFact('expires', 'Valid until', instantWords(certificate.notAfter)),
      chain > 1 ? textFact('chain', 'Chain', `${plural(chain, 'certificate')} from the leaf`) : undefined,
      { id: 'key', label: 'Private key', value: { kind: 'status', word: key.word, role: key.role, tip: key.tip } },
    ],
    { columns: 2, placement: 'main', priority: 15, action: { label: 'View certificate', onSelect: viewer.open }, layer: viewer.layer },
  );
}

/** What each key of a ConfigMap that holds certificates says: how many, and the state of the first to end. */
export function bundlesSection(inspection: Inspection, now: number, viewer: Viewer): OverviewCard | undefined {
  const rows = inspection.sources.flatMap((source): DetailFact[] => {
    const certificates = certificatesOf(source);
    if (certificates.length === 0) {
      return [];
    }

    const validities = certificates.map(({ certificate }) => ({ certificate, ...validityOf(certificate.notBefore, certificate.notAfter, now) }));
    const worst = worstState(validities.map(({ state }) => state));
    const first = validities.filter(({ state }) => state === worst).sort((left, right) => left.certificate.notAfter - right.certificate.notAfter)[0];
    const tip = first === undefined ? plural(certificates.length, 'certificate') : `${plural(certificates.length, 'certificate')}. ${nameTitle(first.certificate.subject)}: ${validityLine(first, first.certificate.notBefore, now)}`;
    return [stateFact(`bundle-${source.key}`, source.key, worst, tip)];
  });
  return card('certificates', 'Certificates', rows, { columns: 1, placement: 'main', priority: 15, action: { label: 'View certificates', onSelect: viewer.open }, layer: viewer.layer });
}

const CREDENTIAL_WORDS: Readonly<Record<Registry['credential'], string>> = { password: 'Password', token: 'Token', none: 'No credential' };

const PULL_PROBLEMS: Readonly<Record<NonNullable<PullSecret['problem']>, string>> = {
  empty: 'The key holds nothing.',
  'invalid-json': 'The key is not a JSON object.',
  'no-registries': 'The key names no registry.',
};

function registryRow(registry: Registry): OverviewListRow {
  const signedIn = registry.username === undefined ? undefined : `Signs in as ${registry.username}`;
  return {
    id: registry.server,
    title: { kind: 'text', text: registry.host, mono: true, ...(registry.server === registry.host ? {} : { tip: registry.server }) },
    ...(signedIn === undefined ? {} : { detail: signedIn }),
    meta: { kind: 'text', text: registry.problem === 'bad-auth' ? 'Invalid auth value' : CREDENTIAL_WORDS[registry.credential] },
  };
}

/** The registries a pull Secret has credentials for, and the user of each. Never a password, an auth value or a token: the answer holds none. */
export function registriesSection(pull: PullSecret): OverviewSection | undefined {
  if (pull.registries.length === 0) {
    return card('registries', 'Registries', [textFact('problem', 'Registries', pull.problem === undefined ? 'None' : PULL_PROBLEMS[pull.problem])], { placement: 'main', priority: 15 });
  }

  return listOf('registries', 'Registries', pull.registries.map(registryRow), { count: pull.registries.length + pull.omitted, placement: 'main', priority: 15 });
}

const TOKEN_PROBLEMS: Readonly<Record<NonNullable<TokenClaims['problem']>, string>> = { empty: 'The key holds nothing.', 'not-a-token': 'The key does not hold a token.' };

/** What a service account token says of itself: who it is for, who made it, and when it ends. The token is not in the answer, and its signature is not checked. */
export function tokenSection(token: TokenClaims, now: number): OverviewCard | undefined {
  if (token.problem !== undefined) {
    return card('token', 'Token', [textFact('problem', 'Token', TOKEN_PROBLEMS[token.problem])], { placement: 'main', priority: 15 });
  }

  const since = token.notBefore ?? token.issuedAt ?? Number.NEGATIVE_INFINITY;
  const validity = token.expiresAt === undefined ? undefined : validityOf(since, token.expiresAt, now);
  const ends = token.expiresAt === undefined || validity === undefined ? textFact('expires', 'Expires', 'Does not expire', { tip: 'The token states no end.' }) : stateFact('expires', 'Expires', validity.state, `${validityLine(validity, since, now)} (${instantWords(token.expiresAt)})`);
  return card(
    'token',
    'Token',
    [
      textFact('subject', 'Subject', token.subject, { mono: true }),
      textFact('audience', 'Audience', token.audience.join(', ')),
      textFact('issuer', 'Issuer', token.issuer, { mono: true }),
      textFact('algorithm', 'Signed with', token.algorithm),
      token.issuedAt === undefined ? undefined : textFact('issued', 'Issued', instantWords(token.issuedAt)),
      ends,
    ],
    { columns: 2, placement: 'main', priority: 15 },
  );
}
