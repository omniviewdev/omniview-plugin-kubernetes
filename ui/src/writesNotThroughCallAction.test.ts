import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// The host refuses a write that is made through `callAction`, the quiet lane for reads, and a page runs a write with `runAction`. The Go side declares each action's effect (`pkg/plugin/resource/editor_*.go`, `Effect: sdkaction.Effect…`);
// these are the actions the page calls through `callAction`, each declared `EffectRead` there. A new action id a page calls through `callAction` is a decision to make here: a read is listed, and a write goes through `runAction`.
const READ_ACTIONS: ReadonlySet<string> = new Set([
  'kubernetes.data-access.v1',
  'kubernetes.rbac-permissions.v1',
  'kubernetes.secret-value.v1',
  'kubernetes.service-endpoints.v1',
  'kubernetes.workload-rbac-permissions.v1',
]);

/** Where each non-test source file of the page is, below `ui/src`. */
function sources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }

    return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

const ROOT = join(import.meta.dirname);
const files = sources(ROOT).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
const actionsOf = (text: string): readonly string[] => [...text.matchAll(/'(kubernetes\.[a-z-]+\.v1)'/gu)].map((match) => match[1] ?? '');

describe('the actions a page calls through callAction', () => {
  const saving = join('kinds', 'data', 'save.ts');
  const callers = files.filter(({ text }) => /\bcallAction\(/u.test(text) || /\bcallPermissionAction\(/u.test(text));

  it('are reads: every action id the files that call through it name is one the plugin declares as a read', () => {
    const named = callers.filter(({ path }) => !path.endsWith(saving)).flatMap(({ text }) => actionsOf(text));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((id) => !READ_ACTIONS.has(id))).toEqual([]);
  });

  it('are not the write of the Data tab: the file that holds both runs the update through runAction and only the access check through callAction', () => {
    const file = files.find(({ path }) => path.endsWith(saving));
    expect(file?.text).toMatch(/\.runAction\(/u);
    const lines = (file?.text ?? '').split('\n');
    expect(lines.filter((line) => /\bcallAction\(/u.test(line) && /UPDATE/u.test(line))).toEqual([]);
    expect(lines.filter((line) => /\.runAction\(/u.test(line) && /DATA_ACCESS/u.test(line))).toEqual([]);
  });

  it('are the only reads of a page: no other file calls a host action with a write', () => {
    // Every file that names `runAction` is the Data tab's save; a second write needs its own review here.
    expect(files.filter(({ text }) => /\.runAction\(|\brunAction\(/u.test(text)).map(({ path }) => path.slice(ROOT.length + 1))).toEqual([saving]);
  });
});
