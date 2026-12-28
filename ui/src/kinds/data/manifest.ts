import { jsonToValue, valueToJSON, type Value } from '@omniviewdev/runtime/ui/v2';

import { isProtectedAnnotation, MASK } from '../detail/metadata';
import { count, isObject, member } from '../object';

// The YAML of a Secret, which is only read. It is built anew from the members named here, so that nothing a record holds beside them reaches the page: of a key it reads the size and nothing else (`secretData` does the same), and an
// annotation that can hold a credential is covered as it is on the Overview. A value it stands in for is not base64, so the cluster refuses the YAML if a person applies a copy of it.

const METADATA = ['name', 'namespace', 'uid', 'resourceVersion', 'creationTimestamp', 'deletionTimestamp', 'labels', 'ownerReferences', 'finalizers', 'managedFields'];

/** Why a manifest with no values is only read. */
export const VALUES_ELSEWHERE = 'Values are not in this YAML. Read and change them in the Data tab.';

/** The manifest of the Secret whose record body is `body`, with no value in it. */
export function withoutValues(body: Value): Value {
  const source = body.kind === 'map' ? body.value : {};
  const metadata = source.metadata?.kind === 'map' ? source.metadata.value : {};
  const annotations = metadata.annotations === undefined ? undefined : valueToJSON(metadata.annotations);
  const data = source.data === undefined ? undefined : valueToJSON(source.data);
  const shownMetadata: Record<string, Value> = Object.fromEntries(METADATA.flatMap((key) => (metadata[key] === undefined ? [] : [[key, metadata[key]]])));
  if (isObject(annotations)) {
    shownMetadata.annotations = jsonToValue(Object.fromEntries(Object.entries(annotations).map(([key, value]) => [key, isProtectedAnnotation(key) ? MASK : value])));
  }

  return {
    kind: 'map',
    value: {
      apiVersion: { kind: 'string', value: 'v1' },
      kind: { kind: 'string', value: 'Secret' },
      metadata: { kind: 'map', value: shownMetadata },
      ...(source.type === undefined ? {} : { type: source.type }),
      ...(source.immutable === undefined ? {} : { immutable: source.immutable }),
      ...(isObject(data) ? { data: jsonToValue(Object.fromEntries(Object.entries(data).map(([key, entry]) => [key, hidden(count(member(entry, 'size')))]))) } : {}),
    },
  };
}

const hidden = (size: number | undefined): string => (size === undefined ? '<hidden>' : `<hidden: ${String(size)} bytes>`);
