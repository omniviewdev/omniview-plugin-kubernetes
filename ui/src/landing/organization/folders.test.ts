import { describe, expect, it } from 'vitest';

import { bytesOf } from '../../saved/document';

import { addFolders, admit, change, createFolder, deleteFolder, documentOf, editFolder, EMPTY, FOLDER_LIMITS, memberships, moveFolder, operations, refusal, REFUSED, setMember, type FoldersV1, type Operation, type Patch } from './folders';
import { LIMITS } from './schema';
import { diskOf, type Disk } from './testing';

// The folders the person made (`folders.v1`): what a stored value is allowed to be before anything draws it or writes over it (its SHAPE), what the operations make of it, what binds the writer (the limits), and two windows over one disk: no page.

const ready = (value: unknown): FoldersV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.document;
};
const made = (operation: Operation, current: FoldersV1): FoldersV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};
const keys = (count: number): string[] => Array.from({ length: count }, (_, index) => `k${String(index)}`);
const folders = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `f${String(index)}`, name: `Folder ${String(index)}`, members: [] }));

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
  it('reads the folders it can in their order (the name as it is shown, the keys among the members once each) and keeps every item it cannot read where it was: no object, no id, a name with no text, no list of members, a second folder of one id', () => {
    const unread = ['broken', null, { id: 'x', name: 'No members' }, { id: '', name: 'No id', members: [] }, { id: 'y', name: ' \u202E ', members: [] }, { id: 'a', name: 'Same id', members: ['k3'] }];
    const stored = [{ id: 'a', name: '  Prod\u202Euction ', members: ['k1', 7, 'k1', 'k2'], color: 'blue' }, ...unread];
    const read = ready({ version: 1, folders: stored, home: { sections: [] } });
    expect(read.folders.map(({ id, name, members }) => [id, name, [...members]])).toEqual([['a', 'Production', ['k1', 'k2']]]);
    expect(documentOf(read)).toEqual({ version: 1, folders: stored, home: { sections: [] } });
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
  });

  it('reads a color of the avatars\' palette, an icon of the presets and `collapsed: true`, and anything else (a later build\'s, or the wrong type) as none, kept as it was', () => {
    const stored = [{ id: 'a', name: 'A', members: [], color: 'red', icon: 'shield', collapsed: true }, { id: 'b', name: 'B', members: [], color: 'teal', icon: 7, collapsed: 'yes' }, { id: 'c', name: 'C', members: [], color: ['red'], icon: 'rocket', collapsed: false }];
    const read = ready({ version: 1, folders: stored });
    expect(read.folders.map(({ color, icon, collapsed }) => [color, icon, collapsed])).toEqual([['red', 'shield', true], [undefined, undefined, undefined], [undefined, undefined, undefined]]);
    expect(documentOf(read)).toEqual({ version: 1, folders: stored });
    // The presets are the file's format: a folder saved with any of the eight reads back as it was, whatever the constants of the build say.
    const presets = ['folder', 'boxes', 'server', 'flask-conical', 'shield', 'globe', 'wrench', 'archive'];
    expect(ready({ version: 1, folders: presets.map((icon, index) => ({ id: `f${String(index)}`, name: icon, members: [], icon })) }).folders.map(({ icon }) => icon)).toEqual(presets);
  });

  it('reads the rules of a folder as the items it holds, in order, whatever they say (what cannot be evaluated is `rules.test.ts`\'s), and a `rules` that is not `{ mode: \'all\', items }` as unavailable as a whole, kept as it was', () => {
    const items = [{ field: 'platform', op: 'equals', value: 'EKS' }, { field: 'label.team', op: 'equals', value: 'x' }, 'odd'];
    const stored = [{ id: 'a', name: 'A', members: [], rules: { mode: 'all', items } }, { id: 'b', name: 'B', members: [] }, { id: 'c', name: 'C', members: [], rules: { mode: 'any', items: [] } }, { id: 'd', name: 'D', members: [], rules: { mode: 'all' } }, { id: 'e', name: 'E', members: [], rules: items }];
    const read = ready({ version: 1, folders: stored });
    expect(read.folders.map(({ rules }) => rules)).toEqual([items, [], undefined, undefined, undefined]);
    expect(documentOf(read)).toEqual({ version: 1, folders: stored });
  });

  it('fails closed on a later version and on what is not the shape of this version, and never reads a count or a size: past the limits it is shown as it is', () => {
    expect(admit({ version: 2, folders: 'garbage' })).toEqual({ kind: 'unreadable', why: 'newer' });
    for (const value of [null, [], 'text', {}, { version: 0, folders: [] }, { version: 1, folders: null }, { version: 1, folders: 'a' }, { version: 1, folders: {} }]) {
      expect(admit(value)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }

    expect(ready({ version: 1, folders: folders(FOLDER_LIMITS.folders + 5) }).folders).toHaveLength(FOLDER_LIMITS.folders + 5);
  });
});

describe('the operations', () => {
  it('creates a folder after the others, named as a tag is (one line, NFC, no control or bidirectional character, joiners kept) and holding the connection it is given, in one change; an empty name, one over 80 characters and one another folder has, whatever its case or how an accent is spelled, are refused', () => {
    const one = made(createFolder('f1', ' Pay\u202Ements \n team ', 'k1'), EMPTY);
    expect(documentOf(one)).toEqual({ version: 1, folders: [{ id: 'f1', name: 'Payments team', members: ['k1'] }] });
    const two = made(createFolder('f2', 'Cafe\u0301 👩\u200D💻'), one);
    expect(two.folders.map(({ name, members }) => [name, members.size])).toEqual([['Payments team', 1], ['Caf\u00E9 👩\u200D💻', 0]]);
    for (const name of ['', ' \u200B ', 'x'.repeat(81)]) {
      expect(createFolder('f3', name)(two)).toBe(REFUSED.name);
    }

    expect(made(createFolder('f3', 'x'.repeat(80)), two).folders).toHaveLength(3);
    for (const name of ['PAYMENTS  team', 'CAFÉ 👩\u200D💻']) {
      expect(createFolder('f3', name)(two)).toBe(REFUSED.duplicate);
    }

    expect(createFolder('f3', 'Fine', '')(two)).toBe(REFUSED.key);
    expect(createFolder('f3', 'Fine', 'k'.repeat(LIMITS.key + 1))(two)).toBe(REFUSED.key);
  });

  it('never writes a second folder with an id that is used: not of one it reads, and not of an item that failed admission', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: [] }, { id: 'bad' }] });
    expect(createFolder('f1', 'B')(start)).toBe(REFUSED.id);
    expect(createFolder('bad', 'B')(start)).toBe(REFUSED.id);
    expect(made(createFolder('f2', 'B'), start).stored).toHaveLength(3);
  });

  it('puts a connection in a folder after its members, or takes every copy of it out, changing that folder alone; it does nothing where it is so already and refuses a folder it does not read (not there, or failed admission) and a key a writer may not write', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1', 7, 'k2', 'k1'] }, { id: 'f2', name: 'B', members: [] }, { id: 'bad', name: 'Bad' }] });
    const after = (operation: Operation) => documentOf(made(operation, start));
    expect(after(setMember('f1', 'k3', true))).toMatchObject({ folders: [{ members: ['k1', 7, 'k2', 'k1', 'k3'] }, { members: [] }, { id: 'bad' }] });
    expect(after(setMember('f1', 'k1', false))).toMatchObject({ folders: [{ members: [7, 'k2'] }, { members: [] }, { id: 'bad' }] });
    expect(after(setMember('f2', 'k9', true))).toMatchObject({ folders: [{ members: ['k1', 7, 'k2', 'k1'] }, { members: ['k9'] }, { id: 'bad' }] });
    expect(setMember('f1', 'k2', true)(start)).toBe(start);
    expect(setMember('f2', 'k2', false)(start)).toBe(start);
    for (const id of ['nope', 'bad']) {
      expect(setMember(id, 'k1', true)(start)).toBe(REFUSED.folder);
    }

    expect(setMember('f2', '', true)(start)).toBe(REFUSED.key);
  });

  it('edits the fields it is given of one folder alone: the name (cleaned), a color and an icon (null: the default), and the members as the ones put in and the ones taken out; what else the folder holds (a later build\'s color or icon too) and every other item stay as they were; what changes nothing is the document itself', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1', 7, 'k2', 'k1'], rules: { mode: 'all' } }, { id: 'f2', name: 'B', members: [] }, { id: 'bad' }] });
    const after = (patch: Patch, from = start) => documentOf(made(editFolder('f1', patch), from));
    const both = after({ name: ' Pay\u202Ements ', color: 'red', icon: 'shield', add: ['k3', 'k4', 'k3', 'k1'], remove: ['k2'] });
    expect(both).toEqual({ version: 1, folders: [{ id: 'f1', name: 'Payments', members: ['k1', 7, 'k1', 'k3', 'k4'], rules: { mode: 'all' }, color: 'red', icon: 'shield' }, { id: 'f2', name: 'B', members: [] }, { id: 'bad' }] });
    expect(after({ remove: ['k1'] })).toMatchObject({ folders: [{ name: 'A', members: [7, 'k2'] }, { members: [] }, { id: 'bad' }] });
    expect(Object.keys((after({ color: null, icon: null }, ready(both)).folders as object[])[0] ?? {})).toEqual(['id', 'name', 'members', 'rules']);
    for (const patch of [{}, { name: 'A' }, { add: ['k1'] }, { remove: ['nope'] }]) {
      expect(editFolder('f1', patch)(start)).toBe(start);
    }
    const later = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: [], color: 'teal', icon: 'rocket' }] });
    for (const [patch, written] of [[{ name: 'X' }, { name: 'X' }], [{ color: 'red' }, { color: 'red' }], [{ icon: 'globe' }, { icon: 'globe' }]] as const) {
      expect(after(patch, later)).toEqual({ version: 1, folders: [{ id: 'f1', name: 'A', members: [], color: 'teal', icon: 'rocket', ...written }] });
    }
  });

  it('puts rules in and takes them out as sets, on the rules as they are NOW: a rule is in once, taking one out takes its twins (the same JSON) and no other, an item it cannot read stays unless it is named, and what else `rules` holds stays; what changes nothing is the document itself', () => {
    const eks = { field: 'platform', op: 'equals', value: 'EKS' };
    const gke = { ...eks, value: 'GKE' };
    const later = { field: 'label.team', op: 'equals', value: 'x' };
    const odd = { ...eks, caseSensitive: true };
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: [], rules: { mode: 'all', items: [eks, later, odd], note: 'kept' } }] });
    const rules = (patch: Patch['rules'], from = start) => (documentOf(made(editFolder('f1', { rules: patch }), from)).folders as Array<{ rules?: unknown }>)[0]?.rules;
    const kept = (items: unknown[]) => ({ mode: 'all', items, note: 'kept' });
    expect(rules({ add: [gke, gke, eks] })).toEqual(kept([eks, later, odd, gke]));
    expect(rules({ remove: [{ ...eks }], add: [gke] })).toEqual(kept([later, odd, gke]));
    // What another window put in meanwhile stays when a change made on the rules this one saw is applied after it.
    const eu = { field: 'region', op: 'contains', value: 'eu-' };
    expect(rules({ remove: [eks], add: [gke] }, made(editFolder('f1', { rules: { add: [eu] } }), start))).toEqual(kept([later, odd, eu, gke]));
    expect(rules({ remove: [eks, later, odd] })).toEqual(kept([]));
    for (const patch of [{}, { add: [eks] }, { remove: [gke] }]) {
      expect(editFolder('f1', { rules: patch })(start)).toBe(start);
    }
  });

  it('refuses a rule a writer may not write (a field or an operator the lists do not have, an operator or a value its field does not have, no value, a value over 64 characters, a key beyond those three) and any change of rules where `rules` is unavailable as a whole, which stays as it is while the rest of the folder can be edited', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: [] }, { id: 'f2', name: 'B', members: [], rules: { mode: 'any', items: [] } }] });
    const ok = { field: 'region', op: 'not-equals', value: 'x'.repeat(FOLDER_LIMITS.value) };
    const first = made(editFolder('f1', { rules: { add: [ok] } }), start);
    expect([first.folders[0]?.rules, (documentOf(first).folders as Array<{ rules?: unknown }>)[0]?.rules]).toEqual([[ok], { mode: 'all', items: [ok] }]);
    expect(editFolder('f1', { rules: {} })(start)).toBe(start);
    for (const bad of [{ ...ok, field: 'label.team' }, { ...ok, op: 'regex' }, { ...ok, value: '' }, { ...ok, value: 'x'.repeat(FOLDER_LIMITS.value + 1) }, { ...ok, field: 'status' }, { field: 'status', op: 'contains', value: 'connected' }, { ...ok, caseSensitive: true }, { field: 'region', op: 'equals' }, 'rule']) {
      expect(editFolder('f1', { rules: { add: [bad] } })(start)).toBe(REFUSED.rule);
    }

    expect(editFolder('f2', { rules: { add: [ok] } })(start)).toBe(REFUSED.locked);
    expect(documentOf(made(editFolder('f2', { name: 'C' }), start))).toMatchObject({ folders: [{}, { name: 'C', rules: { mode: 'any', items: [] } }] });
  });

  it('refuses an edit of a folder it does not read (not there, or failed admission), a name with no text, over 80 characters or one another folder has (its own, in another case, is fine), and a key a writer may not write', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: [] }, { id: 'f2', name: 'B', members: [] }, { id: 'bad', name: 'Bad' }] });
    for (const id of ['nope', 'bad']) {
      expect(editFolder(id, { color: 'red' })(start)).toBe(REFUSED.folder);
    }

    for (const name of ['', ' \u200B ', 'x'.repeat(81)]) {
      expect(editFolder('f1', { name })(start)).toBe(REFUSED.name);
    }

    expect(editFolder('f1', { name: 'b' })(start)).toBe(REFUSED.duplicate);
    expect(made(editFolder('f1', { name: 'a' }), start).folders[0]?.name).toBe('a');
    for (const key of ['', 'k'.repeat(LIMITS.key + 1)]) {
      expect(editFolder('f1', { add: [key] })(start)).toBe(REFUSED.key);
    }
  });

  it('takes one folder out and no other item, and is nothing to do for one that is not there (taken out already, or failed admission)', () => {
    const start = ready({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1'] }, 'broken', { id: 'f2', name: 'B', members: ['k1'] }, { id: 'bad' }] });
    const after = made(deleteFolder('f1'), start);
    expect(documentOf(after)).toEqual({ version: 1, folders: ['broken', { id: 'f2', name: 'B', members: ['k1'] }, { id: 'bad' }] });
    for (const id of ['f1', 'bad']) {
      expect(deleteFolder(id)(after)).toBe(after);
    }
  });

  it('puts a folder on the other side of the folder the person saw beside it and moves no other item: what this build cannot read and every member it does not know keep their order; a folder that is there already, one that is not there, and itself are nothing to do', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), members: [] }));
    const start = ready({ version: 1, folders: [a, 'broken', b, { id: 'bad' }, c], later: { kept: true } });
    const moved = (id: string, way: 'up' | 'down', next: string) => documentOf(made(moveFolder(id, way, next), start));
    expect(moved('c', 'up', 'b')).toEqual({ version: 1, folders: [a, 'broken', c, b, { id: 'bad' }], later: { kept: true } });
    expect(moved('a', 'down', 'b').folders).toEqual(['broken', b, a, { id: 'bad' }, c]);
    // Past a folder that is not next to it (the order changed since the person saw it): it goes past that folder, and no other folder moves.
    expect(moved('a', 'down', 'c').folders).toEqual(['broken', b, { id: 'bad' }, c, a]);
    for (const [id, way, next] of [['a', 'up', 'b'], ['c', 'down', 'b'], ['zz', 'up', 'b'], ['zz', 'down', 'b'], ['c', 'up', 'zz'], ['c', 'up', 'bad'], ['c', 'up', 'c']] as const) {
      expect(moveFolder(id, way, next)(start)).toBe(start);
    }
  });

  it('returns every member it does not know unchanged, at the depth it was found, and every item that is not a key or a folder where it was, through every operation there is', () => {
    const first = { id: 'f1', name: ' Production ', members: ['a', 7, null], color: 'blue', rules: { mode: 'all', items: [{ field: 'platform', value: null }] } };
    const unknown = { identities: { a: { tags: ['prod', 'ünï€ode ☃'], note: 'say "hello" \\ back' } }, home: { sections: [{ id: 'connections', collapsed: false }] }, deep: [[[{ a: [1, 2, { b: null }] }]]], number: 1.5, flag: false, nothing: null };
    const ruled = { id: 'f4', name: 'Ruled', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS', caseSensitive: true }, { field: 'tag', op: 'equals', value: 7 }], note: 'kept' } };
    const rest = ['broken', { id: 'f2' }, ruled];
    const cases: Record<string, ReadonlyArray<readonly [Operation, readonly unknown[]]>> = {
      createFolder: [[createFolder('f3', 'New', 'b'), [first, ...rest, { id: 'f3', name: 'New', members: ['b'] }]]],
      setMember: [
        [setMember('f1', 'b', true), [{ ...first, members: ['a', 7, null, 'b'] }, ...rest]],
        [setMember('f1', 'a', false), [{ ...first, members: [7, null] }, ...rest]],
        [setMember('f1', 'a', true), [first, ...rest]],
      ],
      editFolder: [
        [editFolder('f1', { name: 'Renamed', color: 'red', icon: 'shield', add: ['b'], remove: ['a'] }), [{ ...first, name: 'Renamed', color: 'red', icon: 'shield', members: [7, null, 'b'] }, ...rest]],
        [editFolder('f1', { color: null }), [{ id: 'f1', name: first.name, members: ['a', 7, null], rules: first.rules }, ...rest]],
        [editFolder('f1', { collapsed: true }), [{ ...first, collapsed: true }, ...rest]],
        [editFolder('f4', { rules: { remove: [ruled.rules.items[0]], add: [{ field: 'region', op: 'contains', value: 'eu' }] } }), [first, 'broken', { id: 'f2' }, { ...ruled, rules: { ...ruled.rules, items: [ruled.rules.items[1], { field: 'region', op: 'contains', value: 'eu' }] } }]],
      ],
      deleteFolder: [[deleteFolder('f1'), rest]],
      moveFolder: [[moveFolder('f1', 'down', 'f4'), ['broken', { id: 'f2' }, ruled, first]]],
      // A folder named like one that is there (without regard to case) is not added and adds nothing to it; the folders made are whole, after the ones there, in order.
      addFolders: [
        [addFolders([{ id: 'f5', name: 'Added', members: ['b', 'b'], color: 'red', icon: 'shield', collapsed: true, rules: [{ field: 'tag', op: 'equals', value: 'prod' }, { field: 'status', op: 'equals', value: 'not connected' }, { field: 'name', op: 'contains', value: 'eu' }] }, { id: 'f8', name: 'ADDED', members: ['c'] }, { id: 'f6', name: 'production', members: ['c'] }, { id: 'f7', name: 'Plain', members: [] }]), [first, ...rest, { id: 'f5', name: 'Added', members: ['b'], color: 'red', icon: 'shield', collapsed: true, rules: { mode: 'all', items: [{ field: 'tag', op: 'equals', value: 'prod' }, { field: 'status', op: 'equals', value: 'not connected' }, { field: 'name', op: 'contains', value: 'eu' }] } }, { id: 'f7', name: 'Plain', members: [] }]],
        [addFolders([{ id: 'f6', name: 'PRODUCTION', members: ['c'] }]), [first, ...rest]],
      ],
    };

    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, written] of samples) {
        const json = JSON.parse(JSON.stringify(documentOf(made(operation, ready({ version: 1, folders: [first, ...rest], ...unknown }))))) as unknown;
        expect(json).toStrictEqual({ version: 1, folders: written, ...unknown });
      }
    }
  });
});

describe('the limits bind the writer', () => {
  it('refuses a folder past 32 and a connection past 1,024 in all the folders together, and allows the one that reaches each; past a limit already (another tool took it there) what grows neither is allowed, so that a person can take things out', () => {
    expect([FOLDER_LIMITS.folders, FOLDER_LIMITS.members, FOLDER_LIMITS.name, LIMITS.key]).toEqual([32, 1_024, 80, 96]);
    const almost = ready({ version: 1, folders: folders(FOLDER_LIMITS.folders - 1) });
    const full = made(createFolder('last', 'Last'), almost);
    expect(refusal(almost, full)).toBeUndefined();
    expect(refusal(full, made(createFolder('more', 'More'), full))).toBe(REFUSED.folders);
    const past = ready({ version: 1, folders: folders(FOLDER_LIMITS.folders + 5) });
    expect(refusal(past, made(setMember('f1', 'a', true), past))).toBeUndefined();
    expect(refusal(past, made(createFolder('more', 'More'), past))).toBe(REFUSED.folders);

    // One cap for all the folders: 1,022 in one and one in another is 1,023; the next reaches the cap, and the one after is refused whichever folder it goes in, by whichever operation, and a connection that is in another folder already counts again.
    const near = ready({ version: 1, folders: [{ id: 'a', name: 'A', members: keys(FOLDER_LIMITS.members - 2) }, { id: 'b', name: 'B', members: ['x'] }] });
    const reached = made(setMember('b', 'y', true), near);
    expect(memberships(reached)).toBe(FOLDER_LIMITS.members);
    expect(refusal(near, reached)).toBeUndefined();
    expect(refusal(reached, made(setMember('a', 'more', true), reached))).toBe(REFUSED.members);
    expect(refusal(reached, made(createFolder('c', 'C', 'z'), reached))).toBe(REFUSED.members);
    expect(refusal(reached, made(editFolder('a', { add: ['x'] }), reached))).toBe(REFUSED.members);
    expect([addFolders([{ id: 'z', name: 'Z', members: ['k'.repeat(LIMITS.key + 1)] }])(near), refusal(reached, made(addFolders([{ id: 'z', name: 'Z', members: ['x'] }]), reached))]).toEqual([REFUSED.key, REFUSED.members]);
    const over = ready({ version: 1, folders: [{ id: 'a', name: 'A', members: keys(FOLDER_LIMITS.members + 6) }] });
    expect(refusal(over, made(setMember('a', 'k0', false), over))).toBeUndefined();
    expect(refusal(over, made(setMember('a', 'more', true), over))).toBe(REFUSED.members);
  });

  it('refuses a ninth rule of a folder and allows the eighth; past the limit already (another tool took it there) what makes it no larger is allowed, so that a person can take rules out; the limit is for each folder', () => {
    const rule = (value: string) => ({ field: 'region', op: 'equals', value });
    const list = (count: number) => ({ mode: 'all', items: Array.from({ length: count }, (_, index) => rule(`r${String(index)}`)) });
    const almost = ready({ version: 1, folders: [{ id: 'a', name: 'A', members: [], rules: list(FOLDER_LIMITS.rules - 1) }, { id: 'b', name: 'B', members: [], rules: list(FOLDER_LIMITS.rules) }] });
    const full = made(editFolder('a', { rules: { add: [rule('last')] } }), almost);
    expect([FOLDER_LIMITS.rules, FOLDER_LIMITS.value]).toEqual([8, 64]);
    expect(refusal(almost, full)).toBeUndefined();
    expect(refusal(full, made(editFolder('a', { rules: { add: [rule('more')] } }), full))).toBe(REFUSED.rules);
    const over = ready({ version: 1, folders: [{ id: 'a', name: 'A', members: [], rules: list(FOLDER_LIMITS.rules + 3) }] });
    expect(refusal(over, made(editFolder('a', { rules: { remove: [rule('r0')] } }), over))).toBeUndefined();
    expect(refusal(over, made(editFolder('a', { rules: { add: [rule('more')] } }), over))).toBe(REFUSED.rules);
  });

  it('keeps the document this build writes far under the cap, whatever the folders: the worst case, derived from the limits, is at most 85% of it', () => {
    // 32 folders named with the dearest text a writer can write (a euro sign: three bytes a character; a control character is cleaned away), an id of 24 digits, the 1,024 memberships of the longest keys spread over all of them, and 8 rules in each of the longest field and operator, with a value of 64 euro signs.
    const members = Array.from({ length: FOLDER_LIMITS.members }, (_, index) => String(index).padStart(LIMITS.key, 'k'));
    const each = FOLDER_LIMITS.members / FOLDER_LIMITS.folders;
    const rules = { mode: 'all', items: Array.from({ length: FOLDER_LIMITS.rules }, () => ({ field: 'platform', op: 'not-contains', value: '€'.repeat(FOLDER_LIMITS.value) })) };
    const worst = ready({ version: 1, folders: Array.from({ length: FOLDER_LIMITS.folders }, (_, index) => ({ id: String(index).padStart(24, 'f'), name: '€'.repeat(FOLDER_LIMITS.name), members: members.slice(index * each, (index + 1) * each), color: 'purple', icon: 'flask-conical', rules })) });
    expect(memberships(worst)).toBe(FOLDER_LIMITS.members);
    // Besides its text a folder is at most 80 bytes of keys and punctuation, its `rules` 34 (the comma and `"rules":{"mode":"all","items":[]}`), and a rule 52 around its value.
    const derived = FOLDER_LIMITS.folders * (24 + FOLDER_LIMITS.name * 3 + 80 + 34 + FOLDER_LIMITS.rules * (52 + FOLDER_LIMITS.value * 3)) + FOLDER_LIMITS.members * (LIMITS.key + 3);
    expect(bytesOf(documentOf(worst))).toBeLessThanOrEqual(derived);
    expect(derived).toBeLessThanOrEqual(0.85 * LIMITS.bytes);
  });
});

describe('two windows over one disk', () => {
  it('keep both of two connections put in one folder at the same moment', async () => {
    const disk = diskOf({ version: 1, folders: [{ id: 'f1', name: 'A', members: [] }] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, setMember('f1', 'k1', true)), change(b, setMember('f1', 'k2', true))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1', 'k2'] }] });
  });

  it('keep what two windows change of one folder at the same moment, field by field: the members one put in and the other took out, the color of one and the name of the other', async () => {
    const disk = diskOf({ version: 1, folders: [{ id: 'f1', name: 'A', members: ['k1', 'k2'] }] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, editFolder('f1', { add: ['k3'], color: 'red' })), change(b, editFolder('f1', { remove: ['k1'], name: 'B' }))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, folders: [{ id: 'f1', name: 'B', members: ['k2', 'k3'], color: 'red' }] });
  });

  it('make one folder of one name made at the same moment: the second is refused', async () => {
    const disk = diskOf();
    const [a, b] = await twoWindows(disk);
    const answers = await Promise.all([change(a, createFolder('x1', 'Production')), change(b, createFolder('x2', 'production'))]);
    expect(answers.filter((answer) => answer === undefined)).toHaveLength(1);
    expect(answers).toContain(REFUSED.duplicate);
    expect([...JSON.stringify(disk.stored()).matchAll(/"name"/g)]).toHaveLength(1);
  });

  it('make one move made at the same moment in two windows once, wherever the folder is by then, and bring nothing back: a move past a folder another window took out is nothing to do', async () => {
    const [f0, f1, f2] = folders(3);
    const disk = diskOf({ version: 1, folders: [f0, f1, f2] });
    const [a, b] = await twoWindows(disk);
    expect(await Promise.all([change(a, moveFolder('f0', 'down', 'f1')), change(b, moveFolder('f0', 'down', 'f1'))])).toEqual([undefined, undefined]);
    expect(disk.stored()).toEqual({ version: 1, folders: [f1, f0, f2] });
    disk.plant({ version: 1, folders: [f0, f2] });
    expect(await change(a, moveFolder('f0', 'up', 'f1'))).toBeUndefined();
    expect(disk.writes()).toBe(2);
  });

  it('do not bring back a folder another window took out: a connection put in it and an edit of it are refused, nothing is written, and taking it out again is nothing to do', async () => {
    const disk = diskOf({ version: 1, folders: [{ id: 'f1', name: 'A', members: [] }] });
    const [a] = await twoWindows(disk);
    disk.plant({ version: 1, folders: [] });
    expect(await change(a, setMember('f1', 'k1', true))).toBe(REFUSED.folder);
    expect(await change(a, editFolder('f1', { name: 'Back', add: ['k1'] }))).toBe(REFUSED.folder);
    expect(await change(a, deleteFolder('f1'))).toBeUndefined();
    expect(disk.writes()).toBe(1);
    expect(disk.stored()).toEqual({ version: 1, folders: [] });
  });
});
