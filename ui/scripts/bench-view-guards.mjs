// Run from ui/. This measures warm single-file feedback, not cold CLI startup.
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { ESLint } from 'eslint';
import config from '../eslint.views.config.mjs';

const files = process.argv.slice(2);
if (!files.length) files.push('src/rbac/Permissions.tsx', 'src/rbac/WorkloadPermissions.tsx', 'src/landing/list.tsx');
const guards = Object.keys(config[0].rules);
const engines = [false, true].map(enabled => new ESLint({
  overrideConfigFile: true,
  overrideConfig: [...config, { rules: {
    // Visit the same parsed AST even when the guards are disabled.
    'no-debugger': 'error', ...Object.fromEntries(guards.map(name => [name, enabled ? 'error' : 'off'])),
  } }],
}));
const p95 = values => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(2);
for (const filePath of files) {
  const text = await readFile(filePath, 'utf8');
  const samples = [[], []], delta = [];
  for (let i = 0; i < 36; i++) {
    const elapsed = [];
    for (const mode of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now();
      const [result] = await engines[mode].lintText(text, { filePath });
      elapsed[mode] = performance.now() - start;
      if (result.messages.length) throw new Error(`${filePath}: ${JSON.stringify(result.messages)}`);
    }
    if (i >= 6) {
      for (const mode of [0, 1]) samples[mode].push(elapsed[mode]);
      delta.push(elapsed[1] - elapsed[0]);
    }
  }
  console.log(`${filePath}: off ${p95(samples[0])} ms, on ${p95(samples[1])} ms, paired overhead ${p95(delta)} ms (p95, 30 pairs)`);
}
