import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// The module of the releases stands beside the plugin and not in it: it can be moved, and drawn without a host. That holds as long as it meets the plugin in one file, and the plugin meets it in one.
const source = path.resolve(import.meta.dirname, '..'), home = import.meta.dirname;
const files = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file)).map((file) => path.join(source, file));
const isInside = (file: string) => file.startsWith(home + path.sep) || file === home;
const importsOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/(?:from|import|import\()\s*'(\.[^']*)'/g)].map(([, to]) => path.resolve(path.dirname(file), to!));

describe('the edge of the Helm module', () => {
  it('is crossed outwards by host.ts alone', () => {
    const across = files.filter(isInside).filter((file) => importsOf(file).some((to) => !isInside(to)));
    expect(across.map((file) => path.relative(home, file))).toEqual(['host.ts']);
  });

  it('is crossed inwards through the index alone', () => {
    const into = files.filter((file) => !isInside(file)).flatMap((file) => importsOf(file).filter(isInside).map((to) => [path.relative(source, file), path.relative(source, to)]));
    expect(into.length).toBeGreaterThan(0);
    expect(into.filter(([, to]) => to !== 'helm')).toEqual([]);
  });

  // The kinds link to a release. What `host.ts` loads and what leads there makes a circle, and then half of the module is missing while the other half starts.
  it('is not crossed in a circle', () => {
    const fileOf = (to: string) => [`${to}.ts`, `${to}.tsx`, path.join(to, 'index.ts'), path.join(to, 'index.tsx')].find((file) => files.includes(file));
    const loads = (file: string) => [...readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )(?:[^';]*? from )?'(\.[^']*)'/gm)].flatMap(([, to]) => fileOf(path.resolve(path.dirname(file), to!)) ?? []);
    const from = new Map(loads(path.join(home, 'host.ts')).map((file) => [file, 'host.ts']));
    for (const [file, way] of from) for (const next of loads(file)) if (!from.has(next)) from.set(next, `${way} > ${path.relative(source, file)}`);
    expect(from.size).toBeGreaterThan(10);
    expect([...from].filter(([file]) => isInside(file)).map(([, way]) => way)).toEqual([]);
  });
});
