import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

// The guards of this plugin's config, run by the real oxlint from the plugin's directory. Type-aware rules are left to `pnpm lint`.
const root = fileURLToPath(new URL('../', import.meta.url));
const GUARDS = /^(?:plugin-view|react\(no-unstable-nested-components)/;

function codes(t, code, name) {
  const dir = mkdtempSync(join(root, 'src/lint-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, name), code);
  const result = spawnSync(join(root, 'node_modules/.bin/oxlint'), ['--format=json', join(dir, name)], { cwd: root, encoding: 'utf8' });
  return JSON.parse(result.stdout).diagnostics.map((found) => found.code).sort();
}

function lint(t, code, name = 'View.tsx') {
  return codes(t, code, name).filter((code) => GUARDS.test(code));
}

const view = (body) => `import { useQuery } from '@tanstack/react-query';
export function View({ id }: { id: string }) {
  const query = useQuery({ queryKey: [id] });
  ${body}
}
`;

it('reports a background fetch that hides content and a native select', (t) => {
  assert.deepEqual(lint(t, view('if (query.isFetching) return null;\n  return <select />;')), [
    'plugin-view(no-background-fetch-content-reset)', 'plugin-view(no-native-select-in-plugin-views)',
  ]);
});

it('accepts a view that keeps its content, and leaves tests out', (t) => {
  assert.deepEqual(lint(t, view('if (!query.data) return null;\n  return <Select busy={query.isFetching} />;')), []);
  assert.deepEqual(lint(t, view('return query.isFetching ? null : <select />;'), 'View.test.tsx'), []);
});

it('reports a component defined inside another, and allows a render callback of a column', (t) => {
  assert.deepEqual(lint(t, 'export function Parent() { function Child() { return <div />; } return <Child />; }'), [
    'react(no-unstable-nested-components)',
  ]);
  assert.deepEqual(lint(t, 'export function Parent() { const columns = [{ Cell: () => <div /> }]; return <Table columns={columns} />; }'), []);
});

// A `@omniviewdev/vite-plugin` without the shared config still lints and exits 0: these fail there, and say so.
it('holds the typed and hook rules of the published config, in tests too', (t) => {
  const bad = `import { useState } from 'react';
export function useThing(on: boolean) {
  if (on) { useState(0); }
  Promise.resolve(on);
}
`;
  for (const name of ['thing.ts', 'thing.test.ts']) {
    const found = codes(t, bad, name);
    assert.ok(found.includes('react-hooks(rules-of-hooks)'), `${name}: ${found}`);
    if (name === 'thing.ts') assert.ok(found.includes('typescript(no-floating-promises)'), `${name}: ${found}`);
  }
});

it('holds stories to the view guards', (t) => {
  assert.deepEqual(lint(t, view('return query.isFetching ? null : <select />;'), 'View.stories.tsx'), [
    'plugin-view(no-background-fetch-content-reset)', 'plugin-view(no-native-select-in-plugin-views)',
  ]);
});
