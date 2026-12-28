import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useRevision } from './useRevision';

// The count that covers a credential again when the credential changes. It is read from the text itself, by exact comparison: a key cannot carry the credential, nor a digest of it (two credentials can have one, and a digest of a short one is found by trying), so the
// key carries this number, which says that the text is not the one it was and nothing of what either is.

/** The count for each text a draw was given, in the order of the draws: what no draw may show is the new text beside the old count. */
function counting(first: string | undefined) {
  const draws: Array<readonly [string | undefined, number]> = [];
  const view = renderHook(
    ({ text }: { readonly text: string | undefined }) => {
      const revision = useRevision(text);
      draws.push([text, revision]);
      return revision;
    },
    { initialProps: { text: first } },
  );
  const give = (text: string | undefined) => {
    view.rerender({ text });
    return view.result.current;
  };
  return { draws, give, now: () => view.result.current };
}

describe('the count of the changes of a text', () => {
  it('is nothing for the first text, and stays there for the same text however often it is drawn', () => {
    const count = counting('sentinel-one');
    expect(count.now()).toBe(0);
    expect(count.give('sentinel-one')).toBe(0);
    expect(count.give('sentinel-one')).toBe(0);
  });

  it('moves by one for another text', () => {
    const count = counting('sentinel-one');
    expect(count.give('sentinel-two')).toBe(1);
    expect(count.give('sentinel-three')).toBe(2);
  });

  it('tells two texts apart that a hash of 32 bits and the length cannot: it compares the texts', () => {
    // the same length and the same 32-bit FNV-1a, which is what the key of an inline value was made of before it was a count
    const count = counting('6tt7pubclu7r');
    expect(count.give('1o8jv012k2v7')).toBe(1);
  });

  it('says a number once: a text that comes back is a text that changed, so a key that was left is never the key of what is shown', () => {
    const count = counting('sentinel-one');
    count.give('sentinel-two');
    expect(count.give('sentinel-one')).toBe(2);
  });

  it('moves when there is no text and when one is there again: what is shown with no text is another thing than a text', () => {
    const count = counting('sentinel-one');
    expect(count.give(undefined)).toBe(1);
    expect(count.give(undefined)).toBe(1);
    expect(count.give('sentinel-one')).toBe(2);
  });

  it('is already the new number in the draw that carries the new text, so that no draw has the new text beside the old number', () => {
    const count = counting('sentinel-one');
    count.give('sentinel-two');
    count.give('sentinel-three');
    const numbersOf = (text: string) => new Set(count.draws.filter(([drawn]) => drawn === text).map(([, revision]) => revision));
    expect(numbersOf('sentinel-one')).toEqual(new Set([0]));
    expect(numbersOf('sentinel-two')).toEqual(new Set([1]));
    expect(numbersOf('sentinel-three')).toEqual(new Set([2]));
  });
});
