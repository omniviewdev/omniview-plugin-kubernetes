import { readsAsText, sameBytes, textOf, utf8Length, utf8Of } from './bytes';

// The value of one key as the page holds it: text, or bytes. A ConfigMap's `data` is text; its `binaryData` and a Secret's values are bytes, and the page shows the ones that read as text as text. Two contents are the same
// value when their bytes are the same, whichever way they are held.

export type Content =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array };

export const textContent = (text: string): Content => ({ kind: 'text', text });
export const bytesContent = (bytes: Uint8Array): Content => ({ kind: 'bytes', bytes });

/** The bytes of the value. */
export const bytesOfContent = (content: Content): Uint8Array => (content.kind === 'bytes' ? content.bytes : utf8Of(content.text));

/** The text of the value when it is text: its own, or the bytes it is when they read as text. Undefined for bytes that are not. */
export function textOfContent(content: Content): string | undefined {
  if (content.kind === 'text') {
    return content.text;
  }

  return readsAsText(content.bytes) ? textOf(content.bytes) : undefined;
}

export const sizeOfContent = (content: Content): number => (content.kind === 'bytes' ? content.bytes.length : utf8Length(content.text));

export function sameContent(left: Content, right: Content): boolean {
  if (left.kind === 'text' && right.kind === 'text') {
    return left.text === right.text;
  }

  return sameBytes(bytesOfContent(left), bytesOfContent(right));
}
