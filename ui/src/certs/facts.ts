import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

// What the record of a TLS Secret says of its certificate without the page asking the backend to read the Secret: the facts the plugin derives while it builds the record (`pkg/plugin/resource/facts/certificate.go`), from the one parser the viewer
// uses. The record's body holds no value of a Secret, so these facts are how the page knows a certificate. They are the summary: who the leaf was issued to and by, when it is valid, how many certificates the key holds, and whether the private key
// belongs to the leaf. Everything else a certificate says is the viewer's, and the viewer asks for it only while a person has it open (`InspectedSheet`).

/** The names of the facts, as the reader's projection names them: a record is told the facts that its reader's projection names, and no others. */
export const CERTIFICATE_FACTS = ['certSubject', 'certIssuer', 'certNotBefore', 'certNotAfter', 'certChainLength', 'certKeyMatch'] as const;

export type CertificateFacts = {
  /** Who the leaf certificate was issued to and by: a common name, else an organization, else the whole name. */
  readonly subject: string;
  readonly issuer: string;
  /** Instants, as milliseconds since the epoch: what they mean now is for the page's clock (`validity.ts`). */
  readonly notBefore: number;
  readonly notAfter: number;
  /** How many certificates make up the chain from the leaf, by the names each gives its issuer. Absent when the plugin did not say it: the chain is not clear. */
  readonly chainLength: number | undefined;
  /** Whether `tls.key` belongs to the leaf. Absent when the plugin could not say, and it does not say why: there is no key, a passphrase protects it, or it cannot be read. */
  readonly keyMatch: boolean | undefined;
};

/**
 * The certificate a record's facts describe, and nothing for a record that carries none: a Secret that holds no certificate that could be summarized (none that could be read, one over a bound, or no one certificate that is clearly the leaf), a reader
 * that did not name the facts, or a host that told none. A fact of another shape than the plugin gives it is no fact, so that nothing a person sees rests on a value that cannot be what it was meant to be.
 */
export function certificateFactsOf(facts: HostRecord['facts']): CertificateFacts | undefined {
  const subject = facts?.certSubject;
  const issuer = facts?.certIssuer;
  const notBefore = facts?.certNotBefore;
  const notAfter = facts?.certNotAfter;
  const chainLength = facts?.certChainLength;
  const keyMatch = facts?.certKeyMatch;
  if (typeof subject !== 'string' || typeof issuer !== 'string' || typeof notBefore !== 'number' || typeof notAfter !== 'number') {
    return undefined;
  }

  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) {
    return undefined;
  }

  // A chain that is said must be a whole number of certificates; one that is not said is one the plugin found unclear.
  if (chainLength !== undefined && (typeof chainLength !== 'number' || !Number.isInteger(chainLength) || chainLength < 1)) {
    return undefined;
  }

  return { subject, issuer, notBefore, notAfter, chainLength, keyMatch: typeof keyMatch === 'boolean' ? keyMatch : undefined };
}
