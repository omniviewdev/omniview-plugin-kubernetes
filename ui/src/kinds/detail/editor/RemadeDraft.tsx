import { Button, Notice } from '@omniviewdev/kit';
import { useState } from 'react';

import { copyText } from '../../../landing/clipboard';

/** A draft of an object that another one has replaced under its name: it cannot be saved over it, and is the person's to copy and to discard. */
export function RemadeDraft({ kind, text, onDiscard }: { readonly kind: string; readonly text: string; readonly onDiscard: () => void }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <Notice
      tone="warning"
      live="status"
      title={`${kind} made again`}
      actions={
        <>
          <Button size="compact" variant="secondary" onClick={() => { void copyText(text).then(setCopied); }}>Copy draft</Button>
          <Button size="compact" variant="secondary" onClick={onDiscard}>Discard draft</Button>
        </>
      }
    >
      {`Another ${kind} has this name now, so your draft cannot be saved over it. Copy it if you need it, then discard it.${copied === undefined ? '' : copied ? ' Copied.' : ' It could not be copied.'}`}
    </Notice>
  );
}
