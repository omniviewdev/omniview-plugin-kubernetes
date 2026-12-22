import { ErrorBody, FormActions, Notice, Select, Sheet, TabPanel, Tabs, Text, type FormAction, type IconName } from '@omniviewdev/kit';
import { useId, useState } from 'react';

import { textContent } from '../kinds/data/content';
import { saveContent, savingFiles } from '../kinds/data/files';
import { copyText } from '../landing/clipboard';
import { useNow } from '../overview/useNow';

import styles from './certs.module.css';
import { BLOCK_KIND_WORDS, blockTitle, chainEntries, chainPem, isViewable, PROBLEM_WORDS } from './describe';
import { fieldsOf } from './fields';
import { FieldTree } from './FieldTree';
import { GeneralTab } from './GeneralTab';
import type { Block, Certificate, Source } from './model';
import type { InspectionRead } from './useInspectionRead';
import { nextChange, validityOf, type ValidityState } from './validity';
import { ValidityStatus } from './ValidityStatus';

// The certificate viewer, as the certificate viewers of a browser lay one out: the certificates of a value as a chain to choose from, and for the one chosen a General tab (who it was issued to and by, when it is valid, its fingerprints) and a Details tab
// (every field it has, with every extension and every OID the backend could not name, and a button that copies each value). A certificate can be exported as PEM, one or the whole chain. It shows PUBLIC material only: the backend never sends a private
// key (it says what kind one is and which certificate it belongs to), so there is nothing here to hide and no confirmation to ask.
//
// The sheet follows the object: `read` is the hook's (`useInspectionRead`), which the host runs again when the object changes, so a certificate that is rotated in the cluster is the certificate the open sheet shows. What the person chose (a key, a block, a tab) stays
// chosen while the answer changes, and falls back to the first one the new answer has when it is gone.

type TabId = 'general' | 'details';

const TAB_ITEMS = [
  { id: 'general', label: 'General' },
  { id: 'details', label: 'Details' },
] as const;

const KIND_ICONS: Readonly<Record<Block['kind'], IconName>> = {
  certificate: 'shield-check',
  request: 'file-text',
  publicKey: 'key-round',
  privateKey: 'lock',
  other: 'file-code',
  invalid: 'triangle-alert',
};

const FAILURE_WORDS = {
  refused: { title: 'The cluster refused the read', message: 'Your credentials may not read this object.' },
  changed: { title: 'The object changed', message: 'It is not the one that was shown. Close this and open it again.' },
  failed: { title: 'Certificates unavailable', message: 'They could not be read.' },
} as const;

export type CertificateSheetProps = {
  /** What the backend says of the object's keys: the sheet draws its states, and follows its answers. */
  readonly read: InspectionRead;
  readonly retry: () => void;
  /** The key to open: what the person pressed on. The first key that holds something to read when it is absent or gone. */
  readonly sourceKey?: string | undefined;
  /** The object's name, in the sheet's meta line. */
  readonly object: string;
  readonly onClose: () => void;
};

type Choice = { readonly key: string | undefined; readonly index: number | undefined; readonly tab: TabId };

/** The sources that hold something a person can open: a block, or the words of why a key's blocks could not be read. */
const openable = (sources: readonly Source[]): readonly Source[] => sources.filter(({ bundle }) => bundle.blocks.length > 0 || bundle.skipped > 0);

function certificatesOf(source: Source | undefined): readonly Certificate[] {
  return source?.bundle.blocks.flatMap((block) => (block.kind === 'certificate' ? [block.certificate] : [])) ?? [];
}

/** The state of a certificate against the clock the sheet keeps. */
function stateOf(certificate: Certificate, now: number): ValidityState {
  return validityOf(certificate.notBefore, certificate.notAfter, now).state;
}

function Body({ sources, omitted, sourceKey, object, onClose }: { readonly sources: readonly Source[]; readonly omitted: number; readonly sourceKey: string | undefined; readonly object: string; readonly onClose: () => void }) {
  const [choice, setChoice] = useState<Choice>({ key: sourceKey, index: undefined, tab: 'general' });
  const [said, setSaid] = useState<string>();
  const strip = useId();
  const choices = openable(sources);
  const source = choices.find(({ key }) => key === choice.key) ?? choices[0];
  const entries = source === undefined ? [] : chainEntries(source.bundle);
  const selected = entries.find(({ block }) => block.index === choice.index) ?? entries[0];
  const block = selected?.block;
  const certificates = certificatesOf(source);
  const now = useNow((at) => nextChange(certificates, at));
  const saving = savingFiles();
  const base = (source?.key ?? 'certificate').replace(/[^\w.-]+/gu, '_');
  const exportName = `${base}${block !== undefined && (source?.bundle.blocks.length ?? 0) > 1 ? `-${String(block.index + 1)}` : ''}.pem`;
  const pemOfBlock = block !== undefined && isViewable(block) ? block.pem : undefined;
  const chain = source === undefined ? '' : chainPem(source.bundle);
  const chained = source !== undefined && source.bundle.blocks.filter((entry) => entry.kind === 'certificate').length > 1;

  const copy = (what: string, text: string): void => {
    void copyText(text).then((ok) => { setSaid(ok ? `Copied ${what}` : 'Could not copy'); });
  };
  const noPem = block === undefined ? 'Nothing is selected' : block.kind === 'privateKey' ? 'A private key is never exported' : 'This block has no certificate to export';
  const secondary: FormAction[] = [
    { label: 'Copy PEM', icon: 'copy', onSelect: () => { if (pemOfBlock !== undefined) copy('PEM', pemOfBlock); }, ...(pemOfBlock === undefined ? { disabledReason: noPem } : {}) },
    ...(chained ? [{ label: 'Export chain', icon: 'download' as const, onSelect: () => { saveContent(`${base}-chain.pem`, textContent(chain)); }, ...(saving.ok ? {} : { disabledReason: saving.reason }) }] : []),
  ];
  const primary: FormAction = {
    label: 'Export PEM',
    icon: 'download',
    onSelect: () => { if (pemOfBlock !== undefined) saveContent(exportName, textContent(pemOfBlock)); },
    ...(pemOfBlock === undefined ? { disabledReason: noPem } : saving.ok ? {} : { disabledReason: saving.reason }),
  };

  return (
    <Sheet
      title={block === undefined ? 'Certificates' : BLOCK_KIND_WORDS[block.kind]}
      icon={block === undefined ? 'shield-check' : KIND_ICONS[block.kind]}
      meta={source === undefined ? object : `${source.key} in ${object}`}
      size="wide"
      onClose={onClose}
      footer={<FormActions primary={primary} secondary={secondary} lead={said === undefined ? undefined : <span role="status">{said}</span>} />}
    >
      <div className={styles.viewer}>
        {choices.length > 1 ? (
          <Select
            label="Key"
            width="fill"
            mono
            value={source?.key ?? ''}
            options={choices.map(({ key }) => ({ value: key, label: key }))}
            onValueChange={(key) => { setChoice({ key, index: undefined, tab: choice.tab }); setSaid(undefined); }}
          />
        ) : null}
        {omitted > 0 ? <Notice tone="info">{`${String(omitted)} more ${omitted === 1 ? 'key was' : 'keys were'} not read: an object is read up to a limit.`}</Notice> : null}
        {source === undefined || block === undefined ? (
          <SourceNote source={source} />
        ) : (
          <div className={styles.layout}>
            <nav className={styles.chain} aria-label={`Certificates in ${source.key}`}>
              {/* The order is a fact about a value that is served to a TLS client; a CA bundle is in no such order, so it is said, not warned of. */}
              {source.bundle.chain?.problems.map((problem) => <Notice key={problem.code} tone={problem.code === 'outOfOrder' ? 'info' : 'warning'}>{PROBLEM_WORDS[problem.code]}</Notice>)}
              {source.bundle.skipped > 0 ? <Notice tone="warning">{`${String(source.bundle.skipped)} ${source.bundle.skipped === 1 ? 'block' : 'blocks'} could not be read.`}</Notice> : null}
              {source.bundle.truncated > 0 ? <Notice tone="info">{`${String(source.bundle.truncated)} more ${source.bundle.truncated === 1 ? 'block is' : 'blocks are'} not shown.`}</Notice> : null}
              <ul className={styles.entries}>
                {entries.map(({ block: entry, depth }) => {
                  const current = entry.index === block.index;
                  const certificate = entry.kind === 'certificate' ? entry.certificate : undefined;
                  const state = certificate === undefined ? undefined : stateOf(certificate, now);
                  return (
                    <li key={entry.index}>
                      <button type="button" className={styles.entry} aria-current={current ? 'true' : undefined} data-depth={depth === undefined ? undefined : String(Math.min(depth, 4))} onClick={() => { setChoice({ key: source.key, index: entry.index, tab: choice.tab }); setSaid(undefined); }}>
                        <span className={styles.entryTitle} data-ov-prose="data">{blockTitle(entry)}</span>
                        <span className={styles.entryMeta}>
                          {BLOCK_KIND_WORDS[entry.kind]}
                          {depth === undefined ? '' : depth === 0 && (source.bundle.chain?.path.length ?? 0) > 1 ? ' \u00b7 leaf' : ''}
                        </span>
                        {state === undefined ? null : <ValidityStatus state={state} />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
            <div className={styles.pane}>
              <Tabs
                label="Certificate sections"
                id={strip}
                tabs={TAB_ITEMS}
                selected={choice.tab}
                onSelect={(tab) => { setChoice({ ...choice, tab: tab === 'details' ? 'details' : 'general' }); }}
              />
              <TabPanel id={strip} selected={choice.tab}>
                {choice.tab === 'general' ? (
                  <GeneralTab block={block} bundle={source.bundle} sources={sources} sourceKey={source.key} now={now} />
                ) : (
                  <FieldTree fields={fieldsOf(block)} label={`Details of ${blockTitle(block)}`} />
                )}
              </TabPanel>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** A key whose blocks could not be read, or that holds none: what is said of it instead of a certificate. */
function SourceNote({ source }: { readonly source: Source | undefined }) {
  if (source === undefined) {
    return <Notice tone="info">This object holds no certificate, request or key that can be read.</Notice>;
  }

  return <Notice tone="warning">{source.bundle.skipped > 0 ? `${String(source.bundle.skipped)} ${source.bundle.skipped === 1 ? 'block' : 'blocks'} of ${source.key} could not be read.` : `${source.key} holds nothing that can be read as a certificate.`}</Notice>;
}

export function CertificateSheet({ read, retry, sourceKey, object, onClose }: CertificateSheetProps) {
  if (read.kind === 'ready') {
    return <Body sources={read.value.sources} omitted={read.value.omittedKeys} sourceKey={sourceKey} object={object} onClose={onClose} />;
  }

  return (
    <Sheet title="Certificates" icon="shield-check" meta={object} size="wide" onClose={onClose}>
      <div className={styles.viewer}>
        {read.kind === 'failed' ? (
          <ErrorBody title={FAILURE_WORDS[read.why].title} message={FAILURE_WORDS[read.why].message} {...(read.why === 'changed' ? {} : { onRetry: retry })} />
        ) : (
          <Text tone="muted"><span role="status">Reading what the keys hold</span></Text>
        )}
      </div>
    </Sheet>
  );
}

