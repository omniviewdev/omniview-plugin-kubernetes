import { Button, Chip, DiffEditor, ErrorBody, Sheet, type ChipTone } from '@omniviewdev/kit';
import { useId, useState } from 'react';

import { bytesText } from '../fields';

import { textOfContent } from './content';
import styles from './data.module.css';
import { detect } from './detect';
import type { ReviewItem, ReviewKind } from './review';

// What the draft would change, for the person who asks: one line for each key that changed, what was done to it, and the comparison of its text when the page holds both sides. A Secret's values stay covered here
// too: its comparison is opened for a key by a press, and put away by another.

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

export function ReviewSheet({ noun, items, covered, onClose }: ReviewSheetProps) {
  return (
    <Sheet title="Changes" meta={`${noun} · ${String(items.length)} ${items.length === 1 ? 'key' : 'keys'}`} icon="git-compare" size="wide" onClose={onClose}>
      {typeof DiffEditor !== 'function' ? <ErrorBody title="Comparison unavailable" message="This version of Omniview has no comparison." /> : null}
      <ol className={styles.review} aria-label="Changes">
        {items.map((item) => <Item key={item.id} item={item} covered={covered} />)}
      </ol>
    </Sheet>
  );
}
