import { describe, expect, it } from 'vitest';

import { base64Length, base64Of, bytesOfBase64, dumpOf, linesIn, readsAsText, sameBytes, textOf, utf8Length, utf8Of } from './bytes';

describe('base64', () => {
  it('writes and reads every byte value, in the API\'s alphabet and padding', () => {
    const all = Uint8Array.from({ length: 256 }, (_, byte) => byte);
    for (const length of [0, 1, 2, 3, 4, 255, 256]) {
      const bytes = all.subarray(0, length);
      const text = base64Of(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64'));
      expect(bytesOfBase64(text)).toEqual(bytes);
      expect(base64Length(text)).toBe(length);
    }
  });

  it('carries a value larger than one chunk of the encoder', () => {
    const large = Uint8Array.from({ length: 100_000 }, (_, at) => at % 251);
    expect(bytesOfBase64(base64Of(large))).toEqual(large);
  });

  it('refuses what is not base64 as the API writes it', () => {
    for (const text of ['QQ', 'Q===', 'QQ=A', 'QU JD', 'QUJD\n', 'QUJD=', 'QU-_', '%%%%', 'QR==x']) {
      expect(bytesOfBase64(text), text).toBeUndefined();
    }
  });
});

describe('UTF-8', () => {
  it('counts the bytes of a text as the encoder makes them, surrogate pairs and lone surrogates included', () => {
    for (const text of ['', 'abc', 'é', '€', '😀', 'a😀b', 'x\u0000y', '\ud800']) {
      expect(utf8Length(text), text).toBe(Buffer.from(text, 'utf8').length);
    }
  });

  it('reads bytes that are text and not bytes that are not', () => {
    expect(textOf(utf8Of('héllo €'))).toBe('héllo €');
    expect(textOf(Uint8Array.of(0xff, 0xfe))).toBeUndefined();
    expect(textOf(Uint8Array.of(0xc3))).toBeUndefined();
  });

  it('keeps a byte order mark, so that a value is written back as it was', () => {
    const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0x61);
    const text = textOf(bytes);
    expect(text).toBe('\ufeffa');
    expect(sameBytes(utf8Of(text ?? ''), bytes)).toBe(true);
  });

  it('says what reads as text: no NUL and no other control but the ones text uses', () => {
    expect(readsAsText(utf8Of('line\r\n\ttab'))).toBe(true);
    expect(readsAsText(utf8Of('with \u001b[0m escape'))).toBe(true);
    expect(readsAsText(Uint8Array.of(0x61, 0x00, 0x62))).toBe(false);
    expect(readsAsText(Uint8Array.of(0x61, 0x01))).toBe(false);
    expect(readsAsText(Uint8Array.of(0xff))).toBe(false);
    expect(readsAsText(new Uint8Array())).toBe(true);
  });
});

describe('lines and bytes', () => {
  it('counts lines as an editor does', () => {
    expect(linesIn('')).toBe(0);
    expect(linesIn('a')).toBe(1);
    expect(linesIn('a\n')).toBe(1);
    expect(linesIn('a\nb')).toBe(2);
    expect(linesIn('a\n\n')).toBe(2);
    expect(linesIn('\n')).toBe(1);
  });

  it('compares bytes by value', () => {
    expect(sameBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(sameBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(sameBytes(Uint8Array.of(1), Uint8Array.of(1, 2))).toBe(false);
  });
});

describe('dump', () => {
  it('prints rows of sixteen as xxd does, and says how many bytes it left out', () => {
    const bytes = Uint8Array.from({ length: 40 }, (_, at) => 0x40 + at);
    const { rows, omitted } = dumpOf(bytes, 20);
    expect(omitted).toBe(20);
    expect(rows).toEqual([
      { offset: '00000000', hex: '40 41 42 43 44 45 46 47 48 49 4a 4b 4c 4d 4e 4f', ascii: '@ABCDEFGHIJKLMNO' },
      { offset: '00000010', hex: '50 51 52 53', ascii: 'PQRS' },
    ]);
  });

  it('draws what is not printable as a dot', () => {
    expect(dumpOf(Uint8Array.of(0x00, 0x7f, 0x80, 0x20, 0x7e)).rows[0]?.ascii).toBe('... ~');
    expect(dumpOf(new Uint8Array()).rows).toEqual([]);
  });
});
