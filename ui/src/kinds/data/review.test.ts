import { describe, expect, it } from 'vitest';

import { bytesContent, textContent } from './content';
import { addKey, beginDraft, markConflicts, openKey, removeKey, renameKey, setValue } from './draft';
import type { ObjectData } from './entries';
import { reviewOf } from './review';

const data: ObjectData = {
  entries: [
    { key: 'a', field: 'data', size: 12, stored: { kind: 'text', text: 'one\ntwo\nthree' } },
    { key: 'b', field: 'data', size: 3, stored: { kind: 'text', text: 'two' } },
    { key: 'secret', field: 'data', size: 40, stored: { kind: 'covered' } },
  ],
  version: '5',
  immutable: false,
  type: undefined,
};

describe('what the review says of a draft', () => {
  it('has a line for each key that changed, in the order of the keys, and none for a key left as it was', () => {
    let draft = beginDraft('5', 'uid');
    draft = setValue(openKey(draft, 'b', textContent('two')), 'b', textContent('2'));
    draft = removeKey(draft, 'a', textContent('one\ntwo\nthree'));
    draft = addKey(draft, 'c.txt', textContent('hello')).draft;
    draft = openKey(draft, 'untouched', textContent('x'));
    expect(reviewOf(draft, data).map(({ key, kind }) => [key, kind])).toEqual([['a', 'removed'], ['b', 'changed'], ['c.txt', 'added']]);
  });

  it('counts the lines a change adds and removes, and the bytes before and after', () => {
    const draft = setValue(openKey(beginDraft('5', 'uid'), 'a', textContent('one\ntwo\nthree')), 'a', textContent('one\n2\nthree\nfour'));
    expect(reviewOf(draft, data)).toEqual([
      { id: 'a', kind: 'changed', key: 'a', from: undefined, was: 13, now: 16, lines: { added: 2, removed: 1 }, before: textContent('one\ntwo\nthree'), after: textContent('one\n2\nthree\nfour') },
    ]);
  });

  it('says a rename with the key it had, and a removal with the key that goes', () => {
    const renamed = reviewOf(renameKey(openKey(beginDraft('5', 'uid'), 'b', textContent('two')), 'b', 'z'), data);
    expect(renamed.map(({ key, from, kind }) => [key, from, kind])).toEqual([['z', 'b', 'renamed']]);
    const removed = reviewOf(removeKey(beginDraft('5', 'uid'), 'b', textContent('two')), data);
    expect(removed).toMatchObject([{ key: 'b', kind: 'removed', was: 3, now: undefined, after: undefined }]);
  });

  it('knows no lines for a value the page never saw, and measures what the cluster has by the size it says', () => {
    const replaced = setValue(openKey(beginDraft('5', 'uid'), 'secret', undefined), 'secret', textContent('new'));
    expect(reviewOf(replaced, data)).toMatchObject([{ key: 'secret', kind: 'changed', was: 40, now: 3, lines: undefined, before: undefined }]);
  });

  it('does not compare with the record that does not show yet what a refusal named', () => {
    const edited = setValue(openKey(beginDraft('5', 'uid'), 'b', textContent('two')), 'b', textContent('2'));
    const refused = markConflicts(edited, ['b'], '9');
    expect(reviewOf(refused, data)).toMatchObject([{ key: 'b', moved: 'changed', before: undefined }]);
    // With the record of that version the value it holds is the one written over.
    expect(reviewOf(refused, { ...data, version: '9' })).toMatchObject([{ moved: 'changed', before: textContent('two') }]);
  });

  it('knows no lines for bytes, and counts a new key against nothing', () => {
    const { draft } = addKey(beginDraft('5', 'uid'), 'f.bin', bytesContent(Uint8Array.of(0, 1, 2, 3)));
    expect(reviewOf(draft, data)).toMatchObject([{ key: 'f.bin', kind: 'added', was: undefined, now: 4, lines: undefined }]);
  });
});
