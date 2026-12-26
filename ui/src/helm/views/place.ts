import type { CodeEditorMarker, CodeEditorSelection } from '@omniviewdev/kit';
import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';

import { brief, type Check } from './operations';

/** What was refused in the text of the values, and where that is, when the text says so. */
export type Fault = { readonly message: string; readonly at?: string | undefined; readonly marker?: CodeEditorMarker | undefined; readonly selection?: CodeEditorSelection | undefined };

/** What the module writes for a value that it hides. The text of a person never holds it on purpose: it was copied from a page. */
const HIDDEN = '<hidden>';
/** A path as the plugin writes it: `image.tag`, `podAnnotations[example.com/a]`, `args[2]`. */
const under = (path: string, name: string) => !path ? name : /[./]/.test(name) ? `${path}[${name}]` : `${path}.${name}`;

/** Where the value of a path is in the text: its own place, or that of the nearest thing above it that is there. */
function rangeOf(text: string, wanted: string): readonly [number, number] | undefined {
  let found: readonly [number, number] | undefined;
  const walk = (node: unknown, path: string) => {
    const items = isMap(node) ? node.items.map(({ key, value }) => ({ name: under(path, String(isScalar(key) ? key.value : key)), key, value })) : isSeq(node) ? node.items.map((value, index) => ({ name: `${path}[${index}]`, key: value, value })) : [];
    for (const { name, key, value } of items) {
      if (wanted !== name && !wanted.startsWith(`${name}.`) && !wanted.startsWith(`${name}[`)) continue;
      const own = isNode(value) && value.range ? value.range : isNode(key) ? key.range : undefined;
      if (own) found = [isNode(key) && key.range ? key.range[0] : own[0], own[1]];
      walk(value, name);
    }
  };
  walk(parseDocument(text).contents, '');
  return found;
}
function faultAt(text: string, message: string, range: readonly [number, number] | undefined): Fault {
  if (!range) return { message };
  const lines = new LineCounter();
  parseDocument(text, { lineCounter: lines });
  const from = lines.linePos(range[0]), to = lines.linePos(range[1]);
  return { message, at: `Line ${from.line}`, selection: { start: range[0], end: range[1] }, marker: { severity: 'error', message, startLineNumber: from.line, startColumn: from.col, endLineNumber: to.line, endColumn: to.col } };
}
/** A remark at a value that is in the text. */
export function noteAt(text: string, path: string, message: string): CodeEditorMarker | undefined {
  const marker = faultAt(text, message, rangeOf(text, path)).marker;
  return marker && { ...marker, severity: 'warning' };
}
/** The text holds what stands on a page for a hidden value. The plugin would refuse it, so it is never sent. */
export function hiddenIn(text: string): Fault | undefined {
  const start = text.indexOf(HIDDEN);
  return start < 0 ? undefined : faultAt(text, `Replace ${HIDDEN} with a value, or remove the line`, [start, start + HIDDEN.length]);
}
/** What the check of the values refused, at its places. */
export function faultsOf(text: string, { places = [], line, text: told }: Check): readonly Fault[] {
  const message = brief(told);
  if (places.length) return places.map(place => { const fault = faultAt(text, [place.path, brief(place.text)].filter(Boolean).join(': '), place.path ? rangeOf(text, place.path) : undefined); return { ...fault, at: fault.at ?? (place.path ? 'Not in this text' : undefined) }; });
  if (line === undefined) return [{ message }];
  const rows = text.split('\n'), start = rows.slice(0, line - 1).reduce((sum, row) => sum + row.length + 1, 0), length = rows[line - 1]?.length ?? 0;
  return [{ message, at: `Line ${line}`, selection: { start, end: start + length }, marker: { severity: 'error', message, startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: length + 1 } }];
}
