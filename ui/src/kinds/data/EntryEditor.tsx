import { CodeEditor, ErrorBody, SecretInput, Select, type CodeEditorProps } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { bytesText } from '../fields';

import { linesIn } from './bytes';
import { sizeOfContent, textContent, textOfContent, type Content } from './content';
import styles from './data.module.css';
import { CONTENT_TYPES, TYPE_LABELS, type ContentType } from './detect';
import type { Working } from './draft';
import { MAX_BYTES } from './draft';
import { languageOf, serviceOf, type LanguageContext } from './languages';
import { useDiagnostics } from './useDiagnostics';
import { ValueView } from './ValueView';

// How the value of a key is edited. Text is edited in the host's code editor, in the language the key's type says and the person may change; the language's problems are drawn in it (`useDiagnostics`) and its schema and
// completions, when a service has them, are handed to it. A Secret's value that was never read is replaced and not edited: in the kit's masked field, which holds no copy of what is typed. A value that is a file, or is bytes
// that are not text, is replaced by another file.

export type EditorTarget = {
  /** Names this open tab among the others: the documents of the editor are named by it. */
  readonly instance: string;
  readonly object: LanguageContext['object'];
};

export type EntryEditorProps = {
  readonly item: Working;
  /** The record holds no value: a key that is new or was never read is typed in the masked field. */
  readonly covered: boolean;
  readonly type: ContentType | undefined;
  readonly target: EditorTarget;
  readonly onChange: (value: Content, file?: string) => void;
  readonly onLanguage: (type: ContentType | undefined) => void;
  /** The person gives the key up: it is as the cluster has it again. */
  readonly onCancel: () => void;
  /** The button that picks a file for the value. */
  readonly upload: ReactNode;
};

const OPTIONS = CONTENT_TYPES.filter((type) => type !== 'binary').map((type) => ({ value: type, label: TYPE_LABELS[type] }));

function Source({ text, type, item, target, onChange, onLanguage }: { readonly text: string; readonly type: ContentType | undefined; readonly item: Working } & Pick<EntryEditorProps, 'target' | 'onChange' | 'onLanguage'>) {
  const language = languageOf(type);
  const context: LanguageContext = { language: language.id, key: item.key, object: target.object };
  const markers = useDiagnostics(type, text, context);
  const service = serviceOf(language.id);
  const schema = service?.schema?.(context);
  const completion = service?.complete?.(context);
  const props: CodeEditorProps = {
    // The document is the object's and the key's. The language is read from the text and the name, so it changes while the person types: the editor changes it in place.
    uri: `file:///omniview/data/${encodeURIComponent(target.instance)}/${encodeURIComponent(item.id)}`,
    language: language.editor,
    value: text,
    onChange: (next) => { onChange(textContent(next)); },
    accessibleLabel: `Value of ${item.key === '' ? 'the new key' : item.key}`,
    markers,
    schema,
    completion,
    diagnostics: true,
    wrap: true,
  };
  return (
    <>
      <div className={styles.fields}>
        <Select label="Language" width="normal" value={type ?? 'text'} options={OPTIONS} onValueChange={(next) => { onLanguage(CONTENT_TYPES.find((one) => one === next)); }} />
        <span className={styles.meta} data-ov-prose="data">{`${String(linesIn(text))} lines · ${bytesText(sizeOfContent(textContent(text)))}`}</span>
      </div>
      <div className={styles.editor}>
        <CodeEditor {...props} />
      </div>
    </>
  );
}

export function EntryEditor({ item, covered, type, target, onChange, onLanguage, onCancel, upload }: EntryEditorProps) {
  const { value } = item;
  // A plugin bundle reads the running host's kit, not the one it compiled against.
  if (typeof CodeEditor !== 'function') {
    return <ErrorBody title="Editor unavailable" message="This version of Omniview has no editor." />;
  }

  if (value !== undefined && item.file !== undefined) {
    return (
      <div className={styles.fields}>
        <span className={styles.meta} data-ov-prose="data">{`${item.file} · ${bytesText(sizeOfContent(value))}`}</span>
        {upload}
      </div>
    );
  }

  // A Secret's key that is new or was never read: typed in a field that keeps no copy of it, and shown only when the person asks.
  if (covered && (item.origin === undefined || item.base === undefined)) {
    return (
      <div className={styles.fields}>
        <div className={styles.nameField}>
          <SecretInput
            multiline
            rows={4}
            maxBytes={MAX_BYTES}
            label={`Value of ${item.key === '' ? 'the new key' : item.key}`}
            presence={item.origin === undefined ? 'unset' : 'set'}
            // A key the person chose to replace is open for the new value at once; giving it up drops what the draft holds of it, and writes nothing.
            changed={value !== undefined || item.origin !== undefined}
            onValueChange={(next) => { onChange(textContent(next)); }}
            {...(item.origin === undefined ? {} : { onRevert: onCancel })}
          />
        </div>
        {upload}
      </div>
    );
  }

  if (value === undefined) {
    return null;
  }

  const text = textOfContent(value);
  if (text === undefined) {
    return (
      <div className={styles.fields}>
        <ValueView content={value} type="binary" />
        {upload}
      </div>
    );
  }

  return <Source text={text} type={type} item={item} target={target} onChange={onChange} onLanguage={onLanguage} />;
}
