// What the Data tab does with the bytes of a value: text, base64 and a dump, and nothing that knows a kind. A ConfigMap's `data` is UTF-8 text, its `binaryData` and a Secret's `data` are bytes written as base64; the page
// shows what is text as text and the rest as a size and a dump, and writes each back the way it came.

const encoder = new TextEncoder();
// Not `ignoreBOM: false`: the decoder would drop a byte order mark, and a value that is read and written back must be the very bytes it was.
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The UTF-8 bytes of a text. */
export const utf8Of = (text: string): Uint8Array => encoder.encode(text);

/** The text the bytes are, when they are UTF-8; undefined when they are not (an engine that cannot decode is one that has none to give). */
export function textOf(bytes: Uint8Array): string | undefined {
  try {
    return strict.decode(bytes);
  } catch {
    return undefined;
  }
}

/** How many bytes a text is, counted without making them: one to three for a code unit, four for a pair of surrogates. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length) {
      bytes += 4;
      at += 1;
    } else {
      bytes += 3;
    }
  }

  return bytes;
}

const CHUNK = 0x8000;

/** The base64 text of the bytes, as the API writes it: the standard alphabet and padding. */
export function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  }

  return btoa(binary);
}

const ALPHABET = /^[A-Za-z0-9+/]*$/u;

/** The bytes a base64 text stands for, or undefined when it is none: the API's alphabet and padding only, and nothing between the characters. */
export function bytesOfBase64(text: string): Uint8Array | undefined {
  if (text.length % 4 !== 0) {
    return undefined;
  }

  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  if (!ALPHABET.test(text.slice(0, text.length - padding))) {
    return undefined;
  }

  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) {
    bytes[at] = binary.charCodeAt(at);
  }

  return bytes;
}

/** How many bytes a base64 text stands for, without making them: three for each four characters, less one for each `=` of padding. */
export function base64Length(text: string): number {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((text.length * 3) / 4) - padding);
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let at = 0; at < left.length; at += 1) {
    if (left[at] !== right[at]) {
      return false;
    }
  }

  return true;
}

/** How many lines a text has, as an editor counts them: a text that ends in a line break has no empty last line, and an empty text has none. */
export function linesIn(text: string): number {
  if (text === '') {
    return 0;
  }

  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    lines += 1;
  }

  return text.endsWith('\n') ? lines - 1 : lines;
}

/** Whether the bytes read as text: they are UTF-8 and hold no NUL or other control that text does not use (a tab, a line break and an escape are text). */
export function readsAsText(bytes: Uint8Array): boolean {
  const text = textOf(bytes);
  if (text === undefined) {
    return false;
  }

  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit < 0x20 && unit !== 0x09 && unit !== 0x0a && unit !== 0x0d && unit !== 0x1b && unit !== 0x0c) {
      return false;
    }
  }

  return true;
}

const HEX = '0123456789abcdef';

/** One row of a dump: the offset, up to 16 bytes in hex, and the same bytes as the characters they are where they are printable. */
export type DumpRow = { readonly offset: string; readonly hex: string; readonly ascii: string };

/** The first `limit` bytes as rows of 16, as `xxd` prints them, and how many bytes were left out. */
export function dumpOf(bytes: Uint8Array, limit = 256): { readonly rows: readonly DumpRow[]; readonly omitted: number } {
  const shown = Math.min(bytes.length, limit);
  const rows: DumpRow[] = [];
  for (let at = 0; at < shown; at += 16) {
    const row = bytes.subarray(at, Math.min(at + 16, shown));
    let hex = '';
    let ascii = '';
    for (const byte of row) {
      hex += `${HEX[byte >> 4] ?? '0'}${HEX[byte & 15] ?? '0'} `;
      ascii += byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.';
    }

    rows.push({ offset: at.toString(16).padStart(8, '0'), hex: hex.trimEnd(), ascii });
  }

  return { rows, omitted: bytes.length - shown };
}
