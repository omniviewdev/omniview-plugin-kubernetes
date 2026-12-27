// @vitest-environment jsdom
import { proseOf, tipProse } from '@omniviewdev/runtime/ui/testing';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// No explaining text: what a tip says is a name. This reads the tips that stand as words in the source (a tip made of an object's own words is a value, not read here).

const sources = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
  const path = join(folder, entry.name);
  return entry.isDirectory() ? sources(path) : /\.tsx?$/u.test(entry.name) && !/\.test\.|fixture|testing|\.d\.ts$/u.test(path) ? [path] : [];
});

/** A tip as it is written: `tip: '…'`, `tip="…"`, `tip('…')`, the reason of an unknown value, `why="…"`, and a filter's `label`. */
const WRITTEN = /(?:\b(?:tip|why)(?:\s*[:=]\s*\{?|\())\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/gu;

/** What stands on the page: the title and hint of an empty state, a banner or a sheet. */
const SAID = /\b(?:title|hint)(?:\s*[:=]\s*\{?)\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/gu;

/** A template's parts that are filled in are values. */
const words = (text: string): string => text.replaceAll(/\$\{[^}]*\}/gu, '0').split('\\n')[0];

describe('the tips of the plugin', () => {
  it('are names of three words at most', () => {
    const found = sources(join(__dirname)).flatMap((path) => [...readFileSync(path, 'utf8').matchAll(WRITTEN)].flatMap(([, , text]) => {
      const element = document.createElement('span');
      element.dataset.ovTip = words(text);
      return tipProse(element).map((prose) => `${path.slice(__dirname.length + 1)}: ${prose.text}`);
    }));

    expect(found).toEqual([]);
  });

  it('has no sentence in an empty state, a banner title or a sheet title', () => {
    const found = sources(join(__dirname)).flatMap((path) => [...readFileSync(path, 'utf8').matchAll(SAID)].flatMap(([, , text]) => {
      const element = document.createElement('span');
      element.textContent = words(text);
      return proseOf(element).map((prose) => `${path.slice(__dirname.length + 1)}: ${prose.text}`);
    }));

    expect(found).toEqual([]);
  });
});
