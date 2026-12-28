import type { Value } from '@omniviewdev/runtime/ui/v2';
import { isAlias, isMap, isScalar, isSeq, type Pair, type ParsedNode, type YAMLMap } from 'yaml';

export const OWNERSHIP_DEPTH_LIMIT = 64;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

type Selector = { readonly kind: 'key'; readonly names: readonly string[]; readonly shape: string; readonly key: string } |
  { readonly kind: 'value'; readonly key: string };
export type PathStep = Selector | { readonly kind: 'field'; readonly name: string } |
  { readonly kind: 'position'; readonly index: number };

type YAMLValue = ParsedNode | null;

// JSON numbers are typed but have no integer/float distinction. Compare the exact
// decimal magnitude (including exponent notation), not a rounded JavaScript number.
function numberKey(text: string): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  if (whole === '' && fraction === '') return undefined;
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (digits === '') return '0';
  const coefficient = digits.replace(/0+$/, '');
  // An exponent outside this range cannot match a finite Kubernetes number.
  const basePower = Number(exponent);
  const power = basePower + (digits.length - coefficient.length - fraction.length);
  return Number.isSafeInteger(basePower) && Number.isSafeInteger(power)
    ? `${sign === '-' ? '-' : ''}${coefficient}e${String(power)}` : undefined;
}

function stringKey(text: string): string | undefined {
  return LONE_SURROGATE.test(text) ? undefined : JSON.stringify(text);
}

function objectKey(fields: Map<string, string>): string {
  return `{${[...fields.keys()].sort().map((key) => `${JSON.stringify(key)}:${fields.get(key)}`).join(',')}}`;
}

// Decode strict JSON and reject duplicate names. The native JSON parser is used
// only for string escapes: reading a number with it would lose the source digits.
function jsonSelector(text: string, keyed: boolean): Selector | undefined {
  const tokens = /[ \t\r\n]*("(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:])/sy;
  let offset = 0;
  function next(): string | undefined {
    tokens.lastIndex = offset;
    const match = tokens.exec(text);
    if (match === null) return undefined;
    offset = tokens.lastIndex;
    return match[1];
  }
  function jsonString(token: string): string | undefined {
    try {
      const value = JSON.parse(token) as string;
      return LONE_SURROGATE.test(value) ? undefined : value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    }
  }
  function object(depth: number): Map<string, string> | undefined {
    const fields = new Map<string, string>();
    let token = next();
    if (token === '}') return fields;
    while (token?.startsWith('"')) {
      const name = jsonString(token);
      if (name === undefined || fields.has(name) || next() !== ':') return undefined;
      const key = value(next(), depth + 1);
      if (key === undefined) return undefined;
      fields.set(name, key);
      const separator = next();
      if (separator === '}') return fields;
      if (separator !== ',') return undefined;
      token = next();
    }
    return undefined;
  }
  function value(token: string | undefined, depth: number): string | undefined {
    if (token === undefined || depth > OWNERSHIP_DEPTH_LIMIT) return undefined;
    if (token === '{') {
      const fields = object(depth);
      return fields === undefined ? undefined : objectKey(fields);
    }
    if (token === '[') {
      const items: string[] = [];
      let item = next();
      if (item === ']') return '[]';
      for (;;) {
        const key = value(item, depth + 1);
        if (key === undefined) return undefined;
        items.push(key);
        const separator = next();
        if (separator === ']') return `[${items.join(',')}]`;
        if (separator !== ',') return undefined;
        item = next();
      }
    }
    if (token === 'true' || token === 'false' || token === 'null') return token;
    if (token.startsWith('"')) {
      const decoded = jsonString(token);
      return decoded === undefined ? undefined : JSON.stringify(decoded);
    }
    return numberKey(token);
  }

  const token = next();
  if (keyed) {
    const fields = token === '{' ? object(0) : undefined;
    if (fields === undefined || fields.size === 0 || !/^[ \t\r\n]*$/.test(text.slice(offset))) return undefined;
    const names = [...fields.keys()].sort();
    return { kind: 'key', names, shape: JSON.stringify(names), key: `[${names.map((name) => fields.get(name)).join(',')}]` };
  }
  const key = value(token, 0);
  return key !== undefined && /^[ \t\r\n]*$/.test(text.slice(offset)) ? { kind: 'value', key } : undefined;
}

export function decodePathStep(key: string): PathStep | undefined {
  const value = key.slice(2);
  switch (key.slice(0, 2)) {
    case 'f:': return LONE_SURROGATE.test(value) ? undefined : { kind: 'field', name: value };
    case 'k:': return jsonSelector(value, true);
    case 'v:': return jsonSelector(value, false);
    case 'i:': {
      if (!/^(0|[1-9]\d*)$/.test(value)) return undefined;
      const index = Number(value);
      return Number.isSafeInteger(index) ? { kind: 'position', index } : undefined;
    }
    default: return undefined;
  }
}

export function recordField(value: Value | undefined, key: string): Value | undefined {
  return value?.kind === 'map' && Object.hasOwn(value.value, key) ? value.value[key] : undefined;
}

function nativeScalarKey(value: Exclude<Value, { kind: 'map' | 'list' }>): string | undefined {
  switch (value.kind) {
    case 'null': return 'null';
    case 'bool': return value.value ? 'true' : 'false';
    case 'string': case 'timestamp': return stringKey(value.value);
    case 'int64': case 'uint64': return numberKey(value.value);
    case 'double': {
      if (!Number.isFinite(value.value)) return undefined;
      const number = value.value;
      return numberKey(Number.isInteger(number) && !Number.isSafeInteger(number) ? String(BigInt(number)) : String(number));
    }
  }
}

function yamlScalarKey(node: YAMLValue): string | undefined {
  if (node === null) return 'null';
  if (!isScalar(node)) return undefined;
  const { value } = node;
  if (value === null) return 'null';
  if (typeof value === 'string') return stringKey(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return numberKey(String(value));
  return typeof value === 'number' && Number.isFinite(value) ? numberKey(node.source) : undefined;
}

function arrayKey<T>(items: readonly T[], keyOf: (item: T, depth: number) => string | undefined, depth: number): string | undefined {
  const keys: string[] = [];
  for (const item of items) {
    const key = keyOf(item, depth + 1);
    if (key === undefined) return undefined;
    keys.push(key);
  }
  return `[${keys.join(',')}]`;
}

function recordKey(value: Value, depth = 0): string | undefined {
  if (depth > OWNERSHIP_DEPTH_LIMIT) return undefined;
  if (value.kind === 'list') return arrayKey(value.value, recordKey, depth);
  if (value.kind !== 'map') return nativeScalarKey(value);
  const fields = new Map<string, string>();
  for (const [name, item] of Object.entries(value.value)) {
    const key = recordKey(item, depth + 1);
    if (key === undefined || LONE_SURROGATE.test(name)) return undefined;
    fields.set(name, key);
  }
  return objectKey(fields);
}

function yamlKey(node: YAMLValue, depth = 0): string | undefined {
  if (depth > OWNERSHIP_DEPTH_LIMIT) return undefined;
  if (isSeq(node)) return arrayKey(node.items, yamlKey, depth);
  if (!isMap(node)) return yamlScalarKey(node);
  const fields = new Map<string, string>();
  for (const { key, value } of node.items) {
    if (!isScalar(key) || typeof key.value !== 'string' || LONE_SURROGATE.test(key.value)) return undefined;
    const part = yamlKey(value, depth + 1);
    if (part === undefined) return undefined;
    fields.set(key.value, part);
  }
  return objectKey(fields);
}

const OPAQUE = Symbol();

function indexedSelector<T>(
  field: (value: T, name: string) => T | undefined | typeof OPAQUE,
  keyOf: (value: T) => string | undefined,
): (items: readonly T[], part: Selector) => number {
  type Slots = Map<string, number>;
  let lists: WeakMap<readonly T[], Map<string, Slots | null>> | undefined;

  function itemKey(item: T, part: Selector): string | undefined | typeof OPAQUE {
    if (part.kind === 'value') return keyOf(item) ?? OPAQUE;
    let tuple = '[';
    for (const name of part.names) {
      const value = field(item, name);
      if (value === undefined) return undefined;
      if (value === OPAQUE) return OPAQUE;
      const key = keyOf(value);
      if (key === undefined) return OPAQUE;
      tuple += tuple.length === 1 ? key : `,${key}`;
    }
    return `${tuple}]`;
  }

  return (items, part) => {
    // One pass per list and key shape, never one pass per claimed element.
    lists ??= new WeakMap();
    let shapes = lists.get(items);
    if (shapes === undefined) {
      shapes = new Map();
      lists.set(items, shapes);
    }
    const shape = part.kind === 'key' ? part.shape : '';
    let slots = shapes.get(shape);
    if (slots === undefined) {
      slots = new Map();
      for (let index = 0; index < items.length; index++) {
        const key = itemKey(items[index], part);
        // An alias or another opaque key could be an additional match.
        if (key === OPAQUE) { slots = null; break; }
        if (key !== undefined) slots.set(key, slots.has(key) ? -1 : index);
      }
      shapes.set(shape, slots);
    }
    return slots?.get(part.key) ?? -1;
  };
}

export function recordSelector(): (items: readonly Value[], part: Selector) => number {
  return indexedSelector<Value>(recordField, recordKey);
}

type YamlPair = Pair<ParsedNode, YAMLValue>;
export type YamlLookups = {
  /** A null result means an opaque key prevents a unique lookup. */
  readonly pair: (value: YAMLValue, name: string) => YamlPair | null | undefined;
  readonly select: (items: readonly YAMLValue[], part: Selector) => number;
};
const LINEAR_FIELD_LOOKUP_LIMIT = 8;

export function yamlLookups(): YamlLookups {
  let maps: WeakMap<YAMLMap.Parsed, Map<string, YamlPair> | null> | undefined;
  function pair(value: YAMLValue, name: string): YamlPair | null | undefined {
    if (isAlias(value)) return null;
    if (!isMap(value)) return undefined;
    if (value.items.length <= LINEAR_FIELD_LOOKUP_LIMIT) {
      let match: YamlPair | undefined;
      for (const candidate of value.items) {
        if (!isScalar(candidate.key) || typeof candidate.key.value !== 'string') return null;
        if (candidate.key.value === name) match = candidate;
      }
      return match;
    }
    maps ??= new WeakMap();
    let entries = maps.get(value);
    if (entries === undefined) {
      entries = new Map();
      for (const candidate of value.items) {
        if (!isScalar(candidate.key) || typeof candidate.key.value !== 'string') { entries = null; break; }
        entries.set(candidate.key.value, candidate);
      }
      maps.set(value, entries);
    }
    return entries === null ? null : entries.get(name);
  }
  const select = indexedSelector<YAMLValue>((node, name) => {
    const match = pair(node, name);
    return match === null ? OPAQUE : match?.value;
  }, yamlKey);
  return { pair, select };
}

export function sameValue(record: Value, node: YAMLValue, depth = 0): boolean {
  if (depth > OWNERSHIP_DEPTH_LIMIT) return false;
  if (record.kind === 'map') {
    if (!isMap(node) || Object.keys(record.value).length !== node.items.length) return false;
    return node.items.every(({ key, value }) => {
      if (!isScalar(key) || typeof key.value !== 'string') return false;
      const child = recordField(record, key.value);
      return child !== undefined && sameValue(child, value, depth + 1);
    });
  }
  if (record.kind === 'list') return isSeq(node) && record.value.length === node.items.length &&
    node.items.every((item, index) => sameValue(record.value[index], item, depth + 1));
  if (record.kind === 'null') return node === null || isScalar(node) && node.value === null;
  if (record.kind === 'bool' || record.kind === 'string' || record.kind === 'timestamp') {
    return isScalar(node) && node.value === record.value;
  }
  const key = yamlScalarKey(node);
  return key !== undefined && key === nativeScalarKey(record);
}
