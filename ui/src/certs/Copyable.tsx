import { IconButton } from '@omniviewdev/kit';
import { useEffect, useState } from 'react';

import { copyText } from '../landing/clipboard';

import styles from './certs.module.css';

/** How long the check mark stays before the copy glyph is back, in ms. */
const CHECK_MS = 1500;

/** A value a person reads and may copy: the text, selectable, and a button that puts it on the clipboard. `label` names the value for the button (`Copy SHA-256 fingerprint`). */
export function Copyable({ text, label, mono }: { readonly text: string; readonly label: string; readonly mono?: boolean | undefined }) {
  const [copied, setCopied] = useState(false);
  // The check mark goes back to the copy glyph after a moment; the timer ends with the value.
  useEffect(() => {
    if (!copied) {
      return undefined;
    }

    const timer = setTimeout(() => { setCopied(false); }, CHECK_MS);
    return () => { clearTimeout(timer); };
  }, [copied]);

  return (
    <span className={styles.copyable}>
      <span className={styles.value} data-mono={mono === true ? '' : undefined} data-ov-prose="data">{text}</span>
      <IconButton
        icon={copied ? 'check' : 'copy'}
        size="row"
        variant="ghost"
        label={`Copy ${label}`}
        onClick={() => {
          void copyText(text).then((ok) => { setCopied(ok); });
        }}
      />
    </span>
  );
}
