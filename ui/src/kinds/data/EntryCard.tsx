import { Button, Chip, FileButton, IconButton, SensitiveValue, TextInput, tip, type IconName } from '@omniviewdev/kit';
import type { AccessRoute, ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

import { copyText } from '../../landing/clipboard';
import type { EnvValue } from '../../podspec/env';
import type { ReadSecret } from '../../podspec/reveal';
import { CoveredValue } from '../../podspec/tab/sections/CoveredValue';
import { useRevision } from '../../podspec/tab/useRevision';
import { bytesText } from '../fields';

import { base64Of, linesIn } from './bytes';
import { bytesOfContent, sizeOfContent, textOfContent, type Content } from './content';
import styles from './data.module.css';
import { detect, TYPE_LABELS, type Detection } from './detect';
import type { Problem, Standing, Working } from './draft';
import { isChanged } from './draft';
import { storedContent, type Entry } from './entries';
import { EntryEditor, type EditorTarget } from './EntryEditor';
import { ValueView } from './ValueView';

// One key of the object: its name, what it holds (the type found from the key and the value, the size, the lines), what can be done to it, and its value, read or edited. A card knows no kind: the page says whether the
// record holds the value (a ConfigMap's) or the value is covered until it is asked for (a Secret's), and the card draws the one it is given.

/** How a Secret's keys are read: the Secret as the page holds it, the call that reads one and the Secrets the cluster refused to read. */
export type SecretLink = {
  readonly route: AccessRoute;
  readonly reference: ResourceReference;
  readonly version: string;
  readonly read: ReadSecret;
  readonly refused: ReadonlySet<string>;
  readonly onRefused: (secret: string) => void;
};

export type Row = {
  /** The id of the key in the draft: its name in the cluster, or a number for a key that was added. */
  readonly id: string;
  /** The key as the cluster has it. Undefined for a key that was added. */
  readonly entry: Entry | undefined;
  readonly item: Working | undefined;
};

/** What a card asks of the page. Each takes the id of the key. */
export type Ops = {
  readonly edit: (row: Row) => void;
  readonly replace: (row: Row) => void;
  readonly done: (id: string) => void;
  readonly rename: (id: string, key: string) => void;
  readonly change: (id: string, value: Content, file?: string) => void;
  readonly language: (id: string, type: Detection['type']) => void;
  readonly remove: (row: Row) => void;
  readonly restore: (id: string) => void;
  readonly revert: (id: string) => void;
  readonly keepMine: (id: string) => void;
  readonly download: (row: Row) => void;
  readonly upload: (id: string, files: readonly File[]) => void;
};

/** What a key that holds certificates, a request or a key can be opened in: the sheet that says what it holds. The page says whether the key has one and what it is called. */
export type Inspect = {
  /** What the control says it opens (`View certificate`): the card is the key's, so it names no key. */
  readonly label: string;
  readonly open: () => void;
};

export type EntryCardProps = {
  readonly row: Row;
  readonly standing: Standing;
  readonly problems: readonly Problem[];
  readonly editing: boolean;
  /** A read for this key is out (to edit it, or to download it). */
  readonly busy: boolean;
  /** Why nothing can be changed: the object is immutable, the person may not update it, or a save is running. */
  readonly locked: string | undefined;
  /** A save is out: what is open for editing stays as it is, or a field that keeps no copy of its text would come back empty. */
  readonly saving: boolean;
  /** The record holds no value: it is covered until asked for. */
  readonly covered: boolean;
  readonly secret: SecretLink | undefined;
  readonly target: EditorTarget;
  readonly ops: Ops;
  /** Why a file cannot be saved from here, when it cannot. */
  readonly download: string | undefined;
  readonly inspect: Inspect | undefined;
};

/** What no Secret has been refused, and what to do about a refusal that has nowhere to go. */
const NONE: ReadonlySet<string> = new Set();
const ignore = (): void => undefined;

/** A value the record does not hold: covered, with the size, and a press of Reveal where the page knows the Secret by its incarnation. */
export function Covered({ entry, secret }: { readonly entry: Entry; readonly secret: SecretLink | undefined }) {
  const masked: Extract<EnvValue, { readonly kind: 'masked' }> = secret === undefined
    ? { kind: 'masked', size: entry.size }
    : { kind: 'masked', size: entry.size, reveal: { kind: 'secret', route: secret.route, reference: secret.reference, key: entry.key, version: secret.version } };
  return (
    <CoveredValue
      name={entry.key}
      value={masked}
      container="data"
      readSecret={secret?.read}
      overridden={false}
      refused={secret?.refused ?? NONE}
      onRefused={secret?.onRefused ?? ignore}
    />
  );
}

const STANDING_WORDS: Readonly<Record<Exclude<Standing, 'clean'>, string>> = {
  changed: 'Changed in the cluster',
  removed: 'Removed in the cluster',
  taken: 'Name is taken',
  replaced: 'Object replaced',
};

function iconOf(detection: Detection): IconName {
  switch (detection.type) {
    case 'pem':
      return detection.blocks.some((block) => block.private) ? 'key-round' : 'shield-check';
    case 'json':
      return 'file-json';
    case 'binary':
      return 'file-cog';
    case 'text':
    case undefined:
      return 'file-text';
    default:
      return 'file-code';
  }
}

/** What the type is made of, in the first words of its tip. */
const FROM: Readonly<Record<NonNullable<Detection['from']>, string>> = { name: 'From name', content: 'From content', both: 'Name and content' };

function useDetection(key: string, content: Content | undefined, chosen: Detection['type']): Detection {
  const detected = useMemo(() => detect(key, content), [key, content]);
  return chosen === undefined ? detected : { type: chosen, from: undefined, blocks: detected.blocks };
}

/** The value as the page holds it: the working copy of a key that is being changed, else what the record holds. A covered value is not here. */
function useContent({ entry, item }: Row): Content | undefined {
  const stored = entry?.stored;
  const held = useMemo(() => (stored === undefined ? undefined : storedContent(stored)), [stored]);
  return item?.value ?? held;
}

function Meta({ size, content, detection }: { readonly size: number; readonly content: Content | undefined; readonly detection: Detection }) {
  const text = content === undefined ? undefined : textOfContent(content);
  const lines = text === undefined || text === '' ? undefined : linesIn(text);
  return (
    <span className={styles.meta} data-ov-prose="data">
      {[bytesText(size), lines === undefined ? undefined : `${String(lines)} ${lines === 1 ? 'line' : 'lines'}`, detection.type === 'pem' && detection.blocks.length > 0 ? `${String(detection.blocks.length)} ${detection.blocks.length === 1 ? 'block' : 'blocks'}` : undefined]
        .filter((part): part is string => part !== undefined)
        .join(' · ')}
    </span>
  );
}

/** What is said of a key that was changed, in a few words and a glyph each. */
function Marks({ row, standing, detection }: { readonly row: Row; readonly standing: Standing; readonly detection: Detection }) {
  const { item } = row;
  return (
    <>
      {detection.blocks.some((block) => block.private) ? <Chip size="small" tone="warning" icon="key-round">Private key</Chip> : null}
      {item === undefined ? null : item.removed ? <Chip size="small" tone="error">Removed</Chip> : item.origin === undefined ? <Chip size="small" tone="info">New</Chip> : isChanged(item) ? <Chip size="small" tone="info">{item.key === item.origin ? 'Edited' : 'Renamed'}</Chip> : null}
      {standing === 'clean' ? null : <Chip size="small" tone="warning" icon="triangle-alert">{STANDING_WORDS[standing]}</Chip>}
      {item?.conflict === true && standing === 'clean' ? <Chip size="small" tone="warning" icon="triangle-alert">Changed in the cluster</Chip> : null}
    </>
  );
}

export function EntryCard({ row, standing, problems, editing, busy, locked, saving, covered, secret, target, ops, download, inspect }: EntryCardProps) {
  const { entry, item, id } = row;
  const content = useContent(row);
  const key = item?.key ?? entry?.key ?? '';
  const detection = useDetection(key, content, item?.language);
  const [copied, setCopied] = useState(false);
  // The check mark goes back to the copy glyph after a moment; the timer ends with the card.
  useEffect(() => {
    if (!copied) {
      return undefined;
    }

    const timer = setTimeout(() => { setCopied(false); }, 1500);
    return () => { clearTimeout(timer); };
  }, [copied]);
  const removed = item?.removed === true;
  const changed = item !== undefined && isChanged(item);
  const conflicted = standing !== 'clean' || item?.conflict === true;
  const state = removed ? 'removed' : conflicted ? 'conflict' : item === undefined || !changed ? undefined : item.origin === undefined ? 'new' : 'edited';
  const size = content === undefined ? (entry?.size ?? 0) : sizeOfContent(content);
  const editable = (locked === undefined || saving) && !removed;
  // A refused key is not said again in words: its mark and its two answers say it.
  const reasons = problems.filter((problem) => problem.id === id && problem.kind !== 'conflict');
  // Keep mine answers a refusal, which names the version it holds for. Before one, the person can only take the cluster's.
  const answers = item === undefined || !conflicted ? null : (
    <div className={styles.row}>
      {item.conflict ? <Button size="compact" variant="secondary" disabledReason={locked} onClick={() => { ops.keepMine(id); }}>Keep mine</Button> : null}
      <Button size="compact" variant="ghost" disabledReason={locked} onClick={() => { ops.revert(id); }}>Use cluster&apos;s</Button>
    </div>
  );
  // What stays covered until it is asked for, though the page holds it: a Secret's value that was read to be edited, and a private key wherever it is. The key that covers it again carries how often it changed and never the value.
  const guarded = content !== undefined && (covered || detection.blocks.some((block) => block.private));
  const guardedText = guarded ? (textOfContent(content) ?? base64Of(bytesOfContent(content))) : undefined;
  const revision = useRevision(guardedText);

  const copy = () => {
    if (content === undefined) {
      return;
    }

    const text = textOfContent(content);
    void copyText(text ?? base64Of(bytesOfContent(content))).then((ok) => {
      setCopied(ok);
    });
  };

  return (
    <li className={styles.card} data-state={state} aria-label={key === '' ? 'New key' : key}>
      <div className={styles.head}>
        <div className={styles.identity}>
          {editing && item !== undefined && !removed ? (
            <div className={styles.nameField}>
              <TextInput
                label={`Name of ${key === '' ? 'the new key' : key}`}
                value={item.key}
                mono
                width="fill"
                placeholder="Name"
                maxLength={253}
                invalid={reasons.length > 0 && reasons.some((reason) => reason.kind === 'empty' || reason.kind === 'invalid' || reason.kind === 'duplicate')}
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- a row that was just added takes the focus, to be named
                autoFocus={item.origin === undefined && item.key === ''}
                disabledReason={locked}
                onValueChange={(next) => { ops.rename(id, next); }}
              />
            </div>
          ) : (
            <h3 className={styles.name} data-ov-prose="data" {...tip(key)}>{key}</h3>
          )}
          {detection.type === undefined ? null : <Chip size="small" tone="muted" icon={iconOf(detection)} tip={detection.from === undefined ? 'Chosen' : FROM[detection.from]}>{TYPE_LABELS[detection.type]}</Chip>}
          <Marks row={row} standing={standing} detection={detection} />
          <Meta size={size} content={content} detection={detection} />
        </div>
        <div className={styles.actions}>
          {removed ? (
            <IconButton icon="rotate-ccw" size="row" variant="ghost" label={`Undo removing ${key}`} disabledReason={locked} onClick={() => { ops.restore(id); }} />
          ) : (
            <>
              {inspect === undefined ? null : <Button icon="shield-check" size="row" variant="ghost" onClick={inspect.open}>{inspect.label}</Button>}
              {content === undefined ? null : <IconButton icon={copied ? 'check' : 'copy'} size="row" variant="ghost" label={`Copy ${key}`} onClick={copy} />}
              {entry === undefined && item?.value === undefined ? null : (
                <IconButton icon="download" size="row" variant="ghost" label={`Download ${key}`} busy={busy} disabledReason={download} onClick={() => { ops.download(row); }} />
              )}
              {editing ? (
                <IconButton icon="check" size="row" variant="ghost" label={`Done with ${key}`} onClick={() => { ops.done(id); }} />
              ) : (
                <>
                  <IconButton icon="pencil" size="row" variant="ghost" label={`Edit ${key}`} busy={busy} disabledReason={locked} onClick={() => { ops.edit(row); }} />
                  {covered && entry !== undefined ? (
                    <IconButton icon="replace" size="row" variant="ghost" label={`Replace ${key} without reading it`} disabledReason={locked} onClick={() => { ops.replace(row); }} />
                  ) : null}
                </>
              )}
              {changed ? <IconButton icon="rotate-ccw" size="row" variant="ghost" label={`Revert ${key}`} disabledReason={locked} onClick={() => { ops.revert(id); }} /> : null}
              {item?.origin === undefined && item !== undefined ? null : <IconButton icon="circle-minus" size="row" variant="ghost" tone="danger" label={`Remove ${key}`} disabledReason={locked} onClick={() => { ops.remove(row); }} />}
            </>
          )}
        </div>
      </div>
      {removed ? (item.conflict ? <div className={styles.body}>{answers}</div> : null) : (
        <div className={styles.body}>
          {reasons.map((reason) => (
            <span key={reason.kind} className={styles.problem} role="alert">{reason.message}</span>
          ))}
          {answers}
          {editing && item !== undefined && editable ? (
            <EntryEditor
              item={item}
              covered={covered}
              type={detection.type}
              target={target}
              onChange={(value, file) => { ops.change(id, value, file); }}
              onLanguage={(type) => { ops.language(id, type); }}
              onCancel={() => { ops.revert(id); }}
              upload={
                <FileButton icon="arrow-up-from-line" onFiles={(files) => { ops.upload(id, files); }}>Replace with file</FileButton>
              }
            />
          ) : covered && content === undefined && entry !== undefined ? (
            <Covered entry={entry} secret={secret} />
          ) : content !== undefined ? (
            guarded ? (
              <SensitiveValue
                label={key}
                size={size}
                reveal={() => Promise.resolve(guardedText ?? '')}
                encoding={textOfContent(content) === undefined ? 'base64' : 'text'}
                resetKey={JSON.stringify(['local', id, revision])}
                mono
                data-ov-prose="data"
              />
            ) : (
              <ValueView content={content} type={detection.type} />
            )
          ) : null}
        </div>
      )}
    </li>
  );
}
