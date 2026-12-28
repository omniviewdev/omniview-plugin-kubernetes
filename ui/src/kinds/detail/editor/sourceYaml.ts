import { isMap, isScalar, isSeq, Scalar, Schema, type ParsedNode } from 'yaml';

export const SOURCE_YAML_OPTIONS = { version: '1.2', resolveKnownTags: false, intAsBigInt: true, prettyErrors: false } as const;

const STRING_TAG = 'tag:yaml.org,2002:str';
const legacyScalarTags = new Schema({ schema: 'yaml-1.1' }).tags.filter((tag) => tag.default && tag.tag !== STRING_TAG);
const GO_NUMBER = /^(?:0b[+-][01]+|[+-]?(?:0(?:x[\da-f]+|o[0-7]+|b[01]+)|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?))$/i;

function looksLikeGoNumber(text: string): boolean {
  // Legacy Go removes separators and accepts signs even after a binary prefix.
  return /^[+.\d-]/.test(text) && GO_NUMBER.test(text.replaceAll('_', ''));
}

export function quoteGoNumber(text: string): Scalar<string> | undefined {
  if (!looksLikeGoNumber(text)) return undefined;
  const node = new Scalar(text);
  node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

/** Do not trust plain scalars that Kubernetes may interpret differently from YAML 1.2. */
export function findAmbiguousScalar(node: ParsedNode | null): Scalar.Parsed | undefined {
  if (isScalar(node)) {
    const { value, source, type, tag } = node;
    if (typeof value === 'bigint' || typeof value === 'number') {
      // The schemas can agree on the integer tag but disagree on legacy octal values.
      return /^[+-]?0\d+$/.test(source) ? node : undefined;
    }
    return typeof value === 'string' && type === Scalar.PLAIN && tag !== STRING_TAG &&
      (looksLikeGoNumber(value) || legacyScalarTags.some((legacy) => legacy.test?.test(value))) ? node : undefined;
  }
  if (isMap(node)) {
    for (const { key, value } of node.items) {
      const ambiguous = findAmbiguousScalar(key) ?? findAmbiguousScalar(value);
      if (ambiguous !== undefined) return ambiguous;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const ambiguous = findAmbiguousScalar(item);
      if (ambiguous !== undefined) return ambiguous;
    }
  }
  return undefined;
}
