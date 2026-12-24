import { Button, Chip, DiffEditor, ErrorBody, FormActions, Notice, Sheet, type ChipTone } from '@omniviewdev/kit';
import { useId, useState } from 'react';

import { bytesText } from '../fields';

import { textOfContent } from './content';
import styles from './data.module.css';
import { detect } from './detect';
import type { Problem } from './draft';
import type { ReviewItem, ReviewKind } from './review';

// The review of what is about to be written: one line for each key that changed, what was done to it, and the comparison of its text when the page holds both sides. A Secret's values stay covered here too: its comparison is
// opened for a key by a press, and put away by another. The save is the one filled command of the sheet; what stops it is said where the person reads the sheet, and the commands beside it say why they cannot run.

const KIND: Readonly<Record<ReviewKind, { readonly label: string; readonly tone: ChipTone }>> = {
  added: { label: 'Added', tone: 'success' },
  changed: { label: 'Changed', tone: 'info' },
  removed: { label: 'Removed', tone: 'error' },
  renamed: { label: 'Renamed', tone: 'info' },
};

export type ReviewSheetProps = {
  readonly noun: string;
  readonly items: readonly ReviewItem[];
  /** What stops the save: shown at the head of the sheet, and the save does not run. */
  readonly problems: readonly Problem[];
  /** The values are covered until a press: a Secret's. */
  readonly covered: boolean;
  /** What the person should know before this save. */
  readonly warning: string | undefined;
  /** The save is out: the sheet cannot be left and the save does not start twice. */
  readonly saving: boolean;
  /** Why the last save did not happen, in the words of its class. */
  readonly error: string | undefined;
  readonly onSave: () => void;
  readonly onClose: () => void;
};

function Item({ item, covered }: { readonly item: ReviewItem; readonly covered: boolean }) {
  const [shown, setShown] = useState(!covered);
  const id = useId();
  // Both sides are text the page holds: a key that was added is compared with nothing, and a value that was replaced without being read is compared with none.
  const before = item.kind === 'added' ? '' : item.before === undefined ? undefined : textOfContent(item.before);
  const after = item.after === undefined ? undefined : textOfContent(item.after);
  const comparable = item.kind !== 'removed' && before !== undefined && after !== undefined;
  const type = detect(item.key, item.after ?? item.before).type;
  return (
    <li className={styles.reviewItem}>
      <div className={styles.row}>
        <Chip size="small" tone={KIND[item.kind].tone}>{KIND[item.kind].label}</Chip>
        <span className={styles.name} data-ov-prose="data">{item.from === undefined ? item.key : `${item.from} → ${item.key}`}</span>
        <span className={styles.meta} data-ov-prose="data">
          {item.was !== undefined && item.now !== undefined ? `${bytesText(item.was)} → ${bytesText(item.now)}` : bytesText(item.now ?? item.was ?? 0)}
        </span>
        {item.lines === undefined ? null : (
          <span className={styles.meta} data-ov-prose="data">
            <span className={styles.add}>{`+${String(item.lines.added)}`}</span>
            {' '}
            <span className={styles.remove}>{`\u2212${String(item.lines.removed)}`}</span>
          </span>
        )}
        {comparable && covered ? (
          <Button size="compact" variant="ghost" aria-expanded={shown} aria-controls={id} onClick={() => { setShown(!shown); }}>
            {shown ? 'Hide values' : 'Show values'}
          </Button>
        ) : null}
      </div>
      {comparable && shown && typeof DiffEditor === 'function' ? (
        <div id={id} className={styles.reviewDiff}>
          <DiffEditor
            uri={`file:///omniview/data/review/${encodeURIComponent(item.id)}`}
            language={type === 'yaml' || type === 'json' ? type : 'text'}
            original={before}
            modified={after}
            layout="inline"
            accessibleLabel={`Changes to ${item.key}`}
          />
        </div>
      ) : null}
    </li>
  );
}

export function ReviewSheet({ noun, items, problems, covered, warning, saving, error, onSave, onClose }: ReviewSheetProps) {
  const stopped = problems[0]?.message;
  return (
    <Sheet
      title="Review changes"
      meta={`${noun} · ${String(items.length)} ${items.length === 1 ? 'key' : 'keys'}`}
      icon="git-compare"
      size="wide"
      onClose={onClose}
      closeDisabledReason={saving ? 'Saving' : undefined}
      footer={
        <FormActions
          lead={error === undefined ? undefined : <span className={styles.problem} role="alert" data-ov-prose="data">{error}</span>}
          cancel={{ label: 'Back', onSelect: onClose }}
          primary={{ label: 'Save', icon: 'check', busy: saving, disabledReason: stopped, onSelect: onSave }}
        />
      }
    >
      {warning === undefined ? null : <Notice tone="warning">{warning}</Notice>}
      {typeof DiffEditor !== 'function' ? <ErrorBody title="Comparison unavailable" message="This version of Omniview has no comparison." /> : null}
      {problems.length === 0 ? null : (
        <ul className={styles.review} aria-label="Problems">
          {problems.map((problem) => (
            <li key={`${problem.id ?? ''}:${problem.kind}`} className={styles.problem} role="alert">{problem.message}</li>
          ))}
        </ul>
      )}
      <ol className={styles.review} aria-label="Changes">
        {items.map((item) => <Item key={item.id} item={item} covered={covered} />)}
      </ol>
    </Sheet>
  );
}
