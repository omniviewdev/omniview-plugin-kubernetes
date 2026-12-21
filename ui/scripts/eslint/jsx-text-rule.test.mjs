import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ui = resolve(import.meta.dirname, "../..");

test("JSX entity checks distinguish text from expressions, attributes and escapes", (t) => {
  const directory = mkdtempSync(join(ui, "jsx-lint-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "fixture.tsx");
  writeFileSync(file, `export const Example = () => <>
<p>plain text</p>
<p>&quot;&apos;&gt;&#125;</p>
<p>{"don't"}</p>
<p title="quoted text" />
<p>don't</p>
<p>"quoted"</p>
<p>line one
second 'line</p>
</>;`);
  const result = spawnSync(join(ui, "node_modules/.bin/oxlint"), ["-f", "json", file], {
    cwd: ui,
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  const { diagnostics } = JSON.parse(result.stdout);
  assert.deepEqual(diagnostics.map(({ code, labels }) => {
    const { line, column } = labels[0].span;
    return [code, line, column];
  }), [
    ["react(no-unescaped-entities)", 6, 7],
    ["react(no-unescaped-entities)", 7, 4],
    ["react(no-unescaped-entities)", 7, 11],
    ["react(no-unescaped-entities)", 9, 8],
  ]);
});
