import { Button, Text } from '@omniviewdev/kit';
import { useId, useState, type ReactNode } from 'react';

import styles from './certs.module.css';
import { Copyable } from './Copyable';
import { NAME_TYPE_WORDS } from './fields';
import { alternativeNames, generalOf, type GeneralSection } from './general';
import type { Block, Bundle, Extension, Source } from './model';
import { validityLine, validityOf } from './validity';
import { ValidityStatus } from './ValidityStatus';

// The General tab: who the block was issued to and by, its validity against the clock the viewer keeps, its fingerprints and its key, in sections of name and value rows that each has a button that copies the value; and the names the certificate is valid for.

/** How many alternative names are drawn before `Show all`: a certificate can name hundreds. */
const NAMES_SHOWN = 10;

function Names({ extension }: { readonly extension: Extension }) {
  const [all, setAll] = useState(false);
  const names = extension.names ?? [];
  const shown = all ? names : names.slice(0, NAMES_SHOWN);
  const omitted = extension.omitted ?? 0;
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={styles.section}>
      <Text as="h3" variant="title"><span id={heading}>{`Alternative names ${String(names.length + omitted)}`}</span></Text>
      <ul className={styles.names}>
        {shown.map((name, position) => (
          <li key={`${String(position)}:${name.type}:${name.value}`} className={styles.name}>
            <span className={styles.nameType}>{name.type === 'other' && name.label !== undefined && name.label !== '' ? name.label : NAME_TYPE_WORDS[name.type]}</span>
            <Copyable text={name.value} label={name.value} mono />
          </li>
        ))}
      </ul>
      {names.length > NAMES_SHOWN ? (
        <Button size="compact" variant="ghost" aria-expanded={all} onClick={() => { setAll(!all); }}>
          {all ? 'Show fewer' : `Show all ${String(names.length)}`}
        </Button>
      ) : null}
      {omitted > 0 ? <Text tone="muted" variant="caption">{`${String(omitted)} more names were not read.`}</Text> : null}
    </section>
  );
}

/** A name and its value: what the section draws for a row of text and for the validity's state. */
type Row = { readonly id: string; readonly label: string; readonly value: ReactNode };

/**
 * The rows of a section are a list of the page's own, not the kit's key-value list: the viewer opens from a card of the Overview, which is a key-value list of its own, and the kit styles every list inside one by the outer list's column count.
 */
function Section({ section, status }: { readonly section: GeneralSection; readonly status: Row | undefined }) {
  const heading = useId();
  const rows: readonly Row[] = [
    ...section.rows.map((row): Row => ({ id: row.id, label: row.label, value: <Copyable text={row.value} label={row.label} mono={row.mono === true} /> })),
    ...(status === undefined ? [] : [status]),
  ];
  return (
    <section aria-labelledby={heading} className={styles.section}>
      <Text as="h3" variant="title"><span id={heading}>{section.title}</span></Text>
      <dl className={styles.rows}>
        {rows.map((row) => (
          <div key={row.id} className={styles.row}>
            <dt className={styles.rowLabel}>{row.label}</dt>
            <dd className={styles.rowValue}>{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function GeneralTab({ block, bundle, sources, sourceKey, now }: { readonly block: Block; readonly bundle: Bundle; readonly sources: readonly Source[]; readonly sourceKey: string; readonly now: number }) {
  const sections = generalOf(block, { key: sourceKey, bundle, sources });
  const certificate = block.kind === 'certificate' ? block.certificate : undefined;
  const validity = certificate === undefined ? undefined : validityOf(certificate.notBefore, certificate.notAfter, now);
  const names = certificate === undefined ? undefined : alternativeNames(certificate.extensions);
  const status: Row | undefined =
    certificate === undefined || validity === undefined
      ? undefined
      : {
          id: 'status',
          label: 'Status',
          value: (
            <span className={styles.status}>
              <ValidityStatus state={validity.state} />
              <span data-ov-prose="data">{validityLine(validity, certificate.notBefore, now)}</span>
            </span>
          ),
        };
  return (
    <div className={styles.general}>
      {sections.map((section) => (
        <Section key={section.id} section={section} status={section.id === 'validity' ? status : undefined} />
      ))}
      {names === undefined ? null : <Names extension={names} />}
    </div>
  );
}
