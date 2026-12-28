import { afterEach, expect, it, vi } from 'vitest';

import { partsOf } from './markdown';

afterEach(() => { vi.restoreAllMocks(); });

const texts = (source: string) => partsOf(source).parts.map(({ text }) => text);

it('draws a short readme as one part, as it is written', () => {
  const source = '# Web\n\n- one\n\n  more of one\n- two\n\n```yaml\na: 1\n\n# no heading\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
  const { parts, rest } = partsOf(source);
  expect(rest).toBe(false);
  expect(parts).toHaveLength(1);
  expect(parts[0].text.replaceAll(/\n+/g, '\n').trim()).toBe(source.replaceAll(/\n+/g, '\n').trim());
});

it('goes on with a long table under its heading, and loses no row', () => {
  const rows = Array.from({ length: 900 }, (_, at) => `| name-${at} | what it is | ${at} |`), parts = texts(`Values\n\n| Name | About | Default |\n|---|---|---|\n${rows.join('\n')}\n\nEnd`);
  const tables = parts.filter(part => part.includes('name-'));
  expect(tables.length).toBeGreaterThan(3);
  for (const part of tables) expect(part).toContain('| Name | About | Default |');
  expect(parts.join('\n').match(/name-\d+/g)).toEqual(rows.map((_, at) => `name-${at}`));
  expect(parts.at(-1)).toContain('End');
});

it('keeps code whole, a list item with its lines, and the address of a link with each part that names it', () => {
  const words = 'word '.repeat(2000), code = `\`\`\`\n${'x: 1\n\n'.repeat(600)}\`\`\``, parts = texts(`${words}\n\n[Docs]\n\n${code}\n\n1. ${words}\n\n   ${words.slice(0, 900)}\n\n${words}\n\nSee [the docs][docs].\n\n[docs]: https://docs.test "Title"`);
  expect(parts.some(part => part.includes(code))).toBe(true);
  expect(parts.filter(part => /\[docs\]/i.test(part)).every(part => part.includes('https://docs.test'))).toBe(true);
  expect(parts.find(part => part.includes('1. word'))).toContain('\n   word');
});

it('shows as it is written what would hold the window', () => {
  const wide = `|${'a|'.repeat(200)}\n|${'-|'.repeat(200)}\n${'|a|\n'.repeat(500)}`;
  for (const source of ['>'.repeat(20_000), '- '.repeat(3000) + 'a', wide, '['.repeat(50_000), '*a '.repeat(20_000)]) expect(partsOf(source).parts.map(({ kind }) => kind)).toEqual(['text']);
  expect(partsOf(wide + '|a|\n'.repeat(200_000)).parts).toHaveLength(1);
  expect(partsOf(`|a|b|\n|-|-|\n${'|a|\n'.repeat(50_000)}`).rest).toBe(true);
  expect(partsOf('a\n\n'.repeat(300_000)).rest).toBe(true);
});

it('goes on with a long list between two of its items', () => {
  const items = Array.from({ length: 900 }, (_, at) => `- [item-${at}](#item)\n  and more of ${at}`), { parts } = partsOf(items.join('\n'));
  expect(parts.length).toBeGreaterThan(1);
  for (const { kind, text } of parts) { expect(kind).toBe('markdown'); expect(text).toMatch(/^- \[item/); }
  expect(parts.map(({ text }) => text).join('\n').match(/more of \d+/g)).toHaveLength(900);
});

it('leaves out a comment with what is in it', () => {
  expect(texts('one\n\n<!-- two\n\nthree -->\n\nfour').join('')).not.toMatch(/two|three/);
});

it('gives code no more room than other text, as the kit may see none in it', () => {
  const hostile = '*a* '.repeat(2000);
  for (const source of [`\`\`\`a\`\`\`\n${hostile}`, `- x\n  \`\`\`\n${hostile}`, `~~~\n${hostile}`]) expect(partsOf(source).parts.map(({ kind }) => kind)).toContain('text');
});

// Each is one long line, or many, that holds up a reader which goes back. The letters that are looked at are counted, and twice the text may take twice as many.
it.each<[string, (size: number) => string]>([
  ['spaces in the line under a heading', size => `a|b\n-${' '.repeat(size)}x`], ['cells in the line under a heading', size => `a|b\n${'-|'.repeat(size / 2)}x`], ['rules', size => `a|b\n|${'-'.repeat(size)}x`],
  ['spaces', size => `${' '.repeat(size)}x`], ['spaces before a mark', size => `>${' '.repeat(size)}x`], ['tabs', size => `${'\t'.repeat(size)}x`], ['quotes', size => '>'.repeat(size)], ['items', size => '- '.repeat(size / 2)], ['digits', size => '1'.repeat(size)],
  ['marks of code', size => `${'`'.repeat(size)}x`], ['marks of code in many lines', size => '```a\n'.repeat(size / 5)], ['a long mark of code and many short ones', size => `${'~'.repeat(size / 2)}\n${'~~~\n'.repeat(size / 8)}`],
  ['brackets', size => '['.repeat(size)], ['names of links', size => `[${'a'.repeat(size)}`], ['definitions', size => '[a]: b\n'.repeat(size / 7)], ['a definition with spaces', size => `[a]:${' '.repeat(size)}`],
  ['comments', size => '<!-- a\n'.repeat(size / 7)], ['closed comments', size => '<!---->\n'.repeat(size / 8)], ['a wide table with many rows', size => `|${'a|'.repeat(size / 4)}\n|${'-|'.repeat(500)}\n${'a\n'.repeat(size / 4)}`], ['addresses', size => 'www.https://'.repeat(size / 12)],
])('reads %s in a time that grows as the text does', (_, make) => {
  const letters = vi.spyOn(String.prototype, 'charCodeAt'), found = vi.spyOn(String.prototype, 'indexOf'), starts = vi.spyOn(String.prototype, 'startsWith'), patterns = [vi.spyOn(RegExp.prototype, 'exec'), vi.spyOn(RegExp.prototype, 'test')];
  const stepsOf = (size: number) => { const text = make(size); for (const spy of [letters, found, starts]) spy.mockClear(); partsOf(text); return letters.mock.calls.length + found.mock.calls.length + starts.mock.calls.length; };
  const once = stepsOf(16_000), twice = stepsOf(32_000);
  // Nobody can count the steps of a pattern.
  for (const pattern of patterns) expect(pattern).not.toHaveBeenCalled();
  expect(twice).toBeLessThan(2.2 * once + 200);
  expect(twice).toBeLessThan(20 * 32_000);
});

it('looks at no more of a text than it can show', () => {
  const { parts, rest } = partsOf(`${'a '.repeat(150)}\n\n`.repeat(20_000));
  expect(rest).toBe(true);
  expect(parts.reduce((sum, { text }) => sum + text.length, 0)).toBeLessThan(400_000);
});
