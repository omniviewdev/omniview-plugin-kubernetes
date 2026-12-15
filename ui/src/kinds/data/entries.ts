import { valueToJSON, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v2';

import { isObject } from '../object';

import { base64Length, bytesOfBase64, utf8Length } from './bytes';
import { bytesContent, textContent, type Content } from './content';

// The data of one object as its record says it: each key with where the object keeps it and how big it is, and, when the record holds the value, the value. A ConfigMap's record holds every value (`data` is text, `binaryData` is
// base64); a Secret's holds none (the plugin's backend sends each key's name and size and nothing else: `pkg/plugin/resource/resourcers/projection.go`), so a Secret's entries are covered until a person asks for one.

/** What the record holds of a key's value. */
export type Stored =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'base64'; readonly base64: string }
  /** The record holds no value: it has to be asked for. */
  | { readonly kind: 'covered' };

export type Entry = {
  readonly key: string;
  /** Where the object keeps it. A Secret keeps everything in `data`. */
  readonly field: 'data' | 'binaryData';
  /** Bytes. */
  readonly size: number;
  readonly stored: Stored;
};

/** The data of an object, as the record of one version of it says. */
export type ObjectData = {
  /** In the order of the keys. */
  readonly entries: readonly Entry[];
  /** The version of the object the record is of (`metadata.resourceVersion`): what a save is made against. */
  readonly version: string | undefined;
  /** Whether the object is immutable: its data cannot be changed, and the only way to another value is another object. */
  readonly immutable: boolean;
  /** A Secret's type (`kubernetes.io/tls`); undefined for any other kind. */
  readonly type: string | undefined;
};

/** The value the record holds of an entry, or undefined when it holds none (a covered entry) or holds what is not base64. */
export function storedContent(stored: Stored): Content | undefined {
  switch (stored.kind) {
    case 'text':
      return textContent(stored.text);
    case 'base64': {
      const bytes = bytesOfBase64(stored.base64);
      return bytes === undefined ? undefined : bytesContent(bytes);
    }
    case 'covered':
      return undefined;
  }
}

const byKey = (left: Entry, right: Entry): number => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

const member = (value: Value | undefined, name: string): Value | undefined => (value?.kind === 'map' ? value.value[name] : undefined);

function textMemberOf(value: Value | undefined, name: string): string | undefined {
  const found = member(value, name);
  return found?.kind === 'string' ? found.value : undefined;
}

function boolMemberOf(value: Value | undefined, name: string): boolean {
  const found = member(value, name);
  return found?.kind === 'bool' && found.value;
}

/** The ConfigMap a record holds: every key of `data` and of `binaryData` with its value. A body that is not an object has no data. */
export function configMapData(host: HostRecord): ObjectData | undefined {
  const { body } = host.record;
  if (body.kind !== 'map') {
    return undefined;
  }

  const json: unknown = valueToJSON(body);
  const object = isObject(json) ? json : {};
  const entries: Entry[] = [];
  const data = isObject(object.data) ? object.data : {};
  for (const [key, text] of Object.entries(data)) {
    if (typeof text === 'string') {
      entries.push({ key, field: 'data', size: utf8Length(text), stored: { kind: 'text', text } });
    }
  }

  const binary = isObject(object.binaryData) ? object.binaryData : {};
  for (const [key, base64] of Object.entries(binary)) {
    if (typeof base64 === 'string') {
      entries.push({ key, field: 'binaryData', size: base64Length(base64), stored: { kind: 'base64', base64 } });
    }
  }

  return {
    entries: entries.sort(byKey),
    version: textMemberOf(member(body, 'metadata'), 'resourceVersion'),
    immutable: boolMemberOf(body, 'immutable'),
    type: undefined,
  };
}

/** The Secret a record holds: every key with its size and no value. It reads the entries one by one and never converts them, so that what a backend should send by mistake would reach no entry. */
export function secretData(host: HostRecord): ObjectData | undefined {
  const { body } = host.record;
  if (body.kind !== 'map') {
    return undefined;
  }

  const data = member(body, 'data');
  const entries: Entry[] = [];
  if (data?.kind === 'map') {
    for (const [key, entry] of Object.entries(data.value)) {
      const size = member(entry, 'size');
      entries.push({ key, field: 'data', size: size?.kind === 'int64' ? Number(size.value) : size?.kind === 'double' ? size.value : 0, stored: { kind: 'covered' } });
    }
  }

  return {
    entries: entries.sort(byKey),
    version: textMemberOf(member(body, 'metadata'), 'resourceVersion'),
    immutable: boolMemberOf(body, 'immutable'),
    type: textMemberOf(body, 'type'),
  };
}
