import type { CodeEditorProps } from '@omniviewdev/kit';
import { useLayoutEffect, useRef } from 'react';

// Test support only: nothing in the page imports this file. The stand-ins of the kit's Monaco surfaces, which the kit tests (the page's own tests drive the same props with plain controls).

/** The kit's source editor, as a plain control that drives the same props: the value, its change, its label, its markers and its language. */
export function SourceStandIn({ uri, accessibleLabel, value, onChange, readOnly, language, markers }: CodeEditorProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const opened = useRef(uri);
  // The kit takes the view down for another document, and the focus goes with it. Another language is the same document.
  useLayoutEffect(() => {
    if (opened.current !== uri) field.current?.blur();
    opened.current = uri;
  }, [uri]);
  return (
    <>
      <textarea
        ref={field}
        aria-label={accessibleLabel}
        value={value}
        readOnly={readOnly}
        data-uri={uri}
        data-language={typeof language === 'string' ? language : language.id}
        onChange={(event) => { onChange?.(event.currentTarget.value, { history: false }); }}
      />
      {markers === undefined ? null : <ul aria-label="Problems in the text">{markers.map((marker) => <li key={`${String(marker.startLineNumber)}:${marker.message}`}>{`${String(marker.startLineNumber)} ${marker.severity} ${marker.message}`}</li>)}</ul>}
    </>
  );
}

/** The kit's comparison, as the two texts it compares. */
export function DiffStandIn({ accessibleLabel, original, modified, language }: { readonly accessibleLabel: string; readonly original: string; readonly modified: string; readonly language: string }) {
  return (
    <section aria-label={accessibleLabel} data-language={language}>
      <pre aria-label="Before">{original}</pre>
      <pre aria-label="After">{modified}</pre>
    </section>
  );
}
