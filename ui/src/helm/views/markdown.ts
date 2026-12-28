// The readme of a chart is the text of a stranger, and the kit draws the whole of what it is given at once. So a long one is drawn part by part, and what would take too long is shown as it is written.

/** How much of a text one part has, and all of them together. A cell or a mark is an element of the page, and costs far more than a letter. */
const PART = { size: 12 * 1024, elements: 700 }, WHOLE = { size: 384 * 1024, elements: 16_000 }, DEEPEST = 12, WIDEST = 40;

export type ReadmePart = { readonly kind: 'markdown' | 'text'; readonly text: string };
/** `rest`: the readme goes on, and what follows is not drawn. */
export type ReadmeParts = { readonly parts: readonly ReadmePart[]; readonly rest: boolean };

// What reads a line looks at each letter once or a few times, however the line is made: a pattern with two runs side by side takes the square of its length.
const SPACE = 32, TAB = 9, isGap = (code: number) => code === SPACE || code === TAB, isDigit = (code: number) => code >= 48 && code <= 57;
/** How far a line stands in, by its spaces alone. More than three make it something else than a heading, a fence or an item. */
function indentOf(line: string) { let at = 0; while (at < 4 && line.charCodeAt(at) === SPACE) at += 1; return at; }
/** The marks that open or close code, or nothing. Marks of code in a line open none. */
function fenceOf(line: string): string | undefined {
  const from = indentOf(line), mark = line[from];
  if (from > 3 || mark !== '`' && mark !== '~') return undefined;
  let to = from;
  while (line.charCodeAt(to) === mark.charCodeAt(0)) to += 1;
  return to - from < 3 || mark === '`' && line.includes('`', to) ? undefined : line.slice(from, to);
}
/** The name in a line that says where the links of this name lead. */
function definitionOf(line: string): string | undefined {
  const from = indentOf(line);
  if (from > 3 || line.length > 2048 || line[from] !== '[' || line[from + 1] === '^') return undefined;
  const to = line.indexOf(']', from), size = to - from - 1;
  return size > 0 && size <= 200 && line[to + 1] === ':' && line.slice(to + 2).trim() ? line.slice(from + 1, to).toLowerCase() : undefined;
}
/** The names in brackets, which can be those of links. */
function* namesIn(text: string) {
  for (let from = text.indexOf('['); from >= 0;) {
    const next = text.indexOf('[', from + 1), piece = text.slice(from + 1, next < 0 ? undefined : next), to = piece.indexOf(']');
    if (to > 0 && to <= 200) yield piece.slice(0, to);
    from = next;
  }
}
function isRule(cell: string) {
  const from = cell.startsWith(':') ? 1 : 0, to = cell.length > from && cell.endsWith(':') ? cell.length - 1 : cell.length;
  for (let at = from; at < to; at += 1) if (cell.charCodeAt(at) !== 45) return false;
  return to > from;
}
/** The line under the heading of a table. */
function isSeparator(line: string) {
  if (line.length > 2048 || !line.includes('|') || indentOf(line) > 3) return false;
  const cells = line.split('|').map(cell => cell.trim());
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.length > 0 && cells.every(isRule);
}
function isItem(line: string) {
  let at = indentOf(line);
  if (at > 3) return false;
  const from = at;
  while (at - from < 9 && isDigit(line.charCodeAt(at))) at += 1;
  return (at > from ? line[at] === '.' || line[at] === ')' : line[at] === '-' || line[at] === '+' || line[at] === '*') && isGap(line.charCodeAt(at + 1));
}
/** Whether a line opens more quotes and lists, one in the other, than are drawn. */
function isDeep(line: string) {
  let at = 0, columns = 0;
  for (; isGap(line.charCodeAt(at)); at += 1) columns += line.charCodeAt(at) === TAB ? 4 : 1;
  for (let depth = Math.floor(columns / 4); ; depth += 1) {
    if (depth > DEEPEST) return true;
    while (isGap(line.charCodeAt(at))) at += 1;
    if (line[at] === '>') { at += 1; continue; }
    const from = at;
    while (at - from < 9 && isDigit(line.charCodeAt(at))) at += 1;
    if (!(at > from ? line[at] === '.' || line[at] === ')' : line[at] === '-' || line[at] === '+' || line[at] === '*') || !isGap(line.charCodeAt(at + 1))) return false;
    at += 1;
  }
}
function cellsOf(line: string) { let cells = 1; for (let at = line.indexOf('|'); at >= 0; at = line.indexOf('|', at + 1)) cells += 1; return cells; }
const MARKS = new Set([...'*_`~[]<>&\\!'].map(mark => mark.charCodeAt(0)));
/** About how many elements the marks of a line make. */
function elementsIn(line: string) {
  let marks = 0;
  for (let at = 0; at < line.length; at += 1) {
    const code = line.charCodeAt(at);
    if (MARKS.has(code) || code === 58 && line.startsWith('//', at + 1) || code === 119 && line.startsWith('ww.', at + 1)) marks += 1;
  }
  return Math.floor(marks / 2);
}

type Block = { readonly kind: 'prose' | 'code' | 'table'; readonly lines: string[]; size: number; elements: number; deep: boolean; /** The cells of the heading of a table. */ wide: number };

/** The blocks between empty lines. A line that belongs to the list above it stays with it, and a comment is left out, as nobody would see it. */
function blocksOf(source: string): readonly Block[] {
  const blocks: Block[] = [], lines = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  let block: Block | undefined, open = '', gap = false;
  const begin = (kind: Block['kind']) => { block = { kind, lines: [], size: 0, elements: 1, deep: false, wide: 0 }; blocks.push(block); return block; };
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at], mark = fenceOf(line);
    if (open) {
      const own = block ?? begin('code');
      own.lines.push(line); own.size += line.length + 1; own.elements += elementsIn(line);
      if (mark?.startsWith(open) && line.trim().length === mark.length) { open = ''; block = undefined; gap = false; }
      continue;
    }
    if (indentOf(line) < 4 && line.startsWith('<!--', indentOf(line))) {
      while (at < lines.length && !lines[at].includes('-->')) at += 1;
      block = undefined; gap = true;
      continue;
    }
    if (mark) { open = mark; const own = begin('code'); own.lines.push(line); own.size += line.length + 1; continue; }
    if (!line.trim()) { gap = true; if (block) { block.lines.push(''); block.size += 1; } continue; }
    if (block === undefined || gap && !line.startsWith('  ') && !line.startsWith('\t')) block = begin('prose');
    gap = false;
    // A heading of a table has the cells of every row under it, also of a row that names fewer.
    if (block.kind === 'prose' && line.includes('|') && isSeparator(lines[at + 1] ?? '')) {
      if (block.lines.length) block = begin('table'); else blocks[blocks.length - 1] = block = { ...block, kind: 'table' };
      block.wide = cellsOf(line);
    }
    block.lines.push(line); block.size += line.length + 1;
    block.elements += (block.kind === 'table' ? block.wide : 1) + elementsIn(line);
    block.deep ||= isDeep(line);
  }
  return blocks;
}

const fits = ({ size, elements }: Pick<Block, 'size' | 'elements'>, more: Pick<Block, 'size' | 'elements'> = { size: 0, elements: 0 }) => size + more.size <= PART.size && elements + more.elements <= PART.elements;
/** A long list as several, between two of its items. */
function* listParts(block: Block): Generator<Block & { readonly plain?: boolean }> {
  let part: Block | undefined, one: Block | undefined;
  for (const line of [...block.lines, undefined]) {
    if (one && (line === undefined || isItem(line))) {
      if (part && !fits(part, one)) { yield part; part = undefined; }
      if (!fits(one)) yield { ...one, plain: true };
      else if (part) { part.lines.push(...one.lines); part.size += one.size; part.elements += one.elements; } else part = one;
      one = undefined;
    }
    if (line === undefined) break;
    one ??= { ...block, lines: [], size: 0, elements: 0 };
    one.lines.push(line); one.size += line.length + 1; one.elements += 1 + elementsIn(line);
  }
  if (part) yield part;
}

/** A long table as several, each with the heading. A block that cannot be cut is shown as it is written. */
function* pieces(block: Block): Generator<Block & { readonly plain?: boolean }> {
  // What seems to be code here can be something else to the kit, so code has no larger part than other text.
  if (block.deep || block.kind === 'code' && !fits(block)) { yield { ...block, plain: true }; return; }
  if (fits(block)) { yield block; return; }
  if (block.kind === 'prose') { yield* listParts(block); return; }
  const { wide } = block;
  if (wide > WIDEST) { yield { ...block, plain: true }; return; }
  const [head, line, ...rows] = block.lines;
  let part: Block | undefined;
  for (const row of rows) {
    const elements = wide + elementsIn(row);
    if (!fits({ size: row.length, elements })) { yield { ...block, plain: true, lines: [row], size: row.length, elements: 1 }; continue; }
    if (part && !fits(part, { size: row.length, elements })) { yield part; part = undefined; }
    part ??= { ...block, lines: [head, line], size: head.length + line.length, elements: wide };
    part.lines.push(row); part.size += row.length + 1; part.elements += elements;
  }
  if (part) yield part;
}

/** A readme as parts that are each drawn in a moment. */
export function partsOf(source: string): ReadmeParts {
  // What lies behind the end is not looked at.
  const most = WHOLE.size - 1, end = source.length > most ? Math.max(source.lastIndexOf('\n', most), 0) || most : source.length;
  const blocks = blocksOf(source.slice(0, end)), parts: ReadmePart[] = [], targets = new Map<string, string>();
  for (const { kind, lines } of blocks) if (kind === 'prose') for (const line of lines) {
    const name = definitionOf(line);
    if (name && !targets.has(name) && targets.size < 1000) targets.set(name, line);
  }
  let lines: string[] = [], size = 0, elements = 0, drawn = 0, all = 0;
  const flush = () => {
    if (!lines.length) return;
    // A link can name an address that stands anywhere in the readme.
    const text = lines.join('\n'), named = new Set<string>();
    let room = 4096;
    if (targets.size) for (const name of namesIn(text)) { const key = name.toLowerCase(); const to = named.has(key) ? undefined : targets.get(key); if (to !== undefined && to.length <= room) { named.add(key); room -= to.length; } }
    parts.push({ kind: 'markdown', text: named.size ? `${text}\n\n${[...named].map(name => targets.get(name)).join('\n')}` : text });
    lines = []; size = 0; elements = 0;
  };
  for (const block of blocks) for (const piece of pieces(block)) {
    // A text that is shown as it is written is one element, however long it is.
    const cost = piece.plain ? { size: Math.ceil(piece.size / 16), elements: 2 } : piece;
    if ((drawn += piece.size) > WHOLE.size || (all += cost.elements) > WHOLE.elements) { flush(); return { parts, rest: true }; }
    if (piece.plain) { flush(); parts.push({ kind: 'text', text: piece.lines.join('\n') }); continue; }
    if (!fits({ size, elements }, cost)) flush();
    lines.push(...piece.lines, ''); size += cost.size; elements += cost.elements;
  }
  flush();
  return { parts, rest: end < source.length };
}
