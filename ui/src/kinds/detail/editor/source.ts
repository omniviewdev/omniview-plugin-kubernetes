import { exactBody, jsonToValue, type ResourceRecord, type Value } from '@omniviewdev/runtime/ui/v2';
import { isMap, isScalar, isSeq, LineCounter, Pair, parseDocument, Scalar, stringify, YAMLMap, YAMLSeq, type Node, type ScalarTag } from 'yaml';

import { findAmbiguousScalar, quoteGoNumber, SOURCE_YAML_OPTIONS } from './sourceYaml';

export type CheckResult =
  | { readonly kind: 'valid' | 'unchanged' }
  | { readonly kind: 'invalid'; readonly message: string };

type Fields = Extract<Value, { kind: 'map' }>['value'];

/** JavaScript's shortest spelling can hide the actual integer stored in a large double. */
class IntegralDouble {
  constructor(readonly value: number) {}

  toString(): string {
    return `${BigInt(this.value)}.0`;
  }
}

const INTEGRAL_DOUBLE_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:float',
  default: true,
  identify: (value) => value instanceof IntegralDouble,
  resolve: Number,
  stringify: ({ value }) => (value as IntegralDouble).toString(),
};
const PRINT_OPTIONS = { lineWidth: 0, compat: 'yaml-1.1', customTags: [INTEGRAL_DOUBLE_TAG] };

function nodeOf(value: Value): Node {
  switch (value.kind) {
    case 'map': {
      const map = new YAMLMap();
      for (const [key, child] of Object.entries(value.value)) map.items.push(new Pair(quoteGoNumber(key) ?? key, nodeOf(child)));
      return map;
    }
    case 'list': {
      const list = new YAMLSeq();
      list.items = value.value.map(nodeOf);
      return list;
    }
    case 'int64': case 'uint64':
      return new Scalar(BigInt(value.value));
    case 'double': {
      if (Number.isInteger(value.value) && !Number.isSafeInteger(value.value)) {
        return new Scalar(new IntegralDouble(value.value));
      }
      const scalar = new Scalar(value.value);
      scalar.minFractionDigits = 1;
      return scalar;
    }
    case 'null':
      return new Scalar(null);
    case 'string': case 'timestamp':
      return quoteGoNumber(value.value) ?? new Scalar(value.value);
    default:
      return new Scalar(value.value);
  }
}

export function printSource(value: Value): string {
  return stringify(nodeOf(value), PRINT_OPTIONS);
}

/** Compare decimals by magnitude, ignoring trailing zeroes and exponent notation. */
function exactDecimal(text: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return text;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (digits === '') return '0';
  const significant = digits.replace(/0+$/, '');
  return `${sign === '-' ? '-' : ''}${significant}e${BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length)}`;
}

// Unicode mode matches isolated surrogate code units, not a valid astral character.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** The JSON Pointer of the member a chain of keys names. */
export const pointer = (path: readonly string[]) => path.map((key) => `/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');

/** `path` names `node`; it is one stack, pushed and popped as the document is walked. */
function fromNode(node: unknown, path: string[] = []): Value {
  if (path.length > 64) throw new RangeError('The YAML exceeds the document depth limit.');
  const member = (child: unknown, key: string) => {
    path.push(key);
    const value = fromNode(child, path);
    path.pop();
    return value;
  };
  if (node === null) return { kind: 'null' };
  if (isMap(node)) {
    const entries: [string, Value][] = [];
    for (const { key, value } of node.items) {
      if (!isScalar(key) || typeof key.value !== 'string') throw new SyntaxError('YAML mapping keys must be strings.');
      if (LONE_SURROGATE.test(key.value)) throw new SyntaxError('YAML mapping keys must be valid Unicode.');
      entries.push([key.value, member(value, key.value)]);
    }
    return { kind: 'map', value: Object.fromEntries(entries) };
  }
  if (isSeq(node)) return { kind: 'list', value: node.items.map((item, index) => member(item, String(index))) };
  if (!isScalar(node)) throw new SyntaxError('YAML aliases are not supported.');
  if (typeof node.value === 'bigint') {
    if (node.value < -(1n << 63n) || node.value > (1n << 63n) - 1n) {
      throw new RangeError(`Kubernetes requires signed 64-bit integers: ${pointer(path) || '/'}.`);
    }
    return { kind: 'int64', value: String(node.value) };
  }
  if (typeof node.value === 'number') {
    const wideInteger = Number.isInteger(node.value) && !Number.isSafeInteger(node.value);
    const represented = wideInteger ? String(BigInt(node.value)) : String(node.value);
    if (!Number.isFinite(node.value) || exactDecimal(node.source ?? '') !== exactDecimal(represented)) {
      throw new RangeError(`A YAML number cannot be held without losing precision: ${pointer(path) || '/'}.`);
    }
    return { kind: 'double', value: node.value };
  }
  return jsonToValue(node.value);
}

export function parseSource(text: string): Value {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { ...SOURCE_YAML_OPTIONS, lineCounter });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue !== undefined) {
    const { line, col } = lineCounter.linePos(issue.pos[0]);
    throw new SyntaxError(`Invalid YAML at line ${String(line)}, column ${String(col)}.`);
  }
  if (document.directives?.yaml.version !== '1.2') throw new SyntaxError('Use YAML 1.2.');
  const ambiguous = findAmbiguousScalar(document.contents);
  if (ambiguous !== undefined) {
    const { line, col } = lineCounter.linePos(ambiguous.range[0]);
    throw new SyntaxError(`Ambiguous YAML scalar at line ${String(line)}, column ${String(col)}. Quote strings and use unambiguous numbers.`);
  }
  return fromNode(document.contents);
}

function fields(value: Value | undefined): Fields | undefined {
  return value?.kind === 'map' ? value.value : undefined;
}

function string(value: Value | undefined): string | undefined {
  return value?.kind === 'string' ? value.value : undefined;
}

export type SourceKind = { readonly type: string; readonly kind: string };
/** `namespace` is undefined for an object of a kind that lives in none. */
export type SourceIdentity = SourceKind & { readonly name: string; readonly namespace: string | undefined };

const RAW = 'kubernetes.object.v1/';
const API_VERSION = /^v[0-9]+(?:(?:alpha|beta)[0-9]+)?$/;

function rawAPIVersion(record: ResourceRecord, { type }: SourceKind): string | undefined {
  const { address } = record.reference;
  const { id, revision } = record.representation;
  if (address.provider !== 'kubernetes' || address.type !== type || !revision || !id.startsWith(RAW) ||
    record.coverage.kind !== 'complete' || record.coverage.paths.length !== 0) return undefined;
  const apiVersion = id.slice(RAW.length);
  const slash = apiVersion.indexOf('/');
  const group = slash === -1 ? '' : apiVersion.slice(0, slash);
  return group === type.slice('k8s:'.length, type.indexOf('/')) && API_VERSION.test(apiVersion.slice(slash + 1))
    ? apiVersion : undefined;
}

function agreesWithType(body: Fields, kind: string, apiVersion: string): boolean {
  return (!Object.hasOwn(body, 'kind') || string(body.kind) === kind) &&
    (!Object.hasOwn(body, 'apiVersion') || string(body.apiVersion) === apiVersion);
}

/** Kubernetes LIST omits item TypeMeta. Restore it only from the exact, complete raw representation. */
export function resourceSourceBody(record: ResourceRecord, source: SourceKind): Value {
  const exact = exactBody(record);
  const body = fields(exact);
  const apiVersion = rawAPIVersion(record, source);
  const { kind } = source;
  if (body === undefined || apiVersion === undefined || !agreesWithType(body, kind, apiVersion) ||
    (Object.hasOwn(body, 'apiVersion') && Object.hasOwn(body, 'kind'))) return exact;
  return { kind: 'map', value: { apiVersion: { kind: 'string', value: apiVersion }, kind: { kind: 'string', value: kind }, ...body } };
}

/** A retained or projected resource can be read, but it cannot start an editable draft. */
export function canDraftSource(record: ResourceRecord, identity: SourceIdentity): boolean {
  const { address, incarnation } = record.reference;
  const { namespace } = identity;
  const [scope] = address.scope;
  const placed = namespace === undefined ? address.scope.length === 0
    : namespace !== '' && address.scope.length === 1 && scope?.dimension === 'namespace' && scope.value === namespace;
  const body = fields(exactBody(record));
  const metadata = fields(body?.metadata);
  const apiVersion = rawAPIVersion(record, identity);
  return body !== undefined && apiVersion !== undefined && agreesWithType(body, identity.kind, apiVersion) &&
    !!address.authority && !!identity.name && address.id === identity.name && placed &&
    !!incarnation && !!record.sourceRevision &&
    string(metadata?.name) === address.id && string(metadata?.namespace) === namespace &&
    string(metadata?.uid) === incarnation && string(metadata?.resourceVersion) === record.sourceRevision;
}

/** The exact integer a value holds, or undefined for a value that holds none. */
function integer(value: Value): bigint | undefined {
  if (value.kind === 'int64' || value.kind === 'uint64') return BigInt(value.value);
  return value.kind === 'double' && Number.isInteger(value.value) ? BigInt(value.value) : undefined;
}

/** With `numeric`, a whole number is its exact value whatever kind it was written as, as the server stores it. */
export function equal(left: Value | undefined, right: Value | undefined, numeric = false): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left.kind !== right.kind) {
    const whole = numeric ? integer(left) : undefined;
    return whole !== undefined && whole === integer(right);
  }
  if (left.kind === 'null') return true;
  if (left.kind === 'map' && right.kind === 'map') {
    const entries = Object.entries(left.value);
    return entries.length === Object.keys(right.value).length && entries.every(([key, child]) => equal(child, right.value[key], numeric));
  }
  if (left.kind === 'list' && right.kind === 'list') {
    return left.value.length === right.value.length && left.value.every((child, index) => equal(child, right.value[index], numeric));
  }
  return 'value' in left && 'value' in right && Object.is(left.value, right.value);
}

const NAMING_FIELDS = ['name', 'namespace'] as const;
const IDENTITY_FIELDS = [...NAMING_FIELDS, 'uid', 'resourceVersion'] as const;
const SERVER_FIELDS = ['managedFields', 'selfLink', 'creationTimestamp', 'generation', 'deletionTimestamp', 'deletionGracePeriodSeconds'] as const;
/** The members of `metadata` that the cluster owns: a draft's are never carried onto a newer object. The naming members are held by `readDraftSource`. */
export const CLUSTER_METADATA: ReadonlySet<string> = new Set(['uid', 'resourceVersion', ...SERVER_FIELDS]);

type SourceRead =
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'read'; readonly input: Value; readonly saved: Value };

/** The draft as a document of the same object: parsed, and still named as the saved source names it. */
export function readDraftSource(text: string, baseline: ResourceRecord, identity: SourceIdentity): SourceRead {
  if (!canDraftSource(baseline, identity)) return { kind: 'invalid', message: `The saved source does not identify this ${identity.kind}.` };
  let input: Value;
  try {
    input = parseSource(text);
  } catch (error) {
    return { kind: 'invalid', message: error instanceof Error ? error.message : 'This YAML could not be read.' };
  }
  const saved = resourceSourceBody(baseline, identity);
  const original = fields(saved);
  const edited = fields(input);
  const originalMetadata = fields(original?.metadata);
  const editedMetadata = fields(edited?.metadata);
  if (edited === undefined || editedMetadata === undefined || !equal(edited.kind, original?.kind) ||
    !equal(edited.apiVersion, original?.apiVersion) || NAMING_FIELDS.some((key) => !equal(editedMetadata[key], originalMetadata?.[key]))) {
    return { kind: 'invalid', message: `Keep the ${identity.kind} identity (apiVersion, kind, name and namespace) unchanged.` };
  }
  return { kind: 'read', input, saved };
}

export function checkResourceSource(text: string, baseline: ResourceRecord, identity: SourceIdentity): CheckResult {
  const read = readDraftSource(text, baseline, identity);
  if (read.kind === 'invalid') return read;
  const original = fields(read.saved);
  const edited = fields(read.input);
  const originalMetadata = fields(original?.metadata);
  const editedMetadata = fields(edited?.metadata);
  if (IDENTITY_FIELDS.some((key) => !equal(editedMetadata?.[key], originalMetadata?.[key]))) {
    return { kind: 'invalid', message: `Keep the ${identity.kind} identity (apiVersion, kind, name, namespace, UID and resource version) unchanged.` };
  }
  const changed = !equal(edited?.status, original?.status) ? 'status' : SERVER_FIELDS.find((key) => !equal(editedMetadata?.[key], originalMetadata?.[key]));
  if (changed !== undefined) return { kind: 'invalid', message: `The cluster manages ${changed}. Keep it unchanged.` };
  return { kind: equal(read.input, read.saved) ? 'unchanged' : 'valid' };
}
