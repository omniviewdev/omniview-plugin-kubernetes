import { Button, MissingValue } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { bytesText } from '../fields';

import { dumpOf, linesIn } from './bytes';
import { bytesOfContent, sizeOfContent, textOfContent, type Content } from './content';
import styles from './data.module.css';
import type { ContentType } from './detect';
import { highlight } from './tokens';

// How a value is drawn when it is read: text in the colours of its type, bytes as the rows of a dump, and nothing for a value with nothing in it. A long value is cut to its first lines and says how many more it has; the whole is
// one press away. What is drawn is data, a person's own text, and not the words of the page.

/** How many lines of a value, and how many characters of it, are drawn before the rest is asked for. */
const PREVIEW_LINES = 24;
const PREVIEW_CHARS = 8000;

/** The dump of the first bytes of a value. */
function Dump({ bytes }: { readonly bytes: Uint8Array }) {
  const [all, setAll] = useState(false);
  const { rows, omitted } = useMemo(() => dumpOf(bytes, all ? bytes.length : 256), [bytes, all]);
  return (
    <div className={styles.value} data-ov-prose="data">
      <pre className={styles.dump} aria-label={`Hex of ${bytesText(bytes.length)}`}>
        {rows.map((row) => (
          <span key={row.offset} className={styles.dumpRow}>
            <span className={styles.offset}>{row.offset}</span>
            <span className={styles.hex}>{row.hex}</span>
            <span className={styles.ascii}>{row.ascii}</span>
            {'\n'}
          </span>
        ))}
      </pre>
      {omitted > 0 ? (
        <Button size="compact" variant="ghost" onClick={() => { setAll(true); }}>
          {`Show ${bytesText(omitted)} more`}
        </Button>
      ) : null}
    </div>
  );
}

/** The text of a value in the colours of its type: the lines it has, as far as the preview goes. */
function Code({ text, type }: { readonly text: string; readonly type: ContentType | undefined }) {
  const [all, setAll] = useState(false);
  const shown = useMemo(() => {
    if (all || (text.length <= PREVIEW_CHARS && linesIn(text) <= PREVIEW_LINES)) {
      return { text, cut: false };
    }

    const lines = text.slice(0, PREVIEW_CHARS).split('\n').slice(0, PREVIEW_LINES);
    return { text: lines.join('\n'), cut: true };
  }, [text, all]);
  // The break that ends the last line is not a line of its own, as it is not in an editor.
  const lines = useMemo(() => {
    const all = highlight(type, shown.text);
    return all.length > 1 && shown.text.endsWith('\n') ? all.slice(0, -1) : all;
  }, [type, shown.text]);
  const total = linesIn(text);
  return (
    <div className={styles.value} data-ov-prose="data">
      <pre className={styles.code}>
        {lines.map((segments, at) => (
          // A line has no identity but its place: the text is what a person wrote, and the same line can come twice.
          // eslint-disable-next-line @eslint-react/no-array-index-key
          <span key={at} className={styles.line}>
            {segments.map((segment, index) => (
              // eslint-disable-next-line @eslint-react/no-array-index-key
              <span key={index} className={segment.token === undefined ? undefined : styles[segment.token]}>{segment.text}</span>
            ))}
            {'\n'}
          </span>
        ))}
      </pre>
      {shown.cut ? (
        <Button size="compact" variant="ghost" onClick={() => { setAll(true); }}>
          {`Show all ${String(total)} lines`}
        </Button>
      ) : null}
    </div>
  );
}

/** A value that is in the page: its text, its dump, or the mark of a value with nothing in it. */
export function ValueView({ content, type }: { readonly content: Content; readonly type: ContentType | undefined }) {
  if (sizeOfContent(content) === 0) {
    return (
      <div className={styles.value}>
        <MissingValue name="Empty value" />
      </div>
    );
  }

  const text = textOfContent(content);
  return text === undefined ? <Dump bytes={bytesOfContent(content)} /> : <Code text={text} type={type} />;
}
