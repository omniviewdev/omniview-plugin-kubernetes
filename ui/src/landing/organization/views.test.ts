import { describe, expect, it } from 'vitest';

import { CAPTURED, placeOf } from '../place';
import { queryOf } from '../query';

import { bytesOf, LIMITS } from './schema';
import { diskOf, type Disk } from './testing';
import { admit, change, deleteView, documentOf, EMPTY, moveView, operations, refusal, REFUSED, renameView, replaceView, saveView, VIEW_LIMITS, type Operation, type ViewsV1 } from './views';

// The views the person saved (`views.v1`): what a stored value is allowed to be before anything draws it or writes over it (its SHAPE), what the operations make of it, what binds the writer (the limits), and two windows over one disk: no page.

const ready = (value: unknown): ViewsV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.document;
};
const made = (operation: Operation, current: ViewsV1): ViewsV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};
const views = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `v${String(index)}`, name: `View ${String(index)}` }));
const page = { state: 'attention', folder: 'f1', search: 'prod', platform: 'EKS', region: 'us-east-1', presentation: 'cards', sort: 'status:descending' };

/** Two windows over one disk, each having read it. */
async function twoWindows(disk: Disk) {
  const windows = [disk.window(), disk.window()] as const;
  for (const window of windows) {
    window.subscribe(() => undefined);
    await window.refresh();
  }

  return windows;
}

describe('admission of what the store holds', () => {
  it('reads the views it can in their order (the name as it is shown, only the members the route has a name for and that hold text) and keeps every item it cannot read where it was: no object, no id, a name with no text, a second view of one id', () => {
    const unread = ['broken', null, { id: 'x' }, { id: '', name: 'No id' }, { id: 'y', name: ' \u202E ' }, { id: 'a', name: 'Same id', state: 'connected' }];
    const stored = [{ id: 'a', name: '  EKS\u202E attention ', state: 'attention', search: 'prod', platform: 'EKS', region: 5, sort: '', later: 'kept' }, ...unread];
    const read = ready({ version: 1, views: stored, home: { sections: [] } });
    expect(read.views.map(({ id, name, params }) => [id, name, params])).toEqual([['a', 'EKS attention', { state: 'attention', search: 'prod', platform: 'EKS' }]]);
    expect(documentOf(read)).toEqual({ version: 1, views: stored, home: { sections: [] } });
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
  });

  it('fails closed on a later version and on what is not the shape of this version, and never reads a count or a size: past the limits it is shown as it is', () => {
    expect(admit({ version: 2, views: 'garbage' })).toEqual({ kind: 'unreadable', why: 'newer' });
    for (const value of [null, [], 'text', {}, { version: 0, views: [] }, { version: 1, views: null }, { version: 1, views: {} }]) {
      expect(admit(value)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }

    expect(ready({ version: 1, views: [{ id: 'long', name: 'Long', search: 'x'.repeat(VIEW_LIMITS.value + 5) }, ...views(VIEW_LIMITS.views + 5)] }).views).toHaveLength(VIEW_LIMITS.views + 6);
  });
});

describe('the operations', () => {
  it('saves the page\'s parameters as a view after the others, named as a folder is (one line, NFC, no control or bidirectional character) and holding only the members the route has a name for; an empty name, one over 80 characters, one another view has whatever its case, a member over 128 characters (said by the filter\'s name) and an id that is used (also by an item that failed admission) are refused', () => {
    const one = made(saveView('v1', ' EKS\u202E \n attention ', { ...page, view: 'ignored', other: 'x', state: '' }), EMPTY);
    expect(documentOf(one)).toEqual({ version: 1, views: [{ id: 'v1', name: 'EKS attention', folder: 'f1', search: 'prod', platform: 'EKS', region: 'us-east-1', presentation: 'cards', sort: 'status:descending' }] });
    const two = made(saveView('v2', 'Plain', {}), one);
    expect(two.views.map(({ id, params }) => [id, Object.keys(params).length])).toEqual([['v1', 6], ['v2', 0]]);
    for (const name of ['', ' \u200B ', 'x'.repeat(VIEW_LIMITS.name + 1)]) {
      expect(saveView('v3', name, {})(two)).toBe(REFUSED.name);
    }

    expect(made(saveView('v3', 'x'.repeat(VIEW_LIMITS.name), {}), two).views).toHaveLength(3);
    expect(saveView('v3', 'EKS  ATTENTION', {})(two)).toBe(REFUSED.duplicate);
    for (const [name, called] of [['search', 'The search'], ['platform', 'The platform filter'], ['region', 'The region filter']] as const) {
      expect(saveView('v3', 'Fine', { [name]: 'x'.repeat(VIEW_LIMITS.value + 1) })(two)).toBe(`${called} is longer than 128 characters. Shorten it to save this page as a view.`);
    }
    expect(made(saveView('v3', 'Fine', { search: 'x'.repeat(VIEW_LIMITS.value) }), two).views).toHaveLength(3);
    const start = ready({ version: 1, views: [{ id: 'v1', name: 'A' }, { id: 'bad' }] });
    for (const id of ['v1', 'bad']) {
      expect(saveView(id, 'B', {})(start)).toBe(REFUSED.id);
    }
  });

  it('keeps a search of the token syntax as it was typed, to the last of its 128 characters (quotes, a minus, colons and an accent are plain text to the store), and the page\'s route reads the same terms back from it; one character more is refused', () => {
    const typed = `${'platform:eks -region:us-east-1 tag:"team é" foo:bar "east coast" '}${'x'.repeat(63)}`;
    expect(typed).toHaveLength(VIEW_LIMITS.value);
    const saved = made(saveView('v1', 'Typed', { search: typed }), EMPTY);
    expect(documentOf(saved)).toEqual({ version: 1, views: [{ id: 'v1', name: 'Typed', search: typed }] });
    expect(placeOf(saved.views[0].params).query).toBe(typed);
    expect(queryOf(typed).tokens.map(({ rule }) => rule.value)).toEqual(['eks', 'us-east-1', 'team é']);
    expect(saveView('v2', 'Longer', { search: `${typed}x` })(EMPTY)).toBe('The search is longer than 128 characters. Shorten it to save this page as a view.');
  });

  it('writes the name of a view alone (cleaned): its own name in another case is fine, another view\'s is not, the same name is nothing to do, and a view it does not read (not there, or failed admission) is refused', () => {
    const start = ready({ version: 1, views: [{ id: 'v1', name: 'A', search: 'x', later: 1 }, { id: 'v2', name: 'B' }, { id: 'bad' }] });
    expect(documentOf(made(renameView('v1', ' Pay\u202Ements '), start))).toEqual({ version: 1, views: [{ id: 'v1', name: 'Payments', search: 'x', later: 1 }, { id: 'v2', name: 'B' }, { id: 'bad' }] });
    expect(made(renameView('v1', 'a'), start).views[0]?.name).toBe('a');
    expect(renameView('v1', 'b')(start)).toBe(REFUSED.duplicate);
    for (const name of ['', 'x'.repeat(VIEW_LIMITS.name + 1)]) {
      expect(renameView('v1', name)(start)).toBe(REFUSED.name);
    }

    expect(renameView('v1', ' A ')(start)).toBe(start);
    for (const id of ['nope', 'bad']) {
      expect(renameView(id, 'C')(start)).toBe(REFUSED.view);
    }
  });

  it('writes the page\'s parameters over the ones a view holds, all the members the route has a name for (one the page no longer has is taken out) and none of the rest: its name, its id and what a later build added stay; a member over 128 characters and a view it does not read are refused, and what changes nothing is the document itself', () => {
    const start = ready({ version: 1, views: [{ id: 'v1', name: 'A', state: 'connected', sort: 'name:descending', search: 5, later: { a: [1] } }, { id: 'v2', name: 'B', state: 'recent' }, { id: 'bad' }] });
    const next = made(replaceView('v1', { folder: 'f1', search: 'prod', view: 'ignored' }), start);
    expect(documentOf(next)).toEqual({ version: 1, views: [{ id: 'v1', name: 'A', later: { a: [1] }, folder: 'f1', search: 'prod' }, { id: 'v2', name: 'B', state: 'recent' }, { id: 'bad' }] });
    expect(next.views[0]?.params).toEqual({ folder: 'f1', search: 'prod' });
    expect(replaceView('v1', { search: 'x'.repeat(VIEW_LIMITS.value + 1) })(start)).toBe('The search is longer than 128 characters. Shorten it to save this page as a view.');
    for (const id of ['nope', 'bad']) {
      expect(replaceView(id, {})(start)).toBe(REFUSED.view);
    }

    const same = ready({ version: 1, views: [{ id: 'v1', name: 'A', state: 'connected' }] });
    expect(replaceView('v1', { state: 'connected' })(same)).toBe(same);
  });

  it('puts a view on the other side of the view the person saw beside it and moves no other item (what it cannot read keeps its order); one that is there already, one that is not there and itself are nothing to do', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), search: id }));
    const start = ready({ version: 1, views: [a, 'broken', b, { id: 'bad' }, c] });
    expect(documentOf(made(moveView('c', 'up', 'a'), start)).views).toEqual([c, a, 'broken', b, { id: 'bad' }]);
    expect(documentOf(made(moveView('a', 'down', 'b'), start)).views).toEqual(['broken', b, a, { id: 'bad' }, c]);
    for (const [id, way, next] of [['a', 'up', 'b'], ['c', 'down', 'b'], ['zz', 'up', 'b'], ['zz', 'down', 'b'], ['c', 'up', 'zz'], ['c', 'up', 'bad'], ['c', 'up', 'c']] as const) {
      expect(moveView(id, way, next)(start)).toBe(start);
    }
  });

  it('returns every member it does not know unchanged, at the depth it was found, and every item that is not a view where it was, through every operation there is', () => {
    const first = { id: 'v1', name: ' EKS ', state: 'attention', later: { deep: [[{ a: null }]] } };
    const unknown = { home: { sections: [{ id: 'connections', collapsed: false }] }, deep: [[[{ a: [1, 2, { b: null }] }]]], number: 1.5, flag: false, nothing: null };
    const rest = ['broken', { id: 'v2' }, { id: 'v3', name: 'Other', search: 'x', later: 7 }];
    const cases: Record<string, ReadonlyArray<readonly [Operation, readonly unknown[]]>> = {
      saveView: [[saveView('v4', 'New', { state: 'connected' }), [first, ...rest, { id: 'v4', name: 'New', state: 'connected' }]]],
      renameView: [[renameView('v1', 'Renamed'), [{ ...first, name: 'Renamed' }, ...rest]]],
      replaceView: [[replaceView('v3', { platform: 'EKS' }), [first, 'broken', { id: 'v2' }, { id: 'v3', name: 'Other', later: 7, platform: 'EKS' }]]],
      deleteView: [[deleteView('v1'), rest]],
      moveView: [[moveView('v1', 'down', 'v3'), ['broken', { id: 'v2' }, rest[2], first]]],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, written] of samples) {
        const json = JSON.parse(JSON.stringify(documentOf(made(operation, ready({ version: 1, views: [first, ...rest], ...unknown }))))) as unknown;
        expect(json).toStrictEqual({ version: 1, views: written, ...unknown });
      }
    }
  });
});

describe('the limits bind the writer', () => {
  it('refuses a view past 32 and allows the one that reaches it; past it already (another tool took it there) what grows nothing is allowed, so that a person can take views out', () => {
    expect([VIEW_LIMITS.views, VIEW_LIMITS.name, VIEW_LIMITS.value]).toEqual([32, 80, 128]);
    const almost = ready({ version: 1, views: views(VIEW_LIMITS.views - 1) });
    const full = made(saveView('last', 'Last', {}), almost);
    expect(refusal(almost, full)).toBeUndefined();
    expect(refusal(full, made(saveView('more', 'More', {}), full))).toBe(REFUSED.views);
    const past = ready({ version: 1, views: views(VIEW_LIMITS.views + 5) });
    expect(refusal(past, made(deleteView('v1'), past))).toBeUndefined();
    expect(refusal(past, made(saveView('more', 'More', {}), past))).toBe(REFUSED.views);
  });

  it('keeps the document this build writes far under the cap, whatever the views: the worst case, written by the operations, is at most what the limits derive, counting what JSON escapes, and that is at most 85% of the cap', () => {
    // 32 views named with the dearest text a writer can write (a euro sign: three bytes a character; a control character is cleaned from a name) with every member of the route as long as it may be, of the dearest text JSON has: a control character is escaped as six bytes (`\u0001`), as a lone surrogate is.
    const long = '\u0001'.repeat(VIEW_LIMITS.value);
    expect(bytesOf(long)).toBe(VIEW_LIMITS.value * 6 + 2);
    const members = Object.fromEntries(CAPTURED.map((name) => [name, long]));
    const worst = Array.from({ length: VIEW_LIMITS.views }).reduce<ViewsV1>((current, _, index) => made(saveView(String(index).padStart(24, 'f'), `${'€'.repeat(VIEW_LIMITS.name - 2)}${String(index).padStart(2, '0')}`, members), current), EMPTY);
    expect(worst.views).toHaveLength(VIEW_LIMITS.views);
    // Besides its text a view is its id (24), at most 20 bytes of keys and punctuation for each of its members and the two of the id and the name, and 30 of braces and commas.
    const derived = VIEW_LIMITS.views * (24 + VIEW_LIMITS.name * 3 + CAPTURED.length * VIEW_LIMITS.value * 6 + 20 * (CAPTURED.length + 2) + 30);
    expect(bytesOf(documentOf(worst))).toBeLessThanOrEqual(derived);
    expect(derived).toBeLessThanOrEqual(0.85 * LIMITS.bytes);
  });
});

describe('two windows over one disk', () => {
  it('keep what two windows change of one view at the same moment, field by field (the name of one, the page\'s parameters of the other), and do not bring back a view another window took out: a rename and a replace of it are refused and nothing is written', async () => {
    const disk = diskOf({ version: 1, views: [{ id: 'v1', name: 'A', state: 'connected' }] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, renameView('v1', 'B')), change(b, replaceView('v1', { search: 'prod' }))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, views: [{ id: 'v1', name: 'B', search: 'prod' }] });
    disk.plant({ version: 1, views: [] });
    const writes = disk.writes();
    expect(await change(a, renameView('v1', 'Back'))).toBe(REFUSED.view);
    expect(await change(a, replaceView('v1', {}))).toBe(REFUSED.view);
    expect(await change(a, deleteView('v1'))).toBeUndefined();
    expect(disk.writes()).toBe(writes);
  });
});
