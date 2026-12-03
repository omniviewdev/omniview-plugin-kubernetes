import { jsonToValue, type ResourceRecord, type Value } from '@omniviewdev/runtime/ui/v1';
import { isMap, isScalar, isSeq, LineCounter, Pair, parseDocument, Scalar, stringify, YAMLMap, YAMLSeq, type Node, type ScalarTag } from 'yaml';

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
const PRINT_OPTIONS = { lineWidth: 0, customTags: [INTEGRAL_DOUBLE_TAG] };

function nodeOf(value: Value): Node {
  switch (value.kind) {
    case 'map': {
      const map = new YAMLMap();
      for (const [key, child] of Object.entries(value.value)) map.items.push(new Pair(key, nodeOf(child)));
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
  if (!isScalar(node)) throw new SyntaxError('YAML aliases are not supported in a Pod document.');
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
  const document = parseDocument(text, { version: '1.2', resolveKnownTags: false, intAsBigInt: true, lineCounter, prettyErrors: false });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue !== undefined) {
    const { line, col } = lineCounter.linePos(issue.pos[0]);
    throw new SyntaxError(`Invalid YAML at line ${String(line)}, column ${String(col)}.`);
  }
  if (document.directives?.yaml.version !== '1.2') throw new SyntaxError('Use YAML 1.2 for a Pod document.');
  return fromNode(document.contents);
}

function fields(value: Value | undefined): Fields | undefined {
  return value?.kind === 'map' ? value.value : undefined;
}

function string(value: Value | undefined): string | undefined {
  return value?.kind === 'string' ? value.value : undefined;
}

const POD_KIND = { kind: 'string', value: 'Pod' } as const;
const POD_VERSION = { kind: 'string', value: 'v1' } as const;

function nativePod(record: ResourceRecord): boolean {
  const { provider, type } = record.reference.address;
  return provider === 'kubernetes' && type === 'k8s:/pods' && record.representation.id === 'kubernetes.object.v1/v1';
}

function agreesWithPodType(body: Fields): boolean {
  return (!Object.hasOwn(body, 'kind') || string(body.kind) === POD_KIND.value) &&
    (!Object.hasOwn(body, 'apiVersion') || string(body.apiVersion) === POD_VERSION.value);
}

/** Kubernetes LIST omits item TypeMeta. Restore it only from the exact native Pod representation. */
export function podSourceBody(record: ResourceRecord): Value {
  const body = fields(record.body);
  if (body === undefined || !nativePod(record) || !agreesWithPodType(body) ||
    (Object.hasOwn(body, 'apiVersion') && Object.hasOwn(body, 'kind'))) return record.body;
  return { kind: 'map', value: { apiVersion: POD_VERSION, kind: POD_KIND, ...body } };
}

/** A retained or projected resource can be read, but it cannot start an editable draft. */
export function canDraftPod(record: ResourceRecord): boolean {
  const { address, incarnation } = record.reference;
  const [namespace] = address.scope;
  const body = fields(record.body);
  const metadata = fields(body?.metadata);
  return body !== undefined && nativePod(record) && agreesWithPodType(body) &&
    record.coverage.kind === 'complete' && record.coverage.paths.length === 0 &&
    !!address.authority && !!address.id && address.scope.length === 1 && namespace?.dimension === 'namespace' && !!namespace.value &&
    !!incarnation && !!record.sourceRevision &&
    string(metadata?.name) === address.id && string(metadata?.namespace) === namespace.value &&
    string(metadata?.uid) === incarnation && string(metadata?.resourceVersion) === record.sourceRevision;
}

export function samePod(left: ResourceRecord, right: ResourceRecord): boolean {
  const a = left.reference;
  const b = right.reference;
  return a.incarnation === b.incarnation && a.address.provider === b.address.provider &&
    a.address.authority === b.address.authority && a.address.type === b.address.type &&
    a.address.id === b.address.id && a.address.scope[0]?.value === b.address.scope[0]?.value;
}

/** Only compare revisions after establishing that both observations are of the same Pod. */
export function samePodRevision(left: ResourceRecord, right: ResourceRecord): boolean {
  return left.sourceRevision === right.sourceRevision && left.representation.id === right.representation.id &&
    left.representation.revision === right.representation.revision;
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
const SERVER_FIELDS = ['managedFields', 'creationTimestamp', 'generation', 'deletionTimestamp', 'deletionGracePeriodSeconds'] as const;

export function checkPodSource(text: string, baseline: ResourceRecord): CheckResult {
  if (!canDraftPod(baseline)) return { kind: 'invalid', message: 'The saved source does not identify this Pod.' };
  let input: Value;
  try {
    input = parseSource(text);
  } catch (error) {
    return { kind: 'invalid', message: error instanceof Error ? error.message : 'This YAML could not be read.' };
  }
  const baselineBody = podSourceBody(baseline);
  const original = fields(baselineBody);
  const edited = fields(input);
  const originalMetadata = fields(original?.metadata);
  const editedMetadata = fields(edited?.metadata);
  if (edited === undefined || editedMetadata === undefined || !equal(edited.kind, original?.kind) ||
    !equal(edited.apiVersion, original?.apiVersion) || IDENTITY_FIELDS.some((key) => !equal(editedMetadata[key], originalMetadata?.[key]))) {
    return { kind: 'invalid', message: 'Keep the Pod identity (apiVersion, kind, name, namespace, UID and resource version) unchanged.' };
  }
  const changed = !equal(edited.status, original?.status) ? 'status' : SERVER_FIELDS.find((key) => !equal(editedMetadata[key], originalMetadata?.[key]));
  if (changed !== undefined) return { kind: 'invalid', message: `The cluster manages ${changed}. Keep it unchanged.` };
  return { kind: equal(input, baselineBody) ? 'unchanged' : 'valid' };
}
