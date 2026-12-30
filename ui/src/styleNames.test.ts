import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const root = import.meta.dirname;
type Sheet = { readonly scattered: readonly string[]; /** What a class takes from others by `composes`. */ readonly takes: ReadonlyMap<string, readonly string[]> };
/** The classes whose rules stand in more than one place of a sheet. Rules of a class that follow each other are one place, and those under a condition count for none. */
function readSheet(sheet: string): Sheet {
  const open: string[] = [], places = new Map<string, number>(), takes = new Map<string, readonly string[]>();
  let last = '';
  for (const [, before = '', mark] of sheet.replaceAll(/\/\*[^]*?\*\//g, '').matchAll(/([^{};]*)([{};])/g)) {
    const text = before.trim();
    const taken = /^composes:\s*([^]+)$/.exec(text)?.[1], owner = /^\.([\w-]+)$/.exec(open.at(-1) ?? '')?.[1];
    // One with `from` takes the class of another sheet.
    if (taken && owner && !/\sfrom\s/.test(taken)) takes.set(owner, [...takes.get(owner) ?? [], ...taken.split(/\s+/)]);
    if (mark === '}') open.pop();
    if (mark !== '{') continue;
    if (!text.startsWith('@') && !open.some(rule => /^@(?:media|container|supports)/.test(rule))) {
      const names = new Set([...text.matchAll(/(?:^|,)\s*\.([\w-]+)(?:\[[^\]]*\]|::?[\w-]+(?:\([^)]*\))?)*\s*(?=,|$)/g)].map(([, name = '']) => name));
      for (const name of names) if (!new RegExp(`\\.${name}(?![\\w-])`).test(last)) places.set(name, (places.get(name) ?? 0) + 1);
      // What a rule is not for, or only looks for, does not make it one of the class.
      last = text.replaceAll(/:(?:not|has)\([^)]*\)/g, '');
    }
    open.push(text);
  }
  return { scattered: [...places].filter(([, count]) => count > 1).map(([name]) => name), takes };
}
/** The sheets that a file draws with, and the classes it names of each. */
function usesOf(file: string, code: string): readonly { readonly sheet: string; readonly names: ReadonlySet<string> }[] {
  return [...code.matchAll(/^import (\w+) from '([^']+\.module\.css)';/gm)].map(([, given = '', from = '']) => ({
    sheet: path.join(path.dirname(file), from),
    names: new Set([...code.matchAll(new RegExp(`\\b${given}(?:\\.([\\w-]+)|\\[['"]([\\w-]+)['"]\\])`, 'g'))].map(([, plain, quoted]) => plain ?? quoted ?? '')),
  }));
}
/** The scattered classes of each sheet that more than one file draws with. */
function sharedIn(sheets: ReadonlyMap<string, string>, files: ReadonlyMap<string, string>): readonly string[] {
  const uses = [...files].flatMap(([file, code]) => usesOf(file, code).map(use => ({ file, ...use })));
  return [...sheets].flatMap(([sheet, css]) => {
    const { scattered, takes } = readSheet(css);
    const has = (name: string, wanted: string): boolean => name === wanted || (takes.get(name)?.some(from => has(from, wanted)) ?? false);
    return scattered.flatMap(name => { const by = [...new Set(uses.filter(use => use.sheet === sheet && [...use.names].some(used => has(used, name))).map(({ file }) => file))]; return by.length > 1 ? [`${sheet} .${name}: ${by.join(', ')}`] : []; });
  });
}
const readAll = (pattern: string) => new Map(globSync(pattern, { cwd: root }).filter(file => !file.includes('.test.')).map(file => [file, readFileSync(path.join(root, file), 'utf8')]));

it.each([
  ['a rule in another place', '.x { a: b } .y { a: b } .x { a: b }', true],
  ['one in a list', '.x { a: b } .y { a: b } .z, .x { a: b }', true],
  ['one with an attribute', '.x { a: b } .y { a: b } .x[data-a] { a: b }', true],
  ['one in a layer', '@layer a { .x { a: b } .y { a: b } .x { a: b } }', true],
  ['one that takes the class', '.x { a: b } .y { a: b } .x { a: b } .z { composes: x; }', true],
  ['rules that follow each other', '.y, .x { a: b } .x { a: b } .x[data-a] { a: b } .x:hover { a: b }', false],
  ['a rule under a condition', '.x { a: b } .y { a: b } @media (a) { .x { a: b } }', false],
  ['a rule for what is in another one', '.x { a: b } .y { a: b } .z > .x { a: b }', false],
  ['one that takes two classes, each by a line', '.x { a: b } .y { a: b } .x { a: b } .z { composes: x; composes: y; }', true],
  ['one that takes a class of another sheet', '.x { a: b } .y { a: b } .x { a: b } .z { composes: x from "./b.module.css"; }', false],
  ['a class twice in one list', '.x, .x:hover { a: b }', false],
  ['a rule for what is not of the class', '.x { a: b } .y:not(.x) { a: b } .x { a: b }', true],
  ['a comment', '.x { a: b } .y { a: b } /* .x { a: b } */', false],
])('tells of a class that two files draw with: %s', (_, css, told) => {
  const files = new Map([['a/one.tsx', `import styles from './a.module.css';\nstyles.x`], ['b/two.tsx', `import css from '../a/a.module.css';\n${css.includes('composes') ? 'css.z' : `css['x']`}`]]);
  expect(sharedIn(new Map([['a/a.module.css', css]]), files)).toEqual(told ? ['a/a.module.css .x: a/one.tsx, b/two.tsx'] : []);
  expect(sharedIn(new Map([['a/a.module.css', css]]), new Map([...files].slice(0, 1)))).toEqual([]);
});

// Two views that mean different things by one name get the rules of each other: the log of a Pod once had the 16 px of a sign.
it('keeps the rules of a class that several files draw with in one place', () => {
  expect(sharedIn(readAll('**/*.module.css'), readAll('**/*.{ts,tsx}'))).toEqual([]);
});

it('counts a file once that names a sheet twice', () => {
  const code = `import one from './a.module.css';\nimport two from './a.module.css';\none.x;\ntwo.x`;
  expect(sharedIn(new Map([['a.module.css', '.x { a: b } .y { a: b } .x { a: b }']]), new Map([['one.tsx', code]]))).toEqual([]);
});
