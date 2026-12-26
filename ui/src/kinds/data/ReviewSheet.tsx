import { Button, Chip, DiffEditor, ErrorBody, Sheet, type ChipTone } from '@omniviewdev/kit';
import { useId, useState } from 'react';

import { bytesText } from '../fields';

import { textOfContent } from './content';
import styles from './data.module.css';
import { detect } from './detect';
import { Covered, type SecretLink } from './EntryCard';
import type { ReviewItem, ReviewKind } from './review';

// What the draft would change, for the person who asks: one line for each key that changed, what was done to it, and the comparison of its text when the page holds both sides. A Secret's values stay covered here
// too: its comparison is opened for a key by a press, and put away by another. Where the cluster has changed a Secret's key, there is nothing to compare with: the line says so and offers what it holds now.

const KIND: Readonly<Record<ReviewKind, { readonly label: string; readonly tone: ChipTone }>> = {
  added: { label: 'Added', tone: 'success' },
  changed: { label: 'Changed', tone: 'info' },
  removed: { label: 'Removed', tone: 'error' },
  renamed: { label: 'Renamed', tone: 'info' },
};

export type ReviewSheetProps = {
  readonly noun: string;
  readonly items: readonly ReviewItem[];
  /** The values are covered until a press: a Secret's. */
  readonly covered: boolean;
  readonly secret: SecretLink | undefined;
  readonly onClose: () => void;
};

function Item({ item, covered, secret }: { readonly item: ReviewItem; readonly covered: boolean; readonly secret: SecretLink | undefined }) {
  const [shown, setShown] = useState(!covered);
  const id = useId();
  // Both sides are text the page holds: a key that was added is compared with nothing, and a value that was replaced without being read is compared with none. A removal is compared when the cluster changed the key under it.
  const before = item.before !== undefined ? textOfContent(item.before) : item.kind === 'added' && item.moved === undefined ? '' : undefined;
  const after = item.kind === 'removed' ? (item.moved === 'changed' ? '' : undefined) : item.after === undefined ? undefined : textOfContent(item.after);
  const comparable = before !== undefined && after !== undefined;
  const type = detect(item.key, item.after ?? item.before).type;
  return (
    <li className={styles.reviewItem}>
      <div className={styles.row}>
        <Chip size="small" tone={KIND[item.kind].tone}>{KIND[item.kind].label}</Chip>
        {item.moved === undefined ? null : <Chip size="small" tone="warning" icon="triangle-alert">{item.moved === 'changed' ? 'Changed in the cluster' : 'Removed in the cluster'}</Chip>}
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
      {covered && item.theirs !== undefined ? <Covered entry={item.theirs} secret={secret} /> : null}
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

export function ReviewSheet({ noun, items, covered, secret, onClose }: ReviewSheetProps) {
  return (
    <Sheet title="Changes" meta={`${noun} · ${String(items.length)} ${items.length === 1 ? 'key' : 'keys'}`} icon="git-compare" size="wide" onClose={onClose}>
      {typeof DiffEditor !== 'function' ? <ErrorBody title="Comparison unavailable" message="This version of Omniview has no comparison." /> : null}
      <ol className={styles.review} aria-label="Changes">
        {items.map((item) => <Item key={item.id} item={item} covered={covered} secret={secret} />)}
      </ol>
    </Sheet>
  );
}
