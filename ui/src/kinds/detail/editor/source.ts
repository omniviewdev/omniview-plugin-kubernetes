import { jsonToValue, type ResourceRecord, type Value } from '@omniviewdev/runtime/ui/v1';
import { isMap, isScalar, isSeq, LineCounter, Pair, parseDocument, Scalar, stringify, YAMLMap, YAMLSeq, type Node, type ScalarTag } from 'yaml';

import { isProtectedAnnotation, MASK } from '../metadata';

import { findAmbiguousScalar, quoteGoNumber, SOURCE_YAML_OPTIONS } from './sourceYaml';

export type CheckResult =
  | { readonly kind: 'valid'; readonly input: Value }
  | { readonly kind: 'unchanged' }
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

function fromNode(node: unknown, depth = 0): Value {
  if (depth > 64) throw new RangeError('The YAML exceeds the document depth limit.');
  if (node === null) return { kind: 'null' };
  if (isMap(node)) {
    const entries: [string, Value][] = [];
    for (const { key, value } of node.items) {
      if (!isScalar(key) || typeof key.value !== 'string') throw new SyntaxError('YAML mapping keys must be strings.');
      if (LONE_SURROGATE.test(key.value)) throw new SyntaxError('YAML mapping keys must be valid Unicode.');
      entries.push([key.value, fromNode(value, depth + 1)]);
    }
    return { kind: 'map', value: Object.fromEntries(entries) };
  }
  if (isSeq(node)) return { kind: 'list', value: node.items.map((item) => fromNode(item, depth + 1)) };
  if (!isScalar(node)) throw new SyntaxError('YAML aliases are not supported.');
  if (typeof node.value === 'bigint') {
    if (node.value < -(1n << 63n) || node.value > (1n << 63n) - 1n) {
      throw new RangeError('Kubernetes requires signed 64-bit integers.');
    }
    return { kind: 'int64', value: String(node.value) };
  }
  if (typeof node.value === 'number') {
    const wideInteger = Number.isInteger(node.value) && !Number.isSafeInteger(node.value);
    const represented = wideInteger ? String(BigInt(node.value)) : String(node.value);
    if (!Number.isFinite(node.value) || exactDecimal(node.source ?? '') !== exactDecimal(represented)) {
      throw new RangeError('A YAML number cannot be represented without losing precision.');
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
export type SourceIdentity = SourceKind & { readonly name: string; readonly namespace: string };

const RAW = 'kubernetes.object.v1/';
// CRD versions are DNS labels; they need not follow the Kubernetes v1/v1beta1 convention.
const API_VERSION = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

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

const ANNOTATION_MASK = { kind: 'string', value: MASK } as const;

/** Mask credential annotations on projected Secrets before creating any editor model. */
function maskSecretAnnotations(body: Value): Value {
  if (body.kind !== 'map') return body;
  const metadata = fields(body.value.metadata);
  const annotations = fields(metadata?.annotations);
  if (annotations === undefined) return body;

  let masked: Record<string, Value> | undefined;
  for (const key in annotations) {
    if (!Object.hasOwn(annotations, key) || !isProtectedAnnotation(key)) continue;
    (masked ??= { ...annotations })[key] = ANNOTATION_MASK;
  }
  return masked === undefined ? body : {
    kind: 'map',
    value: { ...body.value, metadata: { kind: 'map', value: { ...metadata, annotations: { kind: 'map', value: masked } } } },
  };
}

/** Kubernetes LIST omits item TypeMeta. Restore it only from the exact, complete raw representation. */
export function resourceSourceBody(record: ResourceRecord, source: SourceKind): Value {
  const { provider, type } = record.reference.address;
  if (provider === 'kubernetes' && type === 'k8s:/secrets') return maskSecretAnnotations(record.body);
  const body = fields(record.body);
  const apiVersion = rawAPIVersion(record, source);
  const { kind } = source;
  if (body === undefined || apiVersion === undefined || !agreesWithType(body, kind, apiVersion) ||
    (Object.hasOwn(body, 'apiVersion') && Object.hasOwn(body, 'kind'))) return record.body;
  return { kind: 'map', value: { apiVersion: { kind: 'string', value: apiVersion }, kind: { kind: 'string', value: kind }, ...body } };
}

/** A retained or projected resource can be read, but it cannot start an editable draft. */
export function canDraftSource(record: ResourceRecord, identity: SourceIdentity): boolean {
  const { address, incarnation } = record.reference;
  if (address.type === 'k8s:/secrets') return false;
  const [namespace] = address.scope;
  const body = fields(record.body);
  const metadata = fields(body?.metadata);
  const apiVersion = rawAPIVersion(record, identity);
  const qualified = identity.namespace === ''
    ? address.scope.length === 0 && metadata?.namespace === undefined
    : address.scope.length === 1 && namespace?.dimension === 'namespace' && namespace.value === identity.namespace &&
      string(metadata?.namespace) === namespace.value;
  return body !== undefined && apiVersion !== undefined && agreesWithType(body, identity.kind, apiVersion) &&
    !!address.authority && !!identity.name && address.id === identity.name &&
    qualified && !!incarnation && !!record.sourceRevision &&
    string(metadata?.name) === address.id &&
    string(metadata?.uid) === incarnation && string(metadata?.resourceVersion) === record.sourceRevision;
}

function equal(left: Value | undefined, right: Value | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.kind !== right.kind) return false;
  if (left.kind === 'null') return true;
  if (left.kind === 'map' && right.kind === 'map') {
    const entries = Object.entries(left.value);
    return entries.length === Object.keys(right.value).length && entries.every(([key, child]) => equal(child, right.value[key]));
  }
  if (left.kind === 'list' && right.kind === 'list') {
    return left.value.length === right.value.length && left.value.every((child, index) => equal(child, right.value[index]));
  }
  return 'value' in left && 'value' in right && Object.is(left.value, right.value);
}

const IDENTITY_FIELDS = ['name', 'namespace', 'uid', 'resourceVersion'] as const;
const SERVER_FIELDS = ['managedFields', 'selfLink', 'creationTimestamp', 'generation', 'deletionTimestamp', 'deletionGracePeriodSeconds'] as const;

export function checkResourceSource(text: string, baseline: ResourceRecord, identity: SourceIdentity): CheckResult {
  if (!canDraftSource(baseline, identity)) return { kind: 'invalid', message: `The saved source does not identify this ${identity.kind}.` };
  let input: Value;
  try {
    input = parseSource(text);
  } catch (error) {
    return { kind: 'invalid', message: error instanceof Error ? error.message : 'This YAML could not be read.' };
  }
  const baselineBody = resourceSourceBody(baseline, identity);
  const original = fields(baselineBody);
  const edited = fields(input);
  const originalMetadata = fields(original?.metadata);
  const editedMetadata = fields(edited?.metadata);
  if (edited === undefined || editedMetadata === undefined || !equal(edited.kind, original?.kind) ||
    !equal(edited.apiVersion, original?.apiVersion) || IDENTITY_FIELDS.some((key) => !equal(editedMetadata[key], originalMetadata?.[key]))) {
    return { kind: 'invalid', message: `Keep the ${identity.kind} identity (apiVersion, kind, name, namespace, UID and resource version) unchanged.` };
  }
  const changed = !equal(edited.status, original?.status) ? 'status' : SERVER_FIELDS.find((key) => !equal(editedMetadata[key], originalMetadata?.[key]));
  if (changed !== undefined) return { kind: 'invalid', message: `The cluster manages ${changed}. Keep it unchanged.` };
  return equal(input, baselineBody) ? { kind: 'unchanged' } : { kind: 'valid', input };
}

function replayEdits(base: Value | undefined, draft: Value, latest: Value | undefined): Value | undefined {
  if (equal(base, draft)) return latest;
  if (draft.kind !== 'map' || latest?.kind !== 'map' || (base !== undefined && base.kind !== 'map')) return draft;

  const original = base?.value ?? {};
  const merged = new Map(Object.entries(latest.value));
  for (const key of Object.keys(original)) {
    if (!Object.hasOwn(draft.value, key)) merged.delete(key);
  }

  for (const [key, authored] of Object.entries(draft.value)) {
    const previous = Object.hasOwn(original, key) ? original[key] : undefined;
    const next = replayEdits(previous, authored, merged.get(key));
    if (next !== undefined) merged.set(key, next);
  }

  return { kind: 'map', value: Object.fromEntries(merged) };
}

/** Move only local edits to a fresh baseline. Lists are not merged without a schema for their semantics. */
export function rebaseResourceSource(input: Value, baseline: ResourceRecord, latest: ResourceRecord, identity: SourceIdentity) {
  const current = resourceSourceBody(latest, identity);
  const updated = replayEdits(resourceSourceBody(baseline, identity), input, current) ?? current;
  const original = printSource(current);
  return { original, text: equal(current, updated) ? original : printSource(updated) };
}
