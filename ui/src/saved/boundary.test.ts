import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// The engine of the saved documents stands under everything that keeps one: the landing's organization and the releases of Helm. It stays when one of them goes, as long as it knows none of them.
const source = path.resolve(import.meta.dirname, '..');
const filesIn = (directory: string) => readdirSync(path.join(source, directory), { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file)).map((file) => path.join(source, directory, file));
/** What a file imports of the plugin, by its place in `ui/src`. */
const importsOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/(?:from|import|import\()\s*['"](\.[^'"]*)['"]/g)].map(([, to]) => path.relative(source, path.resolve(path.dirname(file), to!)).replaceAll(path.sep, '/'));

describe('the edge of the saved documents', () => {
  it('is crossed outwards for one helper alone: nothing of the landing, of Helm or of the sidebar', () => {
    const own = filesIn('saved').filter((file) => !file.includes('.test.'));
    expect(own.length).toBeGreaterThan(0);
    expect(new Set(own.flatMap(importsOf).filter((to) => !to.startsWith('saved/')))).toEqual(new Set(['kinds/object']));
    expect(filesIn('saved').flatMap(importsOf).filter((to) => /^(?:landing|helm|sidebar)(?:\/|$)/.test(to))).toEqual([]);
  });

  it('is what Helm keeps its documents with: Helm takes neither the schema nor the store of the favorites', () => {
    const taken = filesIn('helm').flatMap(importsOf);
    expect(taken.filter((to) => to.startsWith('saved/')).toSorted()).toEqual(['saved/document', 'saved/store']);
    expect(taken.filter((to) => /^landing\/organization\/(?:schema|store)$/.test(to))).toEqual([]);
  });
});
