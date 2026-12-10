import type { Value } from '@omniviewdev/runtime/ui/v1';

import { isProtectedAnnotation, MASK } from '../metadata';

const MASKED = { kind: 'string', value: MASK } as const;
type AnnotationContext = 'object' | 'metadata' | 'annotations';

/** Follow metadata maps, including embedded manifests. Copy only branches that contain a redaction. */
function maskAnnotations(value: Value, context: AnnotationContext = 'object'): Value {
  if (value.kind === 'list') {
    let items: Value[] | undefined;
    for (const [index, item] of value.value.entries()) {
      const masked = maskAnnotations(item);
      if (masked !== item) (items ??= [...value.value])[index] = masked;
    }
    return items === undefined ? value : { kind: 'list', value: items };
  }
  if (value.kind !== 'map') return value;

  let fields: Record<string, Value> | undefined;
  for (const key in value.value) {
    if (!Object.hasOwn(value.value, key)) continue;
    const child = value.value[key];
    if (child === undefined) continue;
    const masked = context === 'annotations' && isProtectedAnnotation(key) ? MASKED :
      maskAnnotations(child, key === 'metadata' ? 'metadata' : context === 'metadata' && key === 'annotations' ? 'annotations' : 'object');
    if (masked !== child) (fields ??= { ...value.value })[key] = masked;
  }
  return fields === undefined ? value : { kind: 'map', value: fields };
}

// The witness body is immutable; the edit gate and both panes share its projection.
const projections = new WeakMap<Value, Value>();
export function annotationProjection(body: Value): Value {
  const held = projections.get(body);
  if (held !== undefined) return held;
  const projected = maskAnnotations(body);
  projections.set(body, projected);
  return projected;
}

export function hasProtectedAnnotations(body: Value): boolean {
  return annotationProjection(body) !== body;
}
