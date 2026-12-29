import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const root = import.meta.dirname;
/** The classes of a sheet that begin a rule of their own more than once, outside of any condition. */
function namedTwice(sheet: string): readonly string[] {
  const open: string[] = [], rules = new Map<string, number>();
  for (const [, before = '', mark] of sheet.replaceAll(/\/\*[^]*?\*\//g, '').matchAll(/([^{};]*)([{};])/g)) {
    if (mark === '}') open.pop();
    if (mark !== '{') continue;
    const selector = before.trim(), name = /^\.([\w-]+)$/.exec(selector)?.[1];
    if (name && !open.some(rule => /^@(?:media|container|supports)/.test(rule))) rules.set(name, (rules.get(name) ?? 0) + 1);
    open.push(selector);
  }
  return [...rules].filter(([, count]) => count > 1).map(([name]) => name);
}

it('finds a class that has two rules of its own', () => {
  expect(namedTwice('@layer a { .x { a: b } .y { a: b } /* .y { } */ .x[data-a] { a: b } @media (a) { .y { a: b } } .x { c: d } }')).toEqual(['x']);
});

// Two views that mean different things by one name get the rules of each other: the log of a Pod once had the 16 px of a sign.
it('gives no class of one sheet two rules that different files draw with', () => {
  const shared = globSync('**/*.module.css', { cwd: root }).flatMap(sheet => {
    const twice = namedTwice(readFileSync(path.join(root, sheet), 'utf8')), folder = path.dirname(sheet);
    const users = twice.length ? globSync(`${folder}/*.tsx`, { cwd: root }).map(file => ({ file, code: readFileSync(path.join(root, file), 'utf8') })).filter(({ file, code }) => !file.includes('.test.') && code.includes(`/${path.basename(sheet)}'`)) : [];
    return twice.flatMap(name => { const files = users.filter(({ code }) => new RegExp(`\\bstyles\\.${name}\\b`).test(code)).map(({ file }) => path.basename(file)); return files.length > 1 ? [`${sheet} .${name}: ${files.join(', ')}`] : []; });
  });
  expect(shared).toEqual([]);
});
