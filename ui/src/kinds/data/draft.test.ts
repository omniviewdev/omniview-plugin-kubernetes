import { describe, expect, it } from 'vitest';

import { base64Of, utf8Length } from './bytes';
import { bytesContent, textContent } from './content';
import {
  MAX_BYTES,
  addKey,
  beginDraft,
  changesOf,
  encodingOf,
  isChanged,
  isDirty,
  isKey,
  itemsOf,
  keepMine,
  markConflicts,
  openKey,
  problemsOf,
  removeKey,
  renameKey,
  requiredKeys,
  restoreKey,
  revertKey,
  setValue,
  standingOf,
  type Change,
  type Draft,
} from './draft';
import type { Entry, ObjectData } from './entries';

const text = (key: string, value: string): Entry => ({ key, field: 'data', size: utf8Length(value), stored: { kind: 'text', text: value } });
const binary = (key: string, bytes: Uint8Array): Entry => ({ key, field: 'binaryData', size: bytes.length, stored: { kind: 'base64', base64: base64Of(bytes) } });
const covered = (key: string, size: number): Entry => ({ key, field: 'data', size, stored: { kind: 'covered' } });

const data = (entries: readonly Entry[], more: Partial<ObjectData> = {}): ObjectData => ({ entries, version: '5', immutable: false, type: undefined, ...more });
const CONFIG = data([text('a', 'one'), text('b', 'two'), binary('blob', Uint8Array.of(0xff, 0, 1))]);
const begin = (): Draft => beginDraft('5', 'uid-1');

const set = (key: string, value: string, extra: Partial<Extract<Change, { op: 'set' }>> = {}): Change => ({ op: 'set', key, value: textContent(value), base: textContent('x'), force: false, field: 'data', ...extra });

describe('what is a change', () => {
  it('is nothing for a key that is opened and left as it was', () => {
    const draft = openKey(begin(), 'a', textContent('one'));
    expect(isDirty(draft)).toBe(false);
    expect(itemsOf(draft)).toEqual([]);
    expect(changesOf(draft, CONFIG)).toEqual([]);
    expect(isDirty(undefined)).toBe(false);
  });

  it('is a new value, a new name, a removal, and a key that is added', () => {
    const edited = setValue(openKey(begin(), 'a', textContent('one')), 'a', textContent('uno'));
    expect(isDirty(edited)).toBe(true);
    expect(isDirty(renameKey(openKey(begin(), 'a', textContent('one')), 'a', 'z'))).toBe(true);
    expect(isDirty(removeKey(begin(), 'a', textContent('one')))).toBe(true);
    expect(isDirty(addKey(begin()).draft)).toBe(true);
  });

  it('is a value put over one that was never seen, even when it is the same text', () => {
    const blind = setValue(openKey(begin(), 'token', undefined), 'token', textContent('rotated'));
    expect(isChanged(blind.items.get('token')!)).toBe(true);
  });

  it('goes away when the key is put back as it was, or reverted', () => {
    const edited = setValue(openKey(begin(), 'a', textContent('one')), 'a', textContent('uno'));
    expect(isDirty(setValue(edited, 'a', textContent('one')))).toBe(false);
    expect(isDirty(revertKey(edited, 'a'))).toBe(false);
    expect(isDirty(restoreKey(removeKey(begin(), 'a', textContent('one')), 'a'))).toBe(false);
  });

  it('drops a key that was only added when it is removed', () => {
    const { draft, id } = addKey(begin(), 'tmp');
    expect(removeKey(draft, id, undefined).items.size).toBe(0);
  });
});

describe('what a save writes', () => {
  it('sets an edited key against the value the person saw, and keeps the field it is in', () => {
    let draft = setValue(openKey(begin(), 'a', textContent('one')), 'a', textContent('uno'));
    draft = setValue(openKey(draft, 'blob', bytesContent(Uint8Array.of(0xff, 0, 1))), 'blob', bytesContent(Uint8Array.of(9)));
    expect(changesOf(draft, CONFIG)).toEqual([
      { op: 'set', key: 'a', value: textContent('uno'), base: textContent('one'), force: false, field: 'data' },
      { op: 'set', key: 'blob', value: bytesContent(Uint8Array.of(9)), base: bytesContent(Uint8Array.of(0xff, 0, 1)), force: false, field: 'binaryData' },
    ]);
  });

  it('writes a rename as the removal of the old key and the new key set, against nothing', () => {
    const draft = renameKey(openKey(begin(), 'a', textContent('one')), 'a', 'z');
    expect(changesOf(draft, CONFIG)).toEqual([
      { op: 'remove', key: 'a', base: textContent('one'), force: false },
      { op: 'set', key: 'z', value: textContent('one'), base: 'absent', force: false, field: 'data' },
    ]);
  });

  it('writes a removal against the value the person saw, or against none', () => {
    expect(changesOf(removeKey(begin(), 'a', textContent('one')), CONFIG)).toEqual([{ op: 'remove', key: 'a', base: textContent('one'), force: false }]);
    expect(changesOf(removeKey(begin(), 'a', undefined), CONFIG)).toEqual([{ op: 'remove', key: 'a', base: undefined, force: false }]);
  });

  it('writes a key that is added against absence', () => {
    const { draft, id } = addKey(begin(), 'new.txt', textContent('hello'));
    expect(changesOf(setValue(draft, id, textContent('hello!')), CONFIG)).toEqual([{ op: 'set', key: 'new.txt', value: textContent('hello!'), base: 'absent', force: false, field: undefined }]);
  });

  it('writes nothing for a rename whose value was never read', () => {
    const draft = renameKey(openKey(begin(), 'a', undefined), 'a', 'z');
    expect(changesOf(draft, CONFIG)).toEqual([{ op: 'remove', key: 'a', base: undefined, force: false }]);
    expect(problemsOf(draft, CONFIG)).toEqual([{ id: 'a', kind: 'unread', message: 'Read the value to rename it' }]);
  });

  it('carries the person\'s choice of their value over the cluster\'s', () => {
    const draft = keepMine(setValue(openKey(begin(), 'a', textContent('one')), 'a', textContent('uno')), 'a');
    expect(changesOf(draft, CONFIG)[0]).toMatchObject({ op: 'set', key: 'a', force: true });
  });

  it('writes bytes as base64 and text as text, and a key of binaryData as bytes even when its new value is text', () => {
    expect(encodingOf(set('a', 'text') as Extract<Change, { op: 'set' }>)).toBe('text');
    expect(encodingOf(set('a', 'text', { field: undefined }) as Extract<Change, { op: 'set' }>)).toBe('text');
    expect(encodingOf(set('blob', 'now text', { field: 'binaryData' }) as Extract<Change, { op: 'set' }>)).toBe('base64');
    expect(encodingOf({ ...set('f.bin', ''), value: bytesContent(Uint8Array.of(0, 1, 2)) } as Extract<Change, { op: 'set' }>)).toBe('base64');
    // a file that reads as text is text: it is edited as text afterwards
    expect(encodingOf({ ...set('f.txt', ''), value: bytesContent(new TextEncoder().encode('plain')), field: undefined } as Extract<Change, { op: 'set' }>)).toBe('text');
  });
});

describe('what stops a save', () => {
  const problems = (draft: Draft, object: ObjectData = CONFIG) => problemsOf(draft, object).map(({ kind, id }) => [kind, id]);

  it('is a key with no name, or a name the API refuses', () => {
    const first = addKey(begin());
    expect(problems(first.draft)).toEqual([['empty', first.id]]);
    for (const name of ['a b', 'é', '..', '.', 'x/y', 'a'.repeat(254)]) {
      const added = addKey(begin(), name);
      expect(problems(added.draft), name).toEqual([['invalid', added.id]]);
    }
    for (const name of ['alpha', 'a.b-c_D1', '.hidden', '...', 'a'.repeat(253)]) {
      expect(problems(addKey(begin(), name, textContent('x')).draft), name).toEqual([]);
    }
  });

  it('is two keys with one name: a new key on a key of the cluster, two new keys, and a rename onto a key that stays', () => {
    const onKey = addKey(begin(), 'a');
    expect(problems(onKey.draft)).toEqual([['duplicate', onKey.id]]);

    const twice = addKey(addKey(begin(), 'x').draft, 'x');
    expect(problems(twice.draft).map(([kind]) => kind)).toEqual(['duplicate', 'duplicate']);

    const renamed = renameKey(openKey(begin(), 'a', textContent('one')), 'a', 'b');
    expect(problems(renamed)).toEqual([['duplicate', 'a']]);
  });

  it('is not a rename onto a key that is itself being renamed or removed', () => {
    const swapped = renameKey(openKey(renameKey(openKey(begin(), 'a', textContent('one')), 'a', 'b'), 'b', textContent('two')), 'b', 'c');
    expect(problems(swapped)).toEqual([]);
    const over = renameKey(openKey(removeKey(begin(), 'b', textContent('two')), 'a', textContent('one')), 'a', 'b');
    expect(problems(over)).toEqual([]);
  });

  it('is a key that a Secret of its type must hold, taken away', () => {
    const tls = data([covered('tls.crt', 100), covered('tls.key', 200)], { type: 'kubernetes.io/tls' });
    expect(problemsOf(removeKey(begin(), 'tls.key', undefined), tls)).toEqual([{ id: undefined, kind: 'required', message: 'kubernetes.io/tls needs tls.key' }]);
    expect(problemsOf(removeKey(begin(), 'tls.crt', undefined), tls)).toHaveLength(1);
    expect(problemsOf(removeKey(addKey(begin(), 'extra', textContent('x')).draft, 'tls.key', undefined), tls)).toHaveLength(1);
    // a Secret of another type may lose them, and one of this type may keep them
    expect(problemsOf(removeKey(begin(), 'tls.key', undefined), data([covered('tls.key', 1)], { type: 'Opaque' }))).toEqual([]);
    expect(problemsOf(setValue(openKey(begin(), 'tls.key', undefined), 'tls.key', textContent('new')), tls)).toEqual([]);
  });

  it('is a basic-auth Secret left with neither of its keys', () => {
    const basic = data([covered('username', 4), covered('password', 8)], { type: 'kubernetes.io/basic-auth' });
    expect(problemsOf(removeKey(begin(), 'username', undefined), basic)).toEqual([]);
    expect(problemsOf(removeKey(removeKey(begin(), 'username', undefined), 'password', undefined), basic)).toEqual([{ id: undefined, kind: 'required', message: 'kubernetes.io/basic-auth needs username or password' }]);
  });

  it('is more than an object may hold, counting the keys and the values that stay, and not the ones that go', () => {
    const big = data([text('big', 'x'.repeat(MAX_BYTES - 10)), text('keep', 'k')]);
    const small = problemsOf(setValue(openKey(begin(), 'keep', textContent('k')), 'keep', textContent('y'.repeat(100))), big);
    expect(small.map((problem) => problem.kind)).toEqual(['size']);
    const smaller = removeKey(setValue(openKey(begin(), 'keep', textContent('k')), 'keep', textContent('y'.repeat(100))), 'big', textContent('x'.repeat(MAX_BYTES - 10)));
    expect(problemsOf(smaller, big)).toEqual([]);
  });

  it('is only what is wrong with a key that will be written: a removed key is never wrong', () => {
    const { draft, id } = addKey(begin(), 'bad name');
    expect(problems(removeKey(draft, id, undefined))).toEqual([]);
  });
});

describe('the keys the API accepts', () => {
  it.each([['a', true], ['A-b_c.d', true], ['.dockerconfigjson', true], ['', false], ['.', false], ['..', false], ['a b', false], ['a/b', false], ['é', false], ['a'.repeat(253), true], ['a'.repeat(254), false]])('%s', (key, accepted) => {
    expect(isKey(key)).toBe(accepted);
  });

  it('knows what each Secret type requires', () => {
    expect(requiredKeys('kubernetes.io/tls')).toEqual({ all: ['tls.crt', 'tls.key'], any: [] });
    expect(requiredKeys('kubernetes.io/dockerconfigjson').all).toEqual(['.dockerconfigjson']);
    expect(requiredKeys('kubernetes.io/ssh-auth').all).toEqual(['ssh-privatekey']);
    expect(requiredKeys('kubernetes.io/basic-auth').any).toEqual(['username', 'password']);
    expect(requiredKeys('Opaque')).toEqual({ all: [], any: [] });
    expect(requiredKeys(undefined)).toEqual({ all: [], any: [] });
  });
});

describe('what the cluster has done meanwhile', () => {
  const edited = (draft: Draft = begin()) => setValue(openKey(draft, 'a', textContent('one')), 'a', textContent('uno'));
  const standing = (draft: Draft, now: ObjectData, id = 'a', incarnation: string | undefined = 'uid-1') => standingOf(draft.items.get(id)!, draft, now, incarnation);

  it('is nothing when the value is the one that was seen, whatever else changed', () => {
    expect(standing(edited(), data([text('a', 'one'), text('b', 'changed'), text('c', 'new')], { version: '9' }))).toBe('clean');
  });

  it('is a changed key when the cluster holds another value', () => {
    expect(standing(edited(), data([text('a', 'ONE'), text('b', 'two')], { version: '9' }))).toBe('changed');
  });

  it('is a removed key, and a key that was taken by another', () => {
    expect(standing(edited(), data([text('b', 'two')]))).toBe('removed');
    const { draft, id } = addKey(begin(), 'b', textContent('mine'));
    expect(standing(draft, CONFIG, id)).toBe('taken');
    expect(standing(addKey(begin(), 'zzz', textContent('mine')).draft, CONFIG, 'new:1')).toBe('clean');
    expect(standing(renameKey(edited(), 'a', 'b'), CONFIG)).toBe('taken');
  });

  it('is a replaced object when another has taken the name', () => {
    expect(standing(edited(), CONFIG, 'a', 'uid-2')).toBe('replaced');
    expect(standing(edited(), CONFIG, 'a', undefined)).toBe('clean');
  });

  it('tells a covered key by its size, and a key that was never seen by the version', () => {
    const seen = setValue(openKey(begin(), 'token', textContent('12345')), 'token', textContent('new'));
    expect(standing(seen, data([covered('token', 5)], { version: '9' }), 'token')).toBe('clean');
    expect(standing(seen, data([covered('token', 6)], { version: '9' }), 'token')).toBe('changed');
    const blind = setValue(openKey(begin(), 'token', undefined), 'token', textContent('new'));
    expect(standing(blind, data([covered('token', 5)], { version: '5' }), 'token')).toBe('clean');
    expect(standing(blind, data([covered('token', 5)], { version: '6' }), 'token')).toBe('changed');
  });

  it('is clean for a key whose owner chose their value, only while the cluster holds the version that answer named', () => {
    const chosen = keepMine(markConflicts(edited(), ['a'], '9'), 'a');
    expect(standing(chosen, data([text('a', 'ONE')], { version: '9' }))).toBe('clean');
    expect(standing(chosen, data([text('a', 'two')], { version: '10' }))).toBe('changed');
  });

  it('asks again for a key that was forced and is refused once more', () => {
    const chosen = keepMine(markConflicts(edited(), ['a'], '9'), 'a');
    const refused = markConflicts(chosen, ['a'], '10');
    expect(refused.items.get('a')).toMatchObject({ conflict: true, forced: false });
  });

  it('asks again for a key that was forced when the version moved, though the refusal did not name it: theirs was chosen over another version', () => {
    const chosen = keepMine(markConflicts(edited(), ['a'], '9'), 'a');
    expect(markConflicts(chosen, ['b'], '10').items.get('a')).toMatchObject({ conflict: true, forced: false });
    expect(markConflicts(chosen, ['b'], '9').items.get('a')).toMatchObject({ conflict: false, forced: true });
  });

  it('stops a save while a refused key is unanswered, and typing is no answer', () => {
    const blind = setValue(openKey(begin(), 'token', undefined), 'token', textContent('new'));
    const now = data([covered('token', 5)], { version: '9' });
    const refused = markConflicts(blind, ['token'], '9');
    expect(problemsOf(refused, now)).toMatchObject([{ id: 'token', kind: 'conflict' }]);
    expect(problemsOf(setValue(refused, 'token', textContent('newer')), now)).toMatchObject([{ id: 'token', kind: 'conflict' }]);
    expect(problemsOf(removeKey(refused, 'token', undefined), now)).toMatchObject([{ id: 'token', kind: 'conflict' }]);
    expect(problemsOf(keepMine(refused, 'token'), now)).toEqual([]);
  });

  it('asks about a key opened to be replaced with nothing typed yet, which no refusal can name', () => {
    const opened = openKey(edited(), 'token', undefined);
    const now = data([text('a', 'ONE'), covered('token', 5)], { version: '9' });
    const refused = markConflicts(opened, ['a'], '9');
    expect(problemsOf(setValue(refused, 'token', textContent('new')), now)).toContainEqual(expect.objectContaining({ id: 'token', kind: 'conflict' }));
    // A refusal at the version the draft already had says nothing of that key.
    expect(markConflicts(opened, ['a'], '5').items.get('token')).toMatchObject({ conflict: false });
  });

  it('takes another name for a key the person added as their answer to a name that was taken', () => {
    const { draft, id } = addKey(begin(), 'b', textContent('mine'));
    const refused = markConflicts(draft, ['b'], '9');
    expect(problemsOf(renameKey(refused, id, 'e'), CONFIG)).toEqual([]);
  });

  it('marks the keys the cluster refused, by the name they have in the cluster or the name they were given, and takes the version it holds', () => {
    let draft = edited();
    draft = renameKey(openKey(draft, 'b', textContent('two')), 'b', 'c');
    draft = addKey(draft, 'd', textContent('new')).draft;
    const marked = markConflicts(draft, ['a', 'c'], '12');
    expect(marked.version).toBe('12');
    expect([...marked.items.values()].map((item) => [item.id, item.conflict])).toEqual([['a', true], ['b', true], ['new:1', false]]);
    // choosing theirs over the cluster's clears it
    expect(keepMine(marked, 'a').items.get('a')).toMatchObject({ conflict: false, forced: true });
  });
});
