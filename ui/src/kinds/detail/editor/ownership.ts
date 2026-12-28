import type { Value } from '@omniviewdev/runtime/ui/v2';
import { isAlias, isMap, isSeq, LineCounter, parseDocument, type ParsedNode, type YAMLMap, type YAMLSeq } from 'yaml';

import { decodePathStep, OWNERSHIP_DEPTH_LIMIT, recordField, recordSelector, sameValue, yamlLookups, type PathStep, type YamlLookups } from './ownershipSelectors';
import { findAmbiguousScalar, SOURCE_YAML_OPTIONS } from './sourceYaml';

export type FieldManagerClaim = {
  readonly manager: string;
  readonly operation: 'Apply' | 'Update';
  readonly apiVersion: string;
  readonly subresource: string;
};

export type FieldOwnershipMark = {
  readonly range: {
    readonly startLineNumber: number;
    readonly startColumn: number;
    readonly endLineNumber: number;
    readonly endColumn: number;
  };
  readonly claims: readonly FieldManagerClaim[];
  readonly changed: boolean;
};

export type ManagedFieldsFold = { readonly startLineNumber: number; readonly endLineNumber: number };
export type FieldOwnershipMapping = {
  readonly marks: readonly FieldOwnershipMark[];
  readonly partial: boolean;
  readonly fold?: ManagedFieldsFold;
};

type IndexedField = {
  readonly baseline: Value;
  children?: Map<string, { readonly step: PathStep; readonly field: IndexedField }>;
  claims?: FieldManagerClaim[];
};
const tree = Symbol();
export type FieldOwnershipIndex = {
  readonly managers: readonly string[];
  readonly partial: boolean;
  readonly [tree]: IndexedField;
};

function textValue(value: Value | undefined): string | undefined {
  return value?.kind === 'string' ? value.value : undefined;
}

function managedEntries(baseline: Value): readonly Value[] | undefined {
  const fields = recordField(recordField(baseline, 'metadata'), 'managedFields');
  return fields?.kind === 'list' ? fields.value : undefined;
}

function managerName(entry: Value): string | undefined {
  const manager = textValue(recordField(entry, 'manager'));
  return manager === '' ? undefined : manager;
}

/** Inspect only record headers. The picker need not decode field sets until opened. */
export function hasFieldManagerEvidence(baseline: Value): boolean {
  return managedEntries(baseline)?.some((entry) => managerName(entry) !== undefined) ?? false;
}

function addClaim(field: IndexedField, claim: FieldManagerClaim): void {
  const claims = field.claims ??= [];
  if (!claims.includes(claim)) claims.push(claim);
}

/** Accept only the authorized, normalized opening record, never the editable text. */
export function indexFieldOwnership(baseline: Value): FieldOwnershipIndex {
  const root: IndexedField = { baseline };
  const entries = managedEntries(baseline);
  if (entries === undefined || entries.length === 0) return { managers: [], partial: entries === undefined, [tree]: root };
  const version = textValue(recordField(baseline, 'apiVersion'));
  const managers = new Set<string>();
  const identities = new Map<string, FieldManagerClaim>();
  const steps = new Map<string, PathStep | null>();
  const select = recordSelector();
  let partial = false;

  function decode(field: IndexedField, fields: Extract<Value, { kind: 'map' }>, claim: FieldManagerClaim, depth: number): void {
    let empty = true;
    for (const [key, child] of Object.entries(fields.value)) {
      empty = false;
      if (child.kind !== 'map' || depth === OWNERSHIP_DEPTH_LIMIT) { partial = true; continue; }
      if (key === '.') {
        if (depth !== 0 && Object.keys(child.value).length === 0) addClaim(field, claim);
        else partial = true;
        continue;
      }
      const indexed = field.children?.get(key);
      if (indexed !== undefined) {
        decode(indexed.field, child, claim, depth + 1);
        continue;
      }
      let step = steps.get(key);
      if (step === undefined) {
        step = decodePathStep(key) ?? null;
        steps.set(key, step);
      }
      if (step === null) { partial = true; continue; }
      let value: Value | undefined;
      if (step.kind === 'field') value = recordField(field.baseline, step.name);
      else if (field.baseline.kind === 'list') {
        const items = field.baseline.value;
        value = items[step.kind === 'position' ? step.index : select(items, step)];
      }
      if (value === undefined) { partial = true; continue; }
      const next: IndexedField = { baseline: value };
      decode(next, child, claim, depth + 1);
      if (next.children !== undefined || next.claims !== undefined) (field.children ??= new Map()).set(key, { step, field: next });
    }
    if (empty && depth !== 0) addClaim(field, claim);
  }

  for (const entry of entries) {
    const manager = managerName(entry);
    if (manager === undefined) { partial = true; continue; }
    managers.add(manager);
    const operation = textValue(recordField(entry, 'operation'));
    const apiVersion = textValue(recordField(entry, 'apiVersion'));
    const subresourceField = recordField(entry, 'subresource');
    const subresource = subresourceField === undefined ? '' : textValue(subresourceField);
    const fields = recordField(entry, 'fieldsV1');
    if ((operation !== 'Apply' && operation !== 'Update') || !apiVersion || apiVersion !== version || subresource === undefined ||
      textValue(recordField(entry, 'fieldsType')) !== 'FieldsV1' || fields?.kind !== 'map') {
      partial = true;
      continue;
    }
    const identity = JSON.stringify([manager, operation, apiVersion, subresource]);
    let claim = identities.get(identity);
    if (claim === undefined) {
      claim = { manager, operation, apiVersion, subresource };
      identities.set(identity, claim);
    }
    decode(root, fields, claim, 0);
  }
  return { managers: [...managers].sort(), partial, [tree]: root };
}

type SourceDocument = { readonly root: YAMLMap.Parsed; readonly lines: LineCounter; readonly text: string; readonly yaml: YamlLookups };

function parseYaml(text: string, keepSourceTokens: boolean): SourceDocument | undefined {
  const lines = new LineCounter();
  try {
    const { contents, errors, warnings, directives } = parseDocument(text, {
      ...SOURCE_YAML_OPTIONS, lineCounter: lines, keepSourceTokens,
    });
    return errors.length === 0 && warnings.length === 0 && directives?.yaml.version === '1.2' && isMap(contents)
      ? { root: contents, lines, text, yaml: yamlLookups() } : undefined;
  } catch (error) {
    // Deeply nested input can overflow the YAML composer's call stack.
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

const TRAILING_SPACE_OR_COMMENT = /^[ \t]*(?:#[^\r\n]*)?\r?\n?$/;

function foldRange({ root, lines, text, yaml: { pair } }: SourceDocument): ManagedFieldsFold | undefined {
  const managed = pair(pair(root, 'metadata')?.value ?? null, 'managedFields');
  if (managed?.value == null) return undefined;
  const [start, keyEnd] = managed.key.range;
  const end = managed.value.range[1];
  const startLineNumber = lines.linePos(start).line;
  const endLineNumber = lines.linePos(end - 1).line;
  // A line fold must leave the whole key visible and cannot hide a neighboring key or closing delimiter.
  return endLineNumber > startLineNumber && lines.linePos(keyEnd - 1).line === startLineNumber &&
    /^[ \t]*$/.test(text.slice(lines.lineStarts[startLineNumber - 1], start)) &&
    TRAILING_SPACE_OR_COMMENT.test(text.slice(end, lines.lineStarts[endLineNumber] ?? text.length))
    ? { startLineNumber, endLineNumber } : undefined;
}

function parsedFold(text: string): ManagedFieldsFold | undefined {
  const doc = parseYaml(text, false);
  return doc === undefined ? undefined : foldRange(doc);
}

/** Only printSource guarantees unique keys, LF endings and two-space block indentation. */
export function findManagedFieldsFold(text: string, source: 'printed' | 'draft' = 'draft'): ManagedFieldsFold | undefined {
  if (source !== 'printed') return parsedFold(text);

  // Count actual printed lines, not nodes: scalars can span several lines.
  let inMetadata = false;
  let startLineNumber: number | undefined;
  let line = 1;
  for (let offset = 0; offset < text.length; line++) {
    if (startLineNumber !== undefined) {
      // A blank line can continue a block scalar. Let the parser decide where it ends.
      if (text[offset] === '\n') return parsedFold(text);
      if (!text.startsWith('    ', offset)) break;
    } else if (text[offset] !== ' ' && text[offset] !== '\n') {
      inMetadata = text.startsWith('metadata:\n', offset);
    } else if (inMetadata) {
      if (text.startsWith('  managedFields: []\n', offset)) return undefined;
      if (text.startsWith('  managedFields:\n    - ', offset)) startLineNumber = line;
    }
    const end = text.indexOf('\n', offset);
    if (end === -1) return parsedFold(text);
    offset = end + 1;
  }
  return startLineNumber === undefined ? parsedFold(text) : { startLineNumber, endLineNumber: line - 1 };
}

const IDENTITY_FIELDS = ['name', 'namespace', 'uid'] as const;

type YamlValue = ParsedNode | null;
function sameIdentity(baseline: Value, { root, yaml: { pair } }: SourceDocument): boolean {
  function sameField(value: Value | undefined, node: YamlValue, key: string): boolean {
    const before = recordField(value, key);
    const after = pair(node, key);
    return before === undefined ? after === undefined : after != null && sameValue(before, after.value);
  }

  if (!sameField(baseline, root, 'apiVersion') || !sameField(baseline, root, 'kind')) return false;
  const metadata = recordField(baseline, 'metadata');
  const node = pair(root, 'metadata')?.value ?? null;
  return isMap(node) && IDENTITY_FIELDS.every((key) => sameField(metadata, node, key));
}

type Anchor = {
  readonly start: number;
  readonly end: number;
  readonly valueEnd: number;
  readonly wholeValue?: boolean;
};

function sequenceDash(parent: YAMLSeq.Parsed<ParsedNode>, index: number): number | undefined {
  const token = parent.srcToken;
  return token?.type === 'block-seq' ? token.items[index]?.start.find((part) => part.type === 'seq-item-ind')?.offset : undefined;
}

function sequenceAnchor(parent: YAMLSeq.Parsed<ParsedNode>, index: number, node: ParsedNode, wholeValue: boolean): Anchor {
  const dash = sequenceDash(parent, index);
  const [valueStart, valueEnd] = node.range;
  const start = dash ?? valueStart;
  const end = dash !== undefined || isMap(node) || isSeq(node) ? start + 1 : valueEnd;
  return { start, end, valueEnd, wholeValue };
}

function anchorRange(lines: LineCounter, { start, end }: Anchor): FieldOwnershipMark['range'] | undefined {
  if (end <= start) return undefined;
  const { line, col } = lines.linePos(start);
  const finish = lines.linePos(end);
  return finish.line === line ? { startLineNumber: line, startColumn: col, endLineNumber: line, endColumn: finish.col } : undefined;
}

function hasOwnLine({ lines, text }: SourceDocument, { start, valueEnd }: Anchor, line: number): boolean {
  // Same-line claims can contribute proof to a container rail but cannot paint alone.
  if (!/^\uFEFF?[ \t]*(?:-[ \t]+)*$/.test(text.slice(lines.lineStarts[line - 1], start))) return false;
  const lineEnd = lines.lineStarts[line] ?? text.length;
  return valueEnd >= lineEnd || /^[ \t]*(?:[,\]}][ \t]*)*(?:#[^\r\n]*)?\r?\n?$/.test(text.slice(valueEnd, lineEnd));
}

type Candidate = {
  readonly baseline: Value;
  readonly range: FieldOwnershipMark['range'];
  readonly claims: FieldManagerClaim[];
  readonly changed: boolean;
  readonly ownLine: boolean;
  inlineContainer?: YAMLMap.Parsed | YAMLSeq.Parsed<ParsedNode>;
  ambiguous?: boolean;
};

function sameAnnotation(first: Candidate, next: Candidate): boolean {
  return !next.ambiguous && first.changed === next.changed && first.claims.length === next.claims.length &&
    first.claims.every((claim) => next.claims.includes(claim));
}

export function mapFieldOwnership(text: string, index: FieldOwnershipIndex): FieldOwnershipMapping {
  const parsed = parseYaml(text, true);
  if (parsed === undefined) return { marks: [], partial: index.partial || index.managers.length !== 0 };
  const doc = parsed;
  const fold = foldRange(doc);
  const root = index[tree];
  if (root.children === undefined) return { marks: [], partial: index.partial, fold };
  if (!sameIdentity(root.baseline, doc) || findAmbiguousScalar(doc.root) !== undefined) return { marks: [], partial: true, fold };

  const candidates = new Map<number, Candidate>();
  const { pair, select } = doc.yaml;
  let partial = index.partial;

  function visit(field: IndexedField, node: YamlValue, anchor?: Anchor): void {
    if (isAlias(node)) { partial = true; return; }
    if (field.claims !== undefined && anchor !== undefined) {
      // A FieldsV1 leaf can record presence alone. Only v: proves the whole selected value.
      const inlineContainer = !anchor.wholeValue && (isMap(node) || isSeq(node)) ? node : undefined;
      const prior = candidates.get(anchor.start);
      if (prior !== undefined) {
        if (prior.baseline !== field.baseline) prior.ambiguous = true;
        else {
          prior.inlineContainer ??= inlineContainer;
          for (const claim of field.claims) if (!prior.claims.includes(claim)) prior.claims.push(claim);
        }
      } else {
        const range = anchorRange(doc.lines, anchor);
        if (range === undefined) partial = true;
        else candidates.set(anchor.start, {
          baseline: field.baseline, range, claims: [...field.claims], changed: !sameValue(field.baseline, node),
          ownLine: hasOwnLine(doc, anchor, range.startLineNumber), inlineContainer,
        });
      }
    }
    if (field.children === undefined) return;
    let stablePositions: boolean | undefined;
    for (const { step, field: child } of field.children.values()) {
      if (step.kind === 'field') {
        const match = pair(node, step.name);
        if (match == null) { partial = true; continue; }
        const [start, end] = match.key.range;
        visit(child, match.value, child.claims === undefined ? undefined : { start, end, valueEnd: match.value?.range[1] ?? end });
      } else {
        if (!isSeq(node)) { partial = true; continue; }
        let slot: number;
        if (step.kind === 'position') {
          // A different list can be a reorder, insertion or edit. None prove positional identity.
          stablePositions ??= sameValue(field.baseline, node);
          if (!stablePositions) { partial = true; continue; }
          slot = step.index;
        } else slot = select(node.items, step);
        const item = node.items[slot];
        if (item === undefined || item === null) { partial = true; continue; }
        visit(child, item, child.claims === undefined ? undefined : sequenceAnchor(node, slot, item, step.kind === 'value'));
      }
    }
  }

  function hasInlineProof(candidate: Candidate): boolean {
    const node = candidate.inlineContainer;
    if (node === undefined) return true;
    const lineEnd = doc.lines.lineStarts[candidate.range.startLineNumber] ?? text.length;
    if (node.range[0] >= lineEnd) return true;
    // Presence of a container does not prove ownership of the children on its rail.
    for (let i = 0; i < node.items.length; i++) {
      const offset = isMap(node) ? node.items[i].key.range[0] : sequenceDash(node, i) ?? node.items[i].range[0];
      if (offset >= lineEnd) break;
      const child = candidates.get(offset);
      if (child === undefined || !sameAnnotation(candidate, child)) return false;
    }
    return true;
  }

  visit(root, doc.root);
  const ordered = [...candidates.values()].sort((left, right) =>
    left.range.startLineNumber - right.range.startLineNumber || left.range.startColumn - right.range.startColumn);
  const marks: FieldOwnershipMark[] = [];
  for (let i = 0; i < ordered.length;) {
    const first = ordered[i++];
    let anchor = first.ownLine ? first : undefined;
    let ambiguous = first.ambiguous === true || !hasInlineProof(first);
    while (ordered[i]?.range.startLineNumber === first.range.startLineNumber) {
      const next = ordered[i++];
      if (next.ownLine) anchor ??= next;
      if (!sameAnnotation(first, next) || !hasInlineProof(next)) ambiguous = true;
    }
    if (ambiguous || anchor === undefined) partial = true;
    else marks.push({ range: anchor.range, claims: anchor.claims, changed: anchor.changed });
  }
  return { marks, partial, fold };
}
